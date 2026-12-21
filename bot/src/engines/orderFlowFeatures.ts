/**
 * Order-flow features — record-only P0.
 *
 * Pure(ish) module fed from the existing CLOB book and trade prints. It never
 * changes a trade decision. Values are intended for future model research and
 * are exposed in the JEV log / status snapshot.
 */
export type OrderFlowBook = {
  bestBid: number | null;
  bestAsk: number | null;
  spread?: number | null;
  bidLiquidity?: number;
  askLiquidity?: number;
  bidSize?: number;
  askSize?: number;
  /** Optional L2 bid ladder sorted best-first: [price, size][]. */
  topBids?: Array<[number, number]>;
  /** Optional L2 ask ladder sorted best-first: [price, size][]. */
  topAsks?: Array<[number, number]>;
  /** Optional timestamp (ms) when this book last changed. */
  updatedMs?: number | null;
};
export type OrderFlowTrade = {
  t: number;
  token: 'up' | 'down';
  side: 'BUY' | 'SELL' | null;
  price: number;
  size: number;
};
export type OrderFlowFeatures = {
  ok: boolean;
  sampleCount: number;
  updatedAt: number;
  spread: number | null;
  mid: number | null;
  microprice: number | null;
  micropriceEdgePct: number | null;
  ofi: number;
  /** Multi-level Cont-Kukanov-Stoikov OFI (UP - DN combined), normalized by avg L1 depth. */
  ofi1c3s?: number;
  ofi5c3s?: number;
  ofi1c10s?: number;
  ofi5c10s?: number;
  /** Hawkes EMA event-intensity imbalance on mid changes (3s and 10s decay constants). */
  hawkesImb3s?: number;
  hawkesImb10s?: number;
  /** Book age in ms since last observed quote change (ua_ms). */
  bookAgeMs?: number | null;
  /** BTC spot move in bps since last CLOB book update (for stale-quote detection). */
  btcMoveSinceBookBps?: number | null;
  depthImbalance: number;
  topImbalance: number;
  tradeImbalance: number;
  vpin: number;
  /** Kyle's Lambda (Δmid_cents / signed_shares × 1000) — price impact per 1,000 signed shares */
  kylesLambda?: number | null;
  /** OLS R² of Δmid on signed volume in [0, 1] */
  kylesLambdaR2?: number | null;
  tradeCount: number;
  buyVolume: number;
  sellVolume: number;
};

export interface OrderFlowBookOpts {
  btcPrice?: number | null;
  bookAgeMs?: number | null;
}

/**
 * Exact Cont-Kukanov-Stoikov multi-level OFI across levels 0..maxLevels-1.
 * Bids must be sorted descending by price; asks ascending by price.
 */
export function computeCksOfiLevels(
  prevBids: ReadonlyArray<readonly [number, number]>,
  prevAsks: ReadonlyArray<readonly [number, number]>,
  curBids: ReadonlyArray<readonly [number, number]>,
  curAsks: ReadonlyArray<readonly [number, number]>,
  maxLevels = 5,
): { ofi1: number; ofi3: number; ofi5: number } {
  let ofi1 = 0;
  let ofi3 = 0;
  let ofi5 = 0;
  const n = Math.min(maxLevels, prevBids.length, curBids.length, prevAsks.length, curAsks.length);
  for (let k = 0; k < n; k++) {
    const [pb0, qb0] = prevBids[k];
    const [pb1, qb1] = curBids[k];
    const eb = (pb1 >= pb0 ? qb1 : 0) - (pb1 <= pb0 ? qb0 : 0);

    const [pa0, qa0] = prevAsks[k];
    const [pa1, qa1] = curAsks[k];
    const ea = (pa1 <= pa0 ? qa1 : 0) - (pa1 >= pa0 ? qa0 : 0);

    const dk = eb - ea;
    if (k === 0) ofi1 = dk;
    if (k < 3) ofi3 += dk;
    ofi5 += dk;
  }
  return { ofi1, ofi3, ofi5 };
}

function extractLevels(book: OrderFlowBook | null): { bids: Array<[number, number]>; asks: Array<[number, number]> } | null {
  if (!book) return null;
  const bid = finite(book.bestBid);
  const ask = finite(book.bestAsk);
  if (bid == null || ask == null || ask <= bid) return null;
  const bidSize = Math.max(0, finite(book.bidSize) ?? 0);
  const askSize = Math.max(0, finite(book.askSize) ?? 0);
  const bids: Array<[number, number]> = Array.isArray(book.topBids) && book.topBids.length > 0
    ? book.topBids.slice(0, 5)
    : [[bid, bidSize]];
  const asks: Array<[number, number]> = Array.isArray(book.topAsks) && book.topAsks.length > 0
    ? book.topAsks.slice(0, 5)
    : [[ask, askSize]];
  return { bids, asks };
}

const TRADE_WINDOW_MS = 5 * 60_000;
const MAX_TRADE_SAMPLES = 500;
const VPIN_BUCKETS = 10;
const LAMBDA_MIN_OBS = 5;
const OFI_KEEP_MS = 35_000;
const BTC_KEEP_MS = 35_000;

interface OfiSample {
  t: number;
  ofi1c: number;
  ofi5c: number;
  depth1: number;
}

let _slug: string | null = null;
let _prevUp: OrderFlowBook | null = null;
let _prevUpLevels: { bids: Array<[number, number]>; asks: Array<[number, number]> } | null = null;
let _prevDownLevels: { bids: Array<[number, number]>; asks: Array<[number, number]> } | null = null;
let _ofiRing: OfiSample[] = [];
let _btcRing: Array<{ t: number; p: number }> = [];
let _hawkUp3 = 0;
let _hawkDn3 = 0;
let _hawkUp10 = 0;
let _hawkDn10 = 0;
let _lastHawkMs: number | null = null;
let _lastBookChangeMs: number | null = null;
let _ofi1c3s = 0;
let _ofi5c3s = 0;
let _ofi1c10s = 0;
let _ofi5c10s = 0;
let _hawkesImb3s = 0;
let _hawkesImb10s = 0;
let _bookAgeMs: number | null = null;
let _btcMoveSinceBookBps: number | null = null;
let _sampleCount = 0;
let _updatedAt = 0;
let _spread: number | null = null;
let _mid: number | null = null;
let _microprice: number | null = null;
let _micropriceEdgePct: number | null = null;
let _ofi = 0;
let _depthImbalance = 0;
let _topImbalance = 0;
let _tradeImbalance = 0;
let _vpin = 0;
let _kylesLambda: number | null = null;
let _kylesLambdaR2: number | null = null;
let _buyVolume = 0;
let _sellVolume = 0;
let _tradeCount = 0;

function finite(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}
function clamp(n: number): number { return Math.max(-1, Math.min(1, n)); }
function norm(n: number, den: number): number { return den > 0 ? clamp(n / den) : 0; }
function imbalance(a: number, b: number): number { const s = a + b; return s > 0 ? clamp((a - b) / s) : 0; }

function btcAtOrBefore(targetMs: number): number | null {
  for (let i = _btcRing.length - 1; i >= 0; i--) {
    if (_btcRing[i].t <= targetMs) return _btcRing[i].p;
  }
  return null;
}

export function resetOrderFlow(): void {
  _slug = null;
  _prevUp = null;
  _prevUpLevels = null;
  _prevDownLevels = null;
  _ofiRing = [];
  _btcRing = [];
  _hawkUp3 = 0;
  _hawkDn3 = 0;
  _hawkUp10 = 0;
  _hawkDn10 = 0;
  _lastHawkMs = null;
  _lastBookChangeMs = null;
  _ofi1c3s = 0;
  _ofi5c3s = 0;
  _ofi1c10s = 0;
  _ofi5c10s = 0;
  _hawkesImb3s = 0;
  _hawkesImb10s = 0;
  _bookAgeMs = null;
  _btcMoveSinceBookBps = null;
  _sampleCount = 0;
  _updatedAt = 0;
  _spread = null;
  _mid = null;
  _microprice = null;
  _micropriceEdgePct = null;
  _ofi = 0;
  _depthImbalance = 0;
  _topImbalance = 0;
  _tradeImbalance = 0;
  _vpin = 0;
  _kylesLambda = null;
  _kylesLambdaR2 = null;
  _buyVolume = 0;
  _sellVolume = 0;
  _tradeCount = 0;
}

export function recordOrderFlowBook(
  up: OrderFlowBook | null,
  down: OrderFlowBook | null,
  slug: string | null,
  now = Date.now(),
  opts?: OrderFlowBookOpts,
): void {
  if (slug !== _slug) {
    resetOrderFlow();
    _slug = slug;
  }
  const btcPrice = finite(opts?.btcPrice);
  if (btcPrice != null && btcPrice > 0) {
    _btcRing.push({ t: now, p: btcPrice });
    const btcCut = now - BTC_KEEP_MS;
    while (_btcRing.length > 1 && _btcRing[0].t < btcCut) _btcRing.shift();
  }

  const bid = up ? finite(up.bestBid) : null;
  const ask = up ? finite(up.bestAsk) : null;
  if (bid == null || ask == null || ask <= bid) return;
  const bidSize = Math.max(0, finite(up?.bidSize) ?? 0);
  const askSize = Math.max(0, finite(up?.askSize) ?? 0);
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  const micro = bidSize + askSize > 0 ? (ask * bidSize + bid * askSize) / (bidSize + askSize) : mid;

  const curUpLvls = extractLevels(up);
  const curDnLvls = extractLevels(down);

  // Track book change timestamp for ua_ms when caller does not supply explicit age.
  const bookChanged =
    _prevUp == null ||
    _prevUp.bestBid !== bid ||
    _prevUp.bestAsk !== ask ||
    _prevUp.bidSize !== bidSize ||
    _prevUp.askSize !== askSize;
  if (bookChanged) _lastBookChangeMs = now;

  // Multi-level Cont-Kukanov-Stoikov OFI (L1 and L1-5, UP - DN combined).
  let stepOfi1 = 0;
  if (_prevUpLevels && curUpLvls) {
    const upOfi = computeCksOfiLevels(_prevUpLevels.bids, _prevUpLevels.asks, curUpLvls.bids, curUpLvls.asks, 5);
    const dnOfi = (_prevDownLevels && curDnLvls)
      ? computeCksOfiLevels(_prevDownLevels.bids, _prevDownLevels.asks, curDnLvls.bids, curDnLvls.asks, 5)
      : { ofi1: 0, ofi3: 0, ofi5: 0 };
    stepOfi1 = upOfi.ofi1;
    _ofiRing.push({
      t: now,
      ofi1c: upOfi.ofi1 - dnOfi.ofi1,
      ofi5c: upOfi.ofi5 - dnOfi.ofi5,
      depth1: bidSize + askSize,
    });
    const ofiCut = now - OFI_KEEP_MS;
    while (_ofiRing.length > 1 && _ofiRing[0].t < ofiCut) _ofiRing.shift();
  }

  // Backward-compatible normalized single-step L1 CKS OFI.
  const prevBidSize = Math.max(0, finite(_prevUp?.bidSize) ?? 0);
  const prevAskSize = Math.max(0, finite(_prevUp?.askSize) ?? 0);
  const bidDelta = bidSize - prevBidSize;
  const askDelta = askSize - prevAskSize;
  _ofi = _prevUp
    ? norm(stepOfi1, bidSize + askSize + Math.abs(bidDelta) + Math.abs(askDelta))
    : 0;

  // Rolling 3s and 10s combined CKS OFI sums normalized by avg L1 depth (min 10).
  let o1c3 = 0, o5c3 = 0, o1c10 = 0, o5c10 = 0, d1Sum = 0, d1Cnt = 0;
  for (let i = 0; i < _ofiRing.length; i++) {
    const s = _ofiRing[i];
    const ageMs = now - s.t;
    if (ageMs <= 30_000) {
      d1Sum += s.depth1;
      d1Cnt++;
    }
    if (ageMs <= 10_000) {
      o1c10 += s.ofi1c;
      o5c10 += s.ofi5c;
    }
    if (ageMs <= 3_000) {
      o1c3 += s.ofi1c;
      o5c3 += s.ofi5c;
    }
  }
  const normD = Math.max(d1Cnt > 0 ? d1Sum / d1Cnt : Math.max(bidSize + askSize, 1), 10);
  _ofi1c3s = o1c3 / normD;
  _ofi5c3s = o5c3 / normD;
  _ofi1c10s = o1c10 / normD;
  _ofi5c10s = o5c10 / normD;

  // Hawkes EMA event-intensity imbalance (tau = 3s and 10s).
  if (_lastHawkMs != null) {
    const dtSec = Math.max(0, (now - _lastHawkMs) / 1000);
    const dec3 = Math.exp(-dtSec / 3);
    const dec10 = Math.exp(-dtSec / 10);
    _hawkUp3 *= dec3;
    _hawkDn3 *= dec3;
    _hawkUp10 *= dec10;
    _hawkDn10 *= dec10;
  }
  if (_mid != null) {
    const dm = mid - _mid;
    if (dm > 1e-5) {
      _hawkUp3 += 1;
      _hawkUp10 += 1;
    } else if (dm < -1e-5) {
      _hawkDn3 += 1;
      _hawkDn10 += 1;
    }
  }
  _lastHawkMs = now;
  _hawkesImb3s = (_hawkUp3 - _hawkDn3) / (_hawkUp3 + _hawkDn3 + 0.5);
  _hawkesImb10s = (_hawkUp10 - _hawkDn10) / (_hawkUp10 + _hawkDn10 + 0.5);

  // Book staleness (ua_ms) and BTC move since book update (bps).
  const explicitAge = finite(opts?.bookAgeMs);
  const upUpdatedMs = finite(up?.updatedMs);
  const derivedAge = explicitAge != null
    ? Math.max(0, explicitAge)
    : upUpdatedMs != null
      ? Math.max(0, now - upUpdatedMs)
      : _lastBookChangeMs != null
        ? Math.max(0, now - _lastBookChangeMs)
        : 0;
  _bookAgeMs = derivedAge;
  if (btcPrice != null && btcPrice > 0) {
    const uaMsClamped = Math.min(30_000, derivedAge);
    const btcAtBook = uaMsClamped >= 500 ? btcAtOrBefore(now - uaMsClamped) : btcPrice;
    _btcMoveSinceBookBps = (btcAtBook != null && btcAtBook > 0)
      ? ((btcPrice - btcAtBook) / btcAtBook) * 1e4
      : 0;
  } else {
    _btcMoveSinceBookBps = null;
  }

  _spread = spread;
  _mid = mid;
  _microprice = micro;
  _micropriceEdgePct = mid > 0 ? ((micro - mid) / mid) * 100 : null;
  _topImbalance = imbalance(bidSize, askSize);
  const bidDepth = Math.max(0, finite(up?.bidLiquidity) ?? 0);
  const askDepth = Math.max(0, finite(up?.askLiquidity) ?? 0);
  _depthImbalance = imbalance(bidDepth, askDepth);
  _prevUp = { bestBid: bid, bestAsk: ask, bidSize, askSize, bidLiquidity: bidDepth, askLiquidity: askDepth, spread };
  _prevUpLevels = curUpLvls;
  if (curDnLvls) _prevDownLevels = curDnLvls;
  _sampleCount++;
  _updatedAt = now;
}

export function recordOrderFlowTrades(trades: OrderFlowTrade[], slug: string | null, now = Date.now()): void {
  if (slug !== _slug) {
    resetOrderFlow();
    _slug = slug;
  }
  const cutoff = now - TRADE_WINDOW_MS;
  const recent = trades.filter((t) => t && Number.isFinite(t.t) && t.t >= cutoff).slice(-MAX_TRADE_SAMPLES);
  let buy = 0;
  let sell = 0;
  let count = 0;
  for (const t of recent) {
    const size = Math.max(0, Number(t.size) || 0);
    if (size <= 0 || !t.side) continue;
    count++;
    // A buy of UP or a sell of DOWN is bullish pressure; the reverse is bearish.
    if ((t.token === 'up' && t.side === 'BUY') || (t.token === 'down' && t.side === 'SELL')) buy += size;
    else if ((t.token === 'up' && t.side === 'SELL') || (t.token === 'down' && t.side === 'BUY')) sell += size;
  }
  _buyVolume = buy;
  _sellVolume = sell;
  _tradeCount = count;
  _tradeImbalance = imbalance(buy, sell);
  // Volume-bucketed VPIN proxy: average absolute bucket imbalance over N buckets.
  const total = buy + sell;
  if (total <= 0) { _vpin = 0; return; }
  const target = total / VPIN_BUCKETS;
  let bucketBuy = 0;
  let bucketSell = 0;
  let vpinSum = 0;
  let buckets = 0;
  for (const t of recent) {
    const size = Math.max(0, Number(t.size) || 0);
    if (size <= 0 || !t.side) continue;
    const bullish = (t.token === 'up' && t.side === 'BUY') || (t.token === 'down' && t.side === 'SELL');
    let remaining = size;
    while (remaining > 0) {
      const take = Math.min(remaining, Math.max(0, target - bucketBuy - bucketSell));
      if (take <= 0) break;
      if (bullish) bucketBuy += take; else bucketSell += take;
      remaining -= take;
      const filled = bucketBuy + bucketSell;
      if (filled >= target - 1e-9) {
        vpinSum += Math.abs(bucketBuy - bucketSell) / Math.max(1e-9, filled);
        buckets++;
        bucketBuy = 0;
        bucketSell = 0;
        if (buckets >= VPIN_BUCKETS) break;
      }
    }
    if (buckets >= VPIN_BUCKETS) break;
  }
  if (buckets > 0) _vpin = Math.max(0, Math.min(1, vpinSum / buckets));

  // Kyle's Lambda (ΔP_up = λ · SignedVolume): OLS over consecutive UP-equivalent trade prints.
  // Reported in cents per 1,000 signed shares (positive = normal price impact; higher = thinner liquidity / informed flow).
  const xs: number[] = [];
  const ys: number[] = [];
  let prevUpPx: number | null = null;
  for (const t of recent) {
    const size = Math.max(0, Number(t.size) || 0);
    const px = finite(t.price);
    if (size <= 0 || !t.side || px == null || px <= 0 || px >= 1) continue;
    const upPx = t.token === 'up' ? px : (1 - px);
    const bullish = (t.token === 'up' && t.side === 'BUY') || (t.token === 'down' && t.side === 'SELL');
    const signedVol = bullish ? size : -size;
    if (prevUpPx != null) {
      xs.push(signedVol);
      ys.push((upPx - prevUpPx) * 100); // cents
    }
    prevUpPx = upPx;
  }
  if (xs.length >= LAMBDA_MIN_OBS) {
    const n = xs.length;
    let sumX = 0, sumY = 0;
    for (let i = 0; i < n; i++) { sumX += xs[i]; sumY += ys[i]; }
    const meanX = sumX / n;
    const meanY = sumY / n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - meanX;
      const dy = ys[i] - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    if (sxx > 1e-6) {
      const slopePerShare = sxy / sxx;
      _kylesLambda = +(slopePerShare * 1000).toFixed(4);
      _kylesLambdaR2 = syy > 1e-9 ? +Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy))).toFixed(3) : 0;
    } else {
      _kylesLambda = null;
      _kylesLambdaR2 = null;
    }
  } else {
    _kylesLambda = null;
    _kylesLambdaR2 = null;
  }
}

export function getOrderFlowFeatures(): OrderFlowFeatures {
  return {
    ok: _sampleCount > 0,
    sampleCount: _sampleCount,
    updatedAt: _updatedAt,
    spread: _spread,
    mid: _mid,
    microprice: _microprice,
    micropriceEdgePct: _micropriceEdgePct,
    ofi: _ofi,
    ofi1c3s: _ofi1c3s,
    ofi5c3s: _ofi5c3s,
    ofi1c10s: _ofi1c10s,
    ofi5c10s: _ofi5c10s,
    hawkesImb3s: _hawkesImb3s,
    hawkesImb10s: _hawkesImb10s,
    bookAgeMs: _bookAgeMs,
    btcMoveSinceBookBps: _btcMoveSinceBookBps,
    depthImbalance: _depthImbalance,
    topImbalance: _topImbalance,
    tradeImbalance: _tradeImbalance,
    vpin: _vpin,
    kylesLambda: _kylesLambda,
    kylesLambdaR2: _kylesLambdaR2,
    tradeCount: _tradeCount,
    buyVolume: _buyVolume,
    sellVolume: _sellVolume,
  };
}
