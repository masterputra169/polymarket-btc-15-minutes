/**
 * Polymarket CLOB WebSocket stream for Node.js bot.
 * Real-time market prices + orderbook updates.
 * Ported from usePolymarketClobStream.js — same protocol, no React.
 *
 * Two sockets can exist at once: `ws` serves data and `pending` is a
 * replacement being brought up. A replacement is only promoted once it has
 * produced a quote, so changing subscription — at a market rollover or after a
 * health check — never opens a hole in the feed (make-before-break). The old
 * path closed first and reconnected through a 300ms timer plus a fresh TLS
 * handshake, which guaranteed a gap at every 15-minute rollover.
 */

import { WebSocket } from 'ws';
import { CONFIG } from '../config.ts';
import { toNumber, topLevels, depthNearTop } from '../../../src/utils.ts';
import { createLogger } from '../logger.ts';

const log = createLogger('ClobWS');

let _onTick: (() => void) | null = null;

/** Register a callback invoked whenever serving CLOB book/trade quotes update. */
export function setOnClobTick(cb: (() => void) | null): void {
  _onTick = cb;
}

const WS_URL = CONFIG.polymarket?.clobWsUrl || 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const PING_MS = CONFIG.polymarket?.clobPingIntervalMs || 10_000;
const HEARTBEAT_DEAD_MS = 15_000;
const HEARTBEAT_CHECK_MS = 10_000;
const SUB_WATCHDOG_MS = 8_000;
const RECONNECT_MAX_MS = 10_000;

/**
 * Ceiling on the gap between replacement attempts that never produced a book.
 *
 * A market can accept the handshake and the subscription and still send
 * nothing — a partial outage, or a token that has just resolved. Retrying on
 * the bare watchdog cadence means a new connection every 8s indefinitely,
 * which is an un-throttled connection stream to the same host that places
 * orders. The bot serves REST in the meantime, so backing off costs nothing.
 */
const REPLACEMENT_MAX_BACKOFF_MS = 60_000;

/**
 * A book quiet this long gets re-verified with a replacement socket.
 *
 * A quiet book is usually just a quiet book, but Polymarket can also drop a
 * subscription while the socket keeps answering PONG, and the two look
 * identical from here. The replacement's `book` snapshot settles it — and
 * because it is make-before-break, re-verifying costs no data. Must stay under
 * CLOB_HARD_STALE_MS, or the feed would go unusable before the check ran.
 */
export const QUIET_RESYNC_MS = 25_000;

let ws = null;
let pending = null;
let reconnectTimer = null;
let reconnectMs = 500;
let replacementTimer = null;
let replacementBackoffMs = 0;
let pingTimer = null;
let hbTimer = null;
let lastMsgMs = 0;
let lastDataMsgMs = 0;
let lastBookQuoteMs = 0;
let subscribed = false;
let shuttingDown = false;
let quoteSeq = 0;
let _parseErrors = 0;

/** Per-socket bookkeeping — two sockets are live during a swap. */
const socketState = new Map();

// Token IDs to subscribe
let tokenIds = { up: null, down: null };

// Public state
let _upPrice = null;
let _downPrice = null;
let _connected = false;
let _lastUpdate = 0;
const _orderbook = {
  up: { bestBid: null, bestAsk: null, spread: null, bidLiquidity: 0, askLiquidity: 0, bidSize: 0, askSize: 0, topAsks: [] as Array<[number, number]> },
  down: { bestBid: null, bestAsk: null, spread: null, bidLiquidity: 0, askLiquidity: 0, bidSize: 0, askSize: 0, topAsks: [] as Array<[number, number]> },
};

// Recent trade prints, followed tokens only. Record-only feed for order-flow features.
const RECENT_TRADES_MAX = 500;
let _recentTradeSeq = 0;
const _recentTrades: Array<{ t: number; seq: number; token: 'up' | 'down'; side: 'BUY' | 'SELL' | null; price: number; size: number }> = [];

export function getUpPrice() { return _upPrice; }
export function getDownPrice() { return _downPrice; }
export function getOrderbook() {
  return {
    up: { ..._orderbook.up, topAsks: _orderbook.up.topAsks.slice() },
    down: { ..._orderbook.down, topAsks: _orderbook.down.topAsks.slice() },
  };
}
export function getRecentTrades() { return _recentTrades.slice(); }
export function getTokenIds() { return { ...tokenIds }; }
export function getLastUpdate() { return _lastUpdate; }
/** Timestamp of last genuine quote (`book` or `price_change`), excluding trade-only frames. */
export function getLastBookQuoteMs() { return lastBookQuoteMs; }
export function isClobConnected() { return _connected; }

/** A side is only usable once we hold both of its quotes. */
function twoSided(side) { return side.bestBid !== null && side.bestAsk !== null; }

/** Either side holds at least one active quote (bid or ask) for extreme 99c/1c books. */
function hasQuote(side) { return side.bestBid !== null || side.bestAsk !== null; }

/**
 * What the freshness decision needs, as four independent facts.
 * `lastFrameMs` moves on ANY inbound frame (PONG included) and proves the link;
 * `lastQuoteMs` moves only on a frame that carried a quote. Collapsing the two
 * is what made a quiet book look like a dead one. See clobFreshness.ts.
 */
export function getFeedHealth() {
  return {
    now: Date.now(),
    connected: _connected,
    bookValid: hasQuote(_orderbook.up) || hasQuote(_orderbook.down),
    lastFrameMs: lastMsgMs,
    lastQuoteMs: lastDataMsgMs,
  };
}

/** Price strictly inside (0, 1) — Polymarket sends 0/1/"" boundary markers for empty book sides. */
function insidePrice(v: unknown): number | null {
  const p = toNumber(v);
  return p !== null && p > 0 && p < 1 ? p : null;
}

function bestLevelFromLevels(levels, side) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  let best = null;
  for (const lvl of levels) {
    const p = insidePrice(lvl?.price);
    if (p === null) continue;
    const size = toNumber(lvl?.size) ?? 0;
    if (size <= 0) continue;
    if (best === null || (side === 'bid' ? p > best.price : p < best.price)) best = { price: p, size };
  }
  return best;
}

function bestFromLevels(levels, side) {
  const best = bestLevelFromLevels(levels, side);
  return best ? best.price : null;
}

/** Is this asset one of the two we currently follow? */
function isFollowed(assetId) {
  return assetId === tokenIds.up || assetId === tokenIds.down;
}

/**
 * Mark that a quote-bearing frame arrived. Bumped seq is how a swap knows the
 * replacement is live.
 *
 * Only frames for the CURRENT tokens count. During a rollover the outgoing
 * socket is still subscribed to the previous market and keeps delivering;
 * counting those would report a fresh quote for a market whose first book has
 * not arrived yet.
 */
function markQuote() {
  quoteSeq++;
  lastDataMsgMs = Date.now();
}

function handleBookEvent(data) {
  const assetId = data.asset_id;
  if (!isFollowed(assetId)) return;
  markQuote();
  lastBookQuoteMs = Date.now();
  const bids = Array.isArray(data.bids) ? data.bids : [];
  const asks = Array.isArray(data.asks) ? data.asks : [];
  const validBids = bids.filter(l => insidePrice(l?.price) !== null);
  const validAsks = asks.filter(l => insidePrice(l?.price) !== null);
  const bidLevel = bestLevelFromLevels(validBids, 'bid');
  const askLevel = bestLevelFromLevels(validAsks, 'ask');
  const bestBid = bidLevel?.price ?? null;
  const bestAsk = askLevel?.price ?? null;
  const spread = bestBid !== null && bestAsk !== null && bestAsk >= bestBid ? bestAsk - bestBid : null;
  // Best levels first: the market channel lists both sides worst-first (see depthNearTop).
  const topAsks = bestAsk !== null ? topLevels(validAsks, 'ask', 5) : [];
  const bookData = {
    bestBid,
    bestAsk,
    spread,
    bidLiquidity: bestBid !== null ? depthNearTop(validBids, 'bid') : 0,
    askLiquidity: bestAsk !== null ? topAsks.reduce((acc, [, s]) => acc + s, 0) : 0,
    bidSize: bidLevel?.size ?? 0,
    askSize: askLevel?.size ?? 0,
    topAsks,
  };
  const nextPx = (bestBid !== null && bestAsk !== null) ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk);

  if (assetId === tokenIds.up) {
    Object.assign(_orderbook.up, bookData);
    if (nextPx !== null) _upPrice = nextPx;
  } else if (assetId === tokenIds.down) {
    Object.assign(_orderbook.down, bookData);
    if (nextPx !== null) _downPrice = nextPx;
  }
  _lastUpdate = Date.now();
}

function handlePriceChange(data) {
  // W3: Only count this as a quote if there are actual price changes.
  // CLOB can send price_change events with an empty changes array — treating
  // those as quotes would mask a genuinely stale book.
  const all = Array.isArray(data.price_changes) ? data.price_changes : [];
  const changes = all.filter(c => isFollowed(c?.asset_id));
  if (changes.length === 0) return;

  markQuote();
  lastBookQuoteMs = Date.now();

  for (const change of changes) {
    const assetId = change.asset_id;
    if (change.best_bid === undefined && change.best_ask === undefined) continue;
    const book = assetId === tokenIds.up ? _orderbook.up : assetId === tokenIds.down ? _orderbook.down : null;
    if (!book) continue;
    const bestBid = insidePrice(change.best_bid);
    const bestAsk = insidePrice(change.best_ask);
    const spread = bestBid !== null && bestAsk !== null && bestAsk >= bestBid ? bestAsk - bestBid : null;
    book.bestBid = bestBid;
    book.bestAsk = bestAsk;
    book.spread = spread;
    if (bestBid === null) {
      book.bidLiquidity = 0;
      book.bidSize = 0;
    }
    if (bestAsk === null) {
      book.askLiquidity = 0;
      book.askSize = 0;
      book.topAsks = [];
    } else if (book.topAsks.length > 0 && Math.abs(bestAsk - book.topAsks[0][0]) > 1e-6) {
      // Top-of-book shifted on price_change; clear stale multi-level ladder until next book event.
      book.topAsks = [];
    }
    const nextPx = (bestBid !== null && bestAsk !== null) ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk);
    if (nextPx !== null) {
      if (assetId === tokenIds.up) _upPrice = nextPx;
      else if (assetId === tokenIds.down) _downPrice = nextPx;
    }
  }
  _lastUpdate = Date.now();
}

function handleLastTradePrice(data) {
  const assetId = data.asset_id;
  if (!isFollowed(assetId)) return;
  markQuote();

  const p = toNumber(data.price);
  if (p === null) return;
  const token = assetId === tokenIds.up ? 'up' : assetId === tokenIds.down ? 'down' : null;
  if (token) {
    const sideRaw = String(data.side ?? '').toUpperCase();
    const side = sideRaw === 'BUY' || sideRaw === 'SELL' ? sideRaw : null;
    const size = toNumber(data.size) ?? toNumber(data.amount) ?? 0;
    _recentTrades.push({ t: Date.now(), seq: ++_recentTradeSeq, token, side, price: p, size });
    if (_recentTrades.length > RECENT_TRADES_MAX) _recentTrades.shift();
  }
  if (assetId === tokenIds.up && _upPrice === null) { _upPrice = p; _lastUpdate = Date.now(); }
  else if (assetId === tokenIds.down && _downPrice === null) { _downPrice = p; _lastUpdate = Date.now(); }
}

// ── Socket bookkeeping ──────────────────────────────────────────────────────

function stateOf(socket) {
  let st = socketState.get(socket);
  if (!st) { st = { watchdog: null, gotQuote: false }; socketState.set(socket, st); }
  return st;
}

function clearWatchdog(socket) {
  const st = socketState.get(socket);
  if (st?.watchdog) { clearTimeout(st.watchdog); st.watchdog = null; }
}

/** Close a socket we no longer track. Its close handler finds it is neither `ws` nor `pending` and stays inert. */
function closeQuietly(socket) {
  if (!socket) return;
  clearWatchdog(socket);
  socketState.delete(socket);
  try { socket.close(); } catch {}
}

function stopTimers() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
}

function startTimers() {
  stopTimers();
  // Ping both sockets during a swap — a standby that is never pinged can be
  // culled by the server before it has had a chance to deliver its first book.
  pingTimer = setInterval(() => {
    for (const s of [ws, pending]) {
      if (s && s.readyState === WebSocket.OPEN) {
        try { s.send('PING'); } catch {}
      }
    }
  }, PING_MS);
  hbTimer = setInterval(healthCheck, HEARTBEAT_CHECK_MS);
}

function healthCheck() {
  const now = Date.now();
  if (pending || replacementTimer) return; // a replacement is already on its way

  // No inbound frame at all, not even a PONG. Bring up a replacement rather
  // than tearing the link down — the current book stays usable meanwhile.
  if (now - lastMsgMs > HEARTBEAT_DEAD_MS) {
    log.warn('Silent — bringing up a replacement socket');
    openReplacement();
    return;
  }

  // Link is alive but no quote has moved. Cannot tell a quiet book from a
  // dropped subscription without asking, so ask — gaplessly.
  if (subscribed && lastDataMsgMs > 0 && now - lastDataMsgMs > QUIET_RESYNC_MS) {
    log.debug(`Book quiet ${Math.round((now - lastDataMsgMs) / 1000)}s — re-verifying with a replacement socket`);
    openReplacement();
  }
}

function doSubscribe(socket) {
  const ids = [tokenIds.up, tokenIds.down].filter(Boolean);
  if (ids.length === 0) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;

  const st = stateOf(socket);
  clearWatchdog(socket);
  try {
    socket.send(JSON.stringify({ assets_ids: ids, type: 'market' }));
    st.gotQuote = false;
    if (socket === ws) {
      subscribed = true;
      // Not Date.now(): subscribing is not a quote. Claiming one here would make
      // a feed that has never produced data look freshly quoted.
      lastDataMsgMs = 0;
    }
    st.watchdog = setTimeout(() => {
      st.watchdog = null;
      if (st.gotQuote) return;
      if (socket === pending) {
        log.warn('Replacement silent 8s after subscribe — discarding and retrying');
        pending = null;
        closeQuietly(socket);
        scheduleReplacement();
      } else if (socket === ws && !pending) {
        // Only when nothing is already in flight — otherwise the outgoing
        // socket's watchdog would cancel the replacement being brought up.
        log.warn('No data 8s after subscribe — bringing up a replacement socket');
        scheduleReplacement();
      }
    }, SUB_WATCHDOG_MS);
    log.debug(`Subscribed to ${ids.length} tokens`);
  } catch (err) {
    log.warn(`Subscribe failed: ${err.message}`);
    if (socket === pending) { pending = null; closeQuietly(socket); }
    scheduleReconnect();
  }
}

/** Retry a replacement on an exponential delay, so repeated failures do not hammer. */
function scheduleReplacement() {
  if (shuttingDown || replacementTimer || pending) return;
  replacementBackoffMs = replacementBackoffMs
    ? Math.min(REPLACEMENT_MAX_BACKOFF_MS, replacementBackoffMs * 2)
    : 500;
  replacementTimer = setTimeout(() => {
    replacementTimer = null;
    openReplacement();
  }, replacementBackoffMs);
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer || pending) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, reconnectMs);
  reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
}

function invalidateOrderbook() {
  // Clear cached orderbook + prices on disconnect/reconnect so stale data is never used.
  // Only use orderbook data once fresh data arrives after reconnection.
  _upPrice = null;
  _downPrice = null;
  _orderbook.up = { bestBid: null, bestAsk: null, spread: null, bidLiquidity: 0, askLiquidity: 0, bidSize: 0, askSize: 0, topAsks: [] };
  _orderbook.down = { bestBid: null, bestAsk: null, spread: null, bidLiquidity: 0, askLiquidity: 0, bidSize: 0, askSize: 0, topAsks: [] };
  _recentTrades.length = 0;
  _lastUpdate = 0;
  lastBookQuoteMs = 0;
}

/**
 * Swap a proven replacement in. `ws` is reassigned BEFORE the outgoing socket is
 * closed, so the outgoing close handler sees a socket it no longer owns and does
 * not invalidate the book or schedule a reconnect.
 */
function promote(socket) {
  if (ws === socket) return;
  const outgoing = ws;
  ws = socket;
  pending = null;
  // It just delivered a quote, so its link is provably alive right now — it
  // must not inherit the silence of the socket it is replacing.
  lastMsgMs = Date.now();
  _connected = true;
  subscribed = true;
  reconnectMs = 500;
  replacementBackoffMs = 0;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  startTimers();
  closeQuietly(outgoing);
  log.debug('Replacement socket promoted');
}

function newSocket() {
  try {
    const socket = new WebSocket(WS_URL);

    socket.on('open', () => {
      // Superseded while connecting — drop it.
      if (socket !== ws && socket !== pending) { try { socket.close(); } catch {} return; }

      // Only the SERVING socket's frames prove the feed is alive. A standby's
      // handshake and PONGs must not refresh this, or a black-holed `ws` —
      // which never fires 'close' and so keeps a frozen book — would look
      // healthy for as long as replacements keep connecting behind it.
      if (socket === ws) {
        lastMsgMs = Date.now();
        log.info('Connected');
        _connected = true;
        reconnectMs = 500;
        startTimers();
      }
      if (tokenIds.up || tokenIds.down) doSubscribe(socket);
    });

    socket.on('message', (raw) => {
      if (socket !== ws && socket !== pending) return;
      if (socket === ws) lastMsgMs = Date.now();
      try {
        const str = typeof raw === 'string' ? raw : raw.toString();
        if (str === 'PONG' || str === '') return;
        const msg = JSON.parse(str);
        const before = quoteSeq;
        switch (msg.event_type) {
          case 'book': handleBookEvent(msg); break;
          case 'price_change': handlePriceChange(msg); break;
          case 'last_trade_price': handleLastTradePrice(msg); break;
        }
        if (quoteSeq !== before) {
          stateOf(socket).gotQuote = true;
          clearWatchdog(socket);
          if (socket === pending) promote(socket);
          else if (socket === ws) replacementBackoffMs = 0; // feed is healthy again
          if (socket === ws) _onTick?.();
        }
      } catch (err) {
        if (++_parseErrors % 100 === 1) log.debug(`WS parse error (${_parseErrors}): ${err.message}`);
      }
    });

    socket.on('close', () => {
      const wasServing = ws === socket;
      const wasPending = pending === socket;
      clearWatchdog(socket);
      socketState.delete(socket);

      if (wasPending) {
        pending = null;
        if (!ws) scheduleReconnect();
        return;
      }
      // Neither serving nor pending: superseded by a promotion. Stay inert.
      if (!wasServing) return;

      ws = null;
      _connected = false;
      subscribed = false;
      invalidateOrderbook();
      // A replacement already in flight will promote itself; don't race it —
      // and keep the ping running, because that standby is now the only socket
      // left and an unpinged one can be culled before it delivers its book.
      if (!pending) { stopTimers(); scheduleReconnect(); }
    });

    socket.on('error', (err) => {
      log.debug(`WS error: ${err?.message || err}`);
      try { socket.close(); } catch {}
    });

    return socket;
  } catch {
    return null;
  }
}

/** Bring up a standby socket alongside the serving one. */
function openReplacement() {
  if (shuttingDown) return;
  if (pending) closeQuietly(pending);
  pending = newSocket();
  if (!pending) scheduleReconnect();
  else if (!pingTimer) startTimers();
}

export function connect() {
  shuttingDown = false;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (pending) return;

  const socket = newSocket();
  if (!socket) { scheduleReconnect(); return; }
  ws = socket;
}

/**
 * Set token IDs and trigger fresh subscription.
 *
 * The outgoing book describes a different market, so it is dropped at once —
 * but the outgoing *socket* is kept until the replacement has a book, which
 * removes the reconnect gap from every rollover.
 */
export function setTokenIds(upTokenId, downTokenId) {
  const changed = tokenIds.up !== upTokenId || tokenIds.down !== downTokenId;
  if (!changed) return;
  log.info('Token IDs changed — re-subscribing');
  tokenIds = { up: upTokenId, down: downTokenId };
  _recentTrades.length = 0;
  invalidateOrderbook();
  lastDataMsgMs = 0;
  lastBookQuoteMs = 0;

  // A replacement already in flight is subscribed to the market we just left.
  // Re-point it: if it is open, resubscribe in place; if it is still
  // connecting, its own open handler will pick up the new tokenIds. Either way
  // it stays the path forward, so nothing else needs to be opened.
  if (pending) {
    if (pending.readyState === WebSocket.OPEN) doSubscribe(pending);
    return;
  }

  if (ws && ws.readyState === WebSocket.OPEN) {
    // Cold start: the socket is up but was connected before the market was
    // known, so there is no subscription to preserve and nothing to make
    // before we break. Subscribe in place.
    if (!subscribed) doSubscribe(ws);
    else openReplacement();
  } else connect();
}

export function disconnect() {
  shuttingDown = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (replacementTimer) { clearTimeout(replacementTimer); replacementTimer = null; }
  replacementBackoffMs = 0;
  stopTimers();
  const sockets = [ws, pending];
  ws = null;
  pending = null;
  for (const s of sockets) closeQuietly(s);
  socketState.clear();
  _connected = false;
}
