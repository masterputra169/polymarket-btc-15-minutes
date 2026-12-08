import { useState, useEffect, useRef, useCallback } from 'react';
import { buildBotWsUrl, type MarketAsset } from './botWsUrl.ts';
import { setServerClockOffset } from './serverClock.ts';

/**
 * useBotData — Pure display-layer hook (memory-optimized).
 *
 * Replaces useMarketData + 4 WebSocket hooks. The bot does ALL
 * fetching, computation, ML inference, etc. This hook just:
 *   1. Connects to the bot status WebSocket
 *   2. Receives raw JSON strings (NO parse on every message)
 *   3. Parses + flushes to React state on interval (1/sec)
 *   4. Tracks prevPrice for Binance tick animation
 *   5. Provides setBankroll (sends WS message to bot)
 *
 * Memory optimization: raw WS messages stored as string ref,
 * only JSON.parse'd on flush. Cuts object allocation by ~50%.
 */

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const STALE_TIMEOUT_MS = 15_000;
const BACKOFF_PAUSE_AFTER = 5; // After N failures, retry at the slow ceiling instead of stopping
const MAX_QUEUED_DELTAS = 16;

export function useBotData(asset: MarketAsset = 'BTC') {
  const [connected, setConnected] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const wsRef = useRef(null);
  const reconnectRef = useRef(null);
  const reconMsRef = useRef(RECONNECT_MIN_MS);
  const staleRef = useRef(null);
  const lastMsgRef = useRef(0);
  const failCountRef = useRef(0);

  // Coalesce incoming WS frames per animation frame (~60fps) and fold delta snapshots
  const pendingFramesRef = useRef<string[]>([]);
  const mergedSnapshotRef = useRef<any>(null);
  const rafRef = useRef<number | null>(null);
  const firstMsgRef = useRef(false);

  // Response handlers for request/response pattern (cmd→requestId, requestId→resolver)
  const responseHandlersRef = useRef(new Map());
  // M15: Track pending command timeouts for cleanup on unmount
  const pendingTimersRef = useRef(new Set());

  // Track previous Binance price for tick animation
  const binancePriceRef = useRef(null);
  const binancePrevPriceRef = useRef(null);

  // Expose current prices via state for re-render
  const [binancePrice, setBinancePrice] = useState(null);
  const [binancePrevPrice, setBinancePrevPrice] = useState(null);

  // Resolve the pending promise of a command from its `response` frame.
  function deliverResponse(msg) {
    const requestId = responseHandlersRef.current.get(msg.cmd);
    if (requestId && typeof requestId === 'string') {
      const resolver = responseHandlersRef.current.get(requestId);
      responseHandlersRef.current.delete(msg.cmd);
      responseHandlersRef.current.delete(requestId);
      if (resolver) resolver(msg.data);
    }
  }

  // Parse queued snapshot/delta JSON frames + flush once to React state
  function flushToState() {
    rafRef.current = null;
    const queue = pendingFramesRef.current;
    if (queue.length === 0) return;
    pendingFramesRef.current = [];

    let nextState = mergedSnapshotRef.current;
    for (let i = 0; i < queue.length; i++) {
      let msg;
      try { msg = JSON.parse(queue[i]); } catch { continue; }
      if (msg.type === 'response' && msg.cmd) {
        deliverResponse(msg);
        continue;
      }
      if (msg._delta && nextState) {
        const { _delta, ...patch } = msg;
        nextState = { ...nextState, ...patch };
      } else {
        if (msg._delta) {
          const { _delta, ...rest } = msg;
          nextState = rest;
        } else {
          nextState = msg;
        }
      }
    }
    if (!nextState) return;
    mergedSnapshotRef.current = nextState;

    // Learn how far this browser's clock is from the bot's before anything
    // renders a duration against it. Every countdown and "Xs ago" on the
    // dashboard is computed through this offset.
    setServerClockOffset(nextState.ts);

    // Track Binance price for tick animation
    const newPrice = nextState.lastPrice ?? nextState.btcPrice;
    if (newPrice != null && newPrice !== binancePriceRef.current) {
      binancePrevPriceRef.current = binancePriceRef.current;
      binancePriceRef.current = newPrice;
    }

    setData(nextState);
    setLoading(false);
    setBinancePrice(binancePriceRef.current);
    setBinancePrevPrice(binancePrevPriceRef.current);
  }

  function scheduleFlush() {
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafRef.current = requestAnimationFrame(flushToState);
    } else {
      rafRef.current = setTimeout(flushToState, 16) as unknown as number;
    }
  }

  function stopStaleCheck() {
    if (staleRef.current) { clearInterval(staleRef.current); staleRef.current = null; }
  }

  const connect = useCallback(() => {
    if (wsRef.current && wsRef.current.readyState <= 1) return;

    try {
      const ws = new WebSocket(buildBotWsUrl(asset));
      wsRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        reconMsRef.current = RECONNECT_MIN_MS;
        failCountRef.current = 0;
        lastMsgRef.current = Date.now();
        firstMsgRef.current = false; // Reset so first message on new connection flushes immediately

        // Stale check: if no message for 15s, force reconnect
        stopStaleCheck();
        staleRef.current = setInterval(() => {
          if (Date.now() - lastMsgRef.current > STALE_TIMEOUT_MS) {
            try { ws.close(); } catch (_e) { /* */ }
          }
        }, 5_000);
      };

      ws.onmessage = (evt) => {
        lastMsgRef.current = Date.now();
        // Command responses are delivered at once. They used to go through rawRef like snapshots,
        // and the bot broadcasts a snapshot every ~750ms: a snapshot landing before the next 500ms
        // flush overwrote the response, so the command's promise silently timed out (15s → null).
        if (typeof evt.data === 'string' && evt.data.startsWith('{"type":"response"')) {
          try {
            const resp = JSON.parse(evt.data);
            if (resp?.cmd) deliverResponse(resp);
          } catch { /* malformed frame — ignore */ }
          return;
        }
        if (typeof evt.data === 'string' && evt.data.startsWith('{"_delta":true')) {
          const q = pendingFramesRef.current;
          q.push(evt.data);
          if (q.length > MAX_QUEUED_DELTAS) q.splice(0, q.length - MAX_QUEUED_DELTAS);
        } else {
          // Full snapshot supersedes any earlier deltas
          pendingFramesRef.current = [evt.data];
        }

        // First message: flush immediately (don't wait for next animation frame)
        if (!firstMsgRef.current) {
          firstMsgRef.current = true;
          flushToState();
        } else {
          scheduleFlush();
        }
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return; // H7: stale WS guard
        setConnected(false);
        wsRef.current = null;
        stopStaleCheck();
        failCountRef.current++;
        // Never give up: after repeated failures keep probing at the slow ceiling,
        // so a token sync, tunnel restart or Wi-Fi change recovers without a reload.
        const wait = failCountRef.current >= BACKOFF_PAUSE_AFTER ? RECONNECT_MAX_MS : reconMsRef.current;
        if (failCountRef.current < BACKOFF_PAUSE_AFTER) reconMsRef.current = Math.min(RECONNECT_MAX_MS, Math.floor(wait * 2));
        reconnectRef.current = setTimeout(connect, wait);
      };

      ws.onerror = () => {
        try { ws.close(); } catch (_e) { /* */ }
      };
    } catch (_e) {
      failCountRef.current++;
      const wait = failCountRef.current >= BACKOFF_PAUSE_AFTER ? RECONNECT_MAX_MS : reconMsRef.current;
      if (failCountRef.current < BACKOFF_PAUSE_AFTER) reconMsRef.current = Math.min(RECONNECT_MAX_MS, Math.floor(wait * 2));
      reconnectRef.current = setTimeout(connect, wait);
    }
  }, [asset]);

  const reconnect = useCallback(() => {
    clearTimeout(reconnectRef.current);
    reconnectRef.current = null;
    failCountRef.current = 0;
    reconMsRef.current = RECONNECT_MIN_MS;
    const old = wsRef.current;
    wsRef.current = null;
    setConnected(false);
    try { old?.close(); } catch (_e) { /* */ }
    connect();
  }, [connect]);

  useEffect(() => {
    mergedSnapshotRef.current = null;
    pendingFramesRef.current = [];
    firstMsgRef.current = false;
    binancePriceRef.current = null;
    binancePrevPriceRef.current = null;
    setData(null);
    setLoading(true);
    setConnected(false);
    setBinancePrice(null);
    setBinancePrevPrice(null);
    connect();
    return () => {
      clearTimeout(reconnectRef.current);
      stopStaleCheck();
      if (rafRef.current !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafRef.current);
        else clearTimeout(rafRef.current);
        rafRef.current = null;
      }
      // M15: Clear pending command timeouts on unmount
      for (const t of pendingTimersRef.current) clearTimeout(t);
      pendingTimersRef.current.clear();
      responseHandlersRef.current.clear(); // Release pending resolvers on unmount
      pendingFramesRef.current = [];
      mergedSnapshotRef.current = null;
      const old = wsRef.current;
      wsRef.current = null;
      try { old?.close(); } catch (_e) { /* */ }
    };
  }, [connect]);

  // Reconnect on tab focus (single retry, doesn't reset backoff aggressively)
  useEffect(() => {
    const h = () => {
      if (document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        clearTimeout(reconnectRef.current);
        // Reset fail count so we get one fresh attempt, but keep backoff reasonable
        failCountRef.current = 0;
        reconMsRef.current = RECONNECT_MIN_MS;
        connect();
      }
    };
    document.addEventListener('visibilitychange', h);
    return () => document.removeEventListener('visibilitychange', h);
  }, [connect]);

  // setBankroll: send message to bot via WS
  const setBankroll = useCallback((value) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'setBankroll', value }));
    }
  }, []);

  // sendBotCommand: send command with optional payload, returns Promise for response
  const sendBotCommand = useCallback((type, payload) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Not connected'));
    }
    // M14: Reject if command of same type already pending (prevents race)
    if (responseHandlersRef.current.has(type)) {
      return Promise.reject(new Error(`Command '${type}' already pending`));
    }
    ws.send(JSON.stringify({ type, ...payload }));

    // Return promise that resolves when bot responds
    const requestId = `${type}_${Date.now()}`;
    return new Promise((resolve) => {
      responseHandlersRef.current.set(requestId, resolve);
      responseHandlersRef.current.set(type, requestId);
      // M15: Track timeout for cleanup on unmount
      const timerId = setTimeout(() => {
        pendingTimersRef.current.delete(timerId);
        if (responseHandlersRef.current.has(requestId)) {
          responseHandlersRef.current.delete(requestId);
          if (responseHandlersRef.current.get(type) === requestId) {
            responseHandlersRef.current.delete(type);
          }
          resolve(null);
        }
      }, 15_000);
      pendingTimersRef.current.add(timerId);
    });
  }, []);

  // forceSync: force USDC balance reconciliation via sendBotCommand
  const forceSync = useCallback(() => {
    return sendBotCommand('forceSync');
  }, [sendBotCommand]);

  return {
    data,
    loading,
    error: null,
    setBankroll,
    forceSync,
    sendBotCommand,
    botConnected: connected,
    reconnect,
    binancePrice,
    binancePrevPrice,
  };
}
