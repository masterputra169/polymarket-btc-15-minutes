/**
 * Binance USD-M Perpetual Futures public WebSocket stream (bookTicker + trade).
 *
 * Passive, record-only 1 Hz tape companion for BTC/ETH/SOL perpetual futures lead-lag
 * (50-200 ms spot lead) and 1 s signed perp taker flow (USD notional).
 * Total & non-blocking: errors are isolated, timers are unref'd, and disabling via
 * `BINANCE_PERP_WS_ENABLED=false` is a no-op.
 */

import { WebSocket, type RawData } from 'ws';
import { ACTIVE_ASSET_PROFILE } from '../config.ts';
import { createLogger } from '../logger.ts';

const log = createLogger('BinancePerpWS');

const HEARTBEAT_DEAD_MS = 25_000;
const HEARTBEAT_CHECK_MS = 5_000;
const RECONNECT_MAX_MS = 15_000;
const STALE_MS = 15_000;
const FLOW_WINDOW_MS = 1_000;
const MAX_FLOW_EVENTS = 4_000;

export interface BinancePerpSnapshot {
  price: number | null;
  bid: number | null;
  ask: number | null;
  /** Signed perp taker volume over the last 1 s in USD (buy notional - sell notional). */
  flowUsd1s: number | null;
  updatedAt: number;
}

interface FlowEvent {
  ts: number;
  signedUsd: number;
}

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectMs = 500;
let hbTimer: ReturnType<typeof setInterval> | null = null;
let lastMsgMs = 0;
let lastQuoteMs = 0;
let intentionalClose = false;
let _parseErrors = 0;

let _bid: number | null = null;
let _ask: number | null = null;
let _price: number | null = null;
let _connected = false;
let _flowEvents: FlowEvent[] = [];

function pruneFlow(now: number): void {
  const cutoff = now - FLOW_WINDOW_MS;
  let drop = 0;
  while (drop < _flowEvents.length && _flowEvents[drop].ts < cutoff) drop++;
  if (drop > 0) _flowEvents.splice(0, drop);
  if (_flowEvents.length > MAX_FLOW_EVENTS) {
    _flowEvents.splice(0, _flowEvents.length - MAX_FLOW_EVENTS);
  }
}

export function isConnected(): boolean { return _connected; }
export function getLastMsgTime(): number { return lastMsgMs; }

export function getPerpSnapshot(now = Date.now()): BinancePerpSnapshot {
  if (lastQuoteMs <= 0 || now - lastQuoteMs > STALE_MS || _price == null) {
    return { price: null, bid: null, ask: null, flowUsd1s: null, updatedAt: lastQuoteMs };
  }
  pruneFlow(now);
  let flowUsd1s = 0;
  for (let i = 0; i < _flowEvents.length; i++) {
    flowUsd1s += _flowEvents[i].signedUsd;
  }
  return {
    price: _price,
    bid: _bid,
    ask: _ask,
    flowUsd1s,
    updatedAt: lastQuoteMs,
  };
}

/**
 * Ingest a raw Binance Futures combined-stream JSON frame (`bookTicker`, `trade`, or `aggTrade`).
 * Exported for deterministic unit testing.
 */
export function ingestBinancePerpMessage(raw: RawData | string, now = Date.now()): void {
  lastMsgMs = now;
  try {
    const text = typeof raw === 'string' ? raw : raw.toString();
    const outer = JSON.parse(text);
    if (!outer || typeof outer !== 'object') return;

    const stream = typeof outer.stream === 'string' ? outer.stream : '';
    const d = outer.data && typeof outer.data === 'object' ? outer.data : outer;
    const minPx = ACTIVE_ASSET_PROFILE.minReasonablePrice;
    const maxPx = ACTIVE_ASSET_PROFILE.maxReasonablePrice;

    if (stream.endsWith('@bookTicker') || d.e === 'bookTicker' || (d.b !== undefined && d.a !== undefined && d.e === undefined)) {
      const bid = Number(d.b);
      const ask = Number(d.a);
      if (Number.isFinite(bid) && Number.isFinite(ask) && bid > minPx && ask >= bid && ask < maxPx) {
        _bid = bid;
        _ask = ask;
        _price = (bid + ask) / 2;
        lastQuoteMs = now;
      }
      return;
    }

    if (stream.endsWith('@trade') || stream.endsWith('@aggTrade') || d.e === 'trade' || d.e === 'aggTrade') {
      const px = Number(d.p);
      const qty = Number(d.q);
      if (!Number.isFinite(px) || !Number.isFinite(qty) || px <= minPx || px >= maxPx || qty <= 0) return;
      // Binance `m: true` means buyer is maker => aggressive taker SOLD.
      const sign = d.m === true ? -1 : 1;
      const notional = px * qty;
      if (Number.isFinite(notional)) {
        _flowEvents.push({ ts: now, signedUsd: sign * notional });
        pruneFlow(now);
      }
      if (_price == null) {
        _price = px;
        lastQuoteMs = now;
      }
    }
  } catch (err: any) {
    _parseErrors++;
    if (_parseErrors === 1 || _parseErrors % 500 === 0) {
      log.debug(`WS parse error #${_parseErrors}: ${err?.message || err}`);
    }
  }
}

function stopHb(): void {
  if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
}

function scheduleReconnect(): void {
  if (reconnectTimer || intentionalClose) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectMs);
  reconnectTimer.unref?.();
  reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
}

export function buildBinancePerpWsUrl(streamSymbol = ACTIVE_ASSET_PROFILE.binanceStream): string {
  const sym = streamSymbol.trim().toLowerCase();
  return `wss://fstream.binance.com/stream?streams=${sym}@bookTicker/${sym}@trade`;
}

export function connect(): void {
  if (process.env.BINANCE_PERP_WS_ENABLED === 'false') return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  intentionalClose = false;

  try {
    const url = buildBinancePerpWsUrl();
    const socket = new WebSocket(url);
    ws = socket;

    socket.on('open', () => {
      if (ws !== socket) { try { socket.close(); } catch {} return; }
      log.info(`Connected (${ACTIVE_ASSET_PROFILE.symbol} perp)`);
      _connected = true;
      reconnectMs = 500;
      lastMsgMs = Date.now();

      stopHb();
      hbTimer = setInterval(() => {
        if (Date.now() - lastMsgMs > HEARTBEAT_DEAD_MS) {
          log.warn('Silent — forcing reconnect');
          if (ws === socket) { ws = null; _connected = false; }
          stopHb();
          try { socket.close(); } catch {}
          scheduleReconnect();
        }
      }, HEARTBEAT_CHECK_MS);
      hbTimer.unref?.();
    });

    socket.on('message', (raw) => {
      ingestBinancePerpMessage(raw, Date.now());
    });

    socket.on('close', () => {
      if (ws === socket) {
        log.debug('Disconnected');
        _connected = false;
        ws = null;
        stopHb();
      }
      if (!intentionalClose) scheduleReconnect();
    });

    socket.on('error', (err: any) => {
      log.debug(`WS error: ${err?.message || err}`);
      try { socket.close(); } catch {}
    });
  } catch (connErr: any) {
    log.debug(`Connect failed: ${connErr?.message || connErr}`);
    scheduleReconnect();
  }
}

export function disconnect(): void {
  intentionalClose = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  stopHb();
  if (ws) { try { ws.close(); } catch {} ws = null; }
  _connected = false;
}

export function _resetForTest(): void {
  disconnect();
  intentionalClose = false;
  reconnectMs = 500;
  lastMsgMs = 0;
  lastQuoteMs = 0;
  _parseErrors = 0;
  _bid = null;
  _ask = null;
  _price = null;
  _flowEvents = [];
}
