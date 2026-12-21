/**
 * Signal computation pipeline — takes raw fetched data, returns all signal state.
 *
 * Owns: marketUpHistory ring buffer
 * Exports: computeSignals()
 *
 * Extracted from loop.js lines 821-1011 (indicators, scoring, ML, edge, etc.).
 */

import { computeAllIndicators, type AllIndicatorsResult } from '../../../src/hooks/computeIndicators.ts';
import { scoreDirection, applyTimeAwareness } from '../../../src/engines/probability.ts';
import { computeEdge } from '../../../src/engines/edge.ts';
import { analyzeOrderbook } from '../../../src/engines/orderbook.ts';
import { getSessionName } from '../../../src/utils.ts';
import { detectArbitrage } from './arbitrage.ts';
import { recordOrderbookSnapshot, getOrderbookFlow } from './orderbookFlow.ts';
import { recordOrderFlowBook, recordOrderFlowTrades } from './orderFlowFeatures.ts';
import { getSignalModifiers } from '../adapters/signalPerfStore.ts';
import { getTrainedSignalModifiers } from '../adapters/mlLoader.ts';
import { simulateBTCPaths } from './monteCarlo.ts';
import { computeCrossFeedMetrics, computeOracleDeltaWindowRatio } from './settlePrice.ts';
import { isExactPtbSource } from './ptbSources.ts';
import { spotVolPerSecond, twapPhysics } from './twapPhysics.ts';
import { computeGarmanKlassVol } from '../../../src/indicators/quantMath.ts';
import {
  buildMlFeatureInputs,
  computeChainlinkNativeFeatures,
  MARKET_MOMENTUM_WINDOW_MS,
} from '../../../src/engines/ml/featureInputs.ts';
import { aggregate5m, CANDLES_5M } from '../../../src/engines/ml/trainingRow.ts';
import { getRecentPriceWindow, type BinancePriceWindow } from '../streams/binanceWs.ts';

export interface LeadLagImpulse {
  active: boolean;
  direction: 'UP' | 'DOWN' | null;
  btcDelta3sUsd: number;
  btcDelta3sPct: number;
  marketMomentum: number;
  clobQuietMs: number | null;
}

/**
 * Detect a fresh 3-second Binance BTC impulse that Polymarket CLOB tokens
 * have not yet finished repricing (adapted from gregyoung14/openmarket).
 */
export function computeLeadLagImpulse({
  binance3s,
  marketMomentum,
  clobQuietMs = null,
  minBtcMovePct = 0.035,
  maxMarketResponse = 0.015,
}: {
  binance3s: BinancePriceWindow | null | undefined;
  marketMomentum: number;
  clobQuietMs?: number | null;
  minBtcMovePct?: number;
  maxMarketResponse?: number;
}): LeadLagImpulse {
  if (!binance3s || binance3s.tickCount < 2 || !Number.isFinite(binance3s.deltaPct)) {
    return {
      active: false,
      direction: null,
      btcDelta3sUsd: 0,
      btcDelta3sPct: 0,
      marketMomentum: Number.isFinite(marketMomentum) ? marketMomentum : 0,
      clobQuietMs,
    };
  }
  const deltaPct = binance3s.deltaPct;
  const deltaUsd = binance3s.deltaUsd;
  const mom = Number.isFinite(marketMomentum) ? marketMomentum : 0;
  let direction: 'UP' | 'DOWN' | null = null;
  let active = false;
  if (deltaPct >= minBtcMovePct) {
    direction = 'UP';
    active = mom <= maxMarketResponse;
  } else if (deltaPct <= -minBtcMovePct) {
    direction = 'DOWN';
    active = mom >= -maxMarketResponse;
  }
  return {
    active,
    direction,
    btcDelta3sUsd: deltaUsd,
    btcDelta3sPct: deltaPct,
    marketMomentum: mom,
    clobQuietMs,
  };
}

// ── Module state: market price ring buffer (for momentum calculation) ──
const marketUpHistory = { buf: new Float64Array(24), idx: 0, count: 0, lastPushMs: 0 };
const MARKET_UP_RING_STEP_MS = 50;

let _indCacheKey = '';
let _indCacheVal: AllIndicatorsResult | null = null;
let _agg5mCacheKey = '';
let _agg5mCacheVal: ReturnType<typeof aggregate5m> | null = null;

function candleCacheKey(candles1m: any[], lastPrice?: number): string {
  const n = candles1m?.length ?? 0;
  const first = n > 0 ? candles1m[0] : null;
  const last = n > 0 ? candles1m[n - 1] : null;
  const base = `${n}:${first?.openTime ?? 0}:${last?.openTime ?? 0}:${last?.close ?? 0}:${last?.high ?? 0}:${last?.low ?? 0}:${last?.volume ?? 0}`;
  return lastPrice !== undefined ? `${base}:${lastPrice}` : base;
}

function getCached5m(klines1m: any[]) {
  const key = candleCacheKey(klines1m);
  if (_agg5mCacheVal && _agg5mCacheKey === key) return _agg5mCacheVal;
  const val = aggregate5m(klines1m).slice(-CANDLES_5M);
  _agg5mCacheKey = key;
  _agg5mCacheVal = val;
  return val;
}

function sameLastCandle(a: any[], b: any[]): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  if (a.length === 0) return true;
  const la = a[a.length - 1];
  const lb = b[b.length - 1];
  return la?.openTime === lb?.openTime && la?.close === lb?.close && la?.high === lb?.high && la?.low === lb?.low;
}

// ── Timestamped UP-price history (feature pipeline v2) ──
// market_price_momentum has to mean "change over the last 60s" here exactly as
// it does in training. The ring buffer above counts polls, which at the 50ms
// poll interval is 0.6s. One market at a time: a new slug starts a new history.
const marketUpTimed: { slug: string | null; points: Array<{ t: number; p: number }> } = { slug: null, points: [] };
const MARKET_HISTORY_KEEP_MS = MARKET_MOMENTUM_WINDOW_MS + 30_000;
const MARKET_HISTORY_MIN_STEP_MS = 1_000;

// ── Timestamped BTC price & directional peak-gap tracker (GitHub openmarket v14 + trade-engine) ──
const btcMicroTimed: {
  slug: string | null;
  points: Array<{ t: number; p: number }>;
  peakUpGap: number;
  peakDownGap: number;
} = { slug: null, points: [], peakUpGap: 0, peakDownGap: 0 };
const BTC_PATH_WINDOW_MS = 60_000;
const MIN_PATH_POINTS = 10;
const MIN_MEANINGFUL_PEAK_GAP_USD = 15;

export function recordBtcMicrostructure(
  slug: string | null | undefined,
  t: number,
  btcPrice: number | null | undefined,
  ptbValue: number | null | undefined,
): { pathEfficiency: number | null; peakUpGapRatio: number | null; peakDownGapRatio: number | null } {
  if ((slug ?? null) !== btcMicroTimed.slug) {
    btcMicroTimed.slug = slug ?? null;
    btcMicroTimed.points = [];
    btcMicroTimed.peakUpGap = 0;
    btcMicroTimed.peakDownGap = 0;
  }

  if (btcPrice != null && Number.isFinite(btcPrice) && btcPrice > 0 && Number.isFinite(t)) {
    const pts = btcMicroTimed.points;
    const last = pts[pts.length - 1];
    if (last && t - last.t < MARKET_HISTORY_MIN_STEP_MS) {
      pts[pts.length - 1] = { t: last.t, p: btcPrice };
    } else {
      pts.push({ t, p: btcPrice });
    }
    const cutoff = t - BTC_PATH_WINDOW_MS;
    while (pts.length > 1 && pts[0].t < cutoff) pts.shift();

    if (ptbValue != null && Number.isFinite(ptbValue) && ptbValue > 0) {
      const gap = btcPrice - ptbValue;
      if (gap > btcMicroTimed.peakUpGap) btcMicroTimed.peakUpGap = gap;
      if (-gap > btcMicroTimed.peakDownGap) btcMicroTimed.peakDownGap = -gap;
    }
  }

  let pathEfficiency: number | null = null;
  const pts = btcMicroTimed.points;
  if (pts.length >= MIN_PATH_POINTS) {
    const direct = Math.abs(pts[pts.length - 1].p - pts[0].p);
    let totalPath = 0;
    for (let i = 1; i < pts.length; i++) {
      totalPath += Math.abs(pts[i].p - pts[i - 1].p);
    }
    pathEfficiency = totalPath > 1e-6 ? direct / totalPath : 0;
  }

  let peakUpGapRatio: number | null = null;
  let peakDownGapRatio: number | null = null;
  if (btcPrice != null && Number.isFinite(btcPrice) && ptbValue != null && Number.isFinite(ptbValue) && ptbValue > 0) {
    const gap = btcPrice - ptbValue;
    if (gap > 0 && btcMicroTimed.peakUpGap >= MIN_MEANINGFUL_PEAK_GAP_USD) {
      peakUpGapRatio = Math.min(1, gap / btcMicroTimed.peakUpGap);
    }
    if (gap < 0 && btcMicroTimed.peakDownGap >= MIN_MEANINGFUL_PEAK_GAP_USD) {
      peakDownGapRatio = Math.min(1, (-gap) / btcMicroTimed.peakDownGap);
    }
  }

  return { pathEfficiency, peakUpGapRatio, peakDownGapRatio };
}

export function resetMarketUpHistory() {
  marketUpHistory.buf.fill(0);
  marketUpHistory.idx = 0;
  marketUpHistory.count = 0; marketUpHistory.lastPushMs = 0; _indCacheKey = ''; _indCacheVal = null; _agg5mCacheKey = ''; _agg5mCacheVal = null;
  marketUpTimed.slug = null;
  marketUpTimed.points = [];
  btcMicroTimed.slug = null;
  btcMicroTimed.points = [];
  btcMicroTimed.peakUpGap = 0;
  btcMicroTimed.peakDownGap = 0;
}

/** Record the UP price seen at `t` for `slug` (at most one point per second). */
export function recordMarketUp(slug: string | null | undefined, t: number, p: number | null | undefined): void {
  if (p == null || !Number.isFinite(p) || !Number.isFinite(t)) return;
  if ((slug ?? null) !== marketUpTimed.slug) {
    marketUpTimed.slug = slug ?? null;
    marketUpTimed.points = [];
  btcMicroTimed.slug = null;
  btcMicroTimed.points = [];
  btcMicroTimed.peakUpGap = 0;
  btcMicroTimed.peakDownGap = 0;
  }
  const pts = marketUpTimed.points;
  const last = pts[pts.length - 1];
  if (last && t - last.t < MARKET_HISTORY_MIN_STEP_MS) {
    pts[pts.length - 1] = { t: last.t, p };  // keep the second's first timestamp, latest price
  } else {
    pts.push({ t, p });
  }
  const cutoff = t - MARKET_HISTORY_KEEP_MS;
  while (pts.length > 1 && pts[1].t <= cutoff) pts.shift();
}

/** Last recorded UP price at or before `t` in the current market, or null. */
export function marketUpAtOrBefore(t: number): number | null {
  let found: number | null = null;
  for (const pt of marketUpTimed.points) {
    if (pt.t > t) break;
    found = pt.p;
  }
  return found;
}

/**
 * Start of the market window, epoch ms: from the slug's timestamp suffix
 * (btc-updown-15m-<unix>), else derived from the time left.
 */
export function windowStartMs(marketSlug: string | null | undefined, now: number, timeLeftMin: number | null): number | null {
  const m = /-(\d{9,11})$/.exec(marketSlug ?? '');
  if (m) return Number(m[1]) * 1000;
  if (timeLeftMin != null && Number.isFinite(timeLeftMin)) {
    return Math.round((now + timeLeftMin * 60_000 - 15 * 60_000) / 60_000) * 60_000;
  }
  return null;
}

/** Open of the 1m candle that starts at `startMs`, or null if it is not in the fetch. */
function candleOpenAt(klines: Array<{ openTime?: number; open: number }> | null | undefined, startMs: number | null): number | null {
  if (startMs == null || !Array.isArray(klines)) return null;
  for (let i = klines.length - 1; i >= 0; i--) {
    if (klines[i].openTime === startMs) return klines[i].open;
    if ((klines[i].openTime ?? Infinity) < startMs) break;
  }
  return null;
}

/**
 * Full signal computation pipeline.
 *
 * Takes raw fetched data and returns all computed values needed by
 * the decision engine, trade pipeline, cut-loss, and broadcast.
 *
 * @param {Object} params
 * @param {Array} params.klines1m - 1-minute klines
 * @param {Array} params.klines5m - 5-minute klines
 * @param {number} params.lastPrice - Current BTC price
 * @param {Object} params.poly - Polymarket snapshot
 * @param {Object} params.priceToBeat - { slug, value, updatedAt, source }
 * @param {string} params.marketSlug - Current market slug
 * @param {number} params.now - Current timestamp
 * @param {boolean} params.clobUsable - Whether the CLOB WS feed may be priced off (see clobFreshness.ts)
 * @param {Function} params.getClobUpPrice - Get CLOB WS UP price
 * @param {Function} params.getClobDownPrice - Get CLOB WS DOWN price
 * @param {Function} params.getClobOrderbook - Get CLOB WS orderbook
 * @param {Object} params.feedbackStats - Accuracy stats from feedback engine
 * @param {number|null} params.timeLeftMin - Minutes until market settlement
 * @param {number} params.candleWindowMinutes - Candle window config
 * @param {Function} params.getMLPrediction - ML prediction function
 * @param {number|null} params.fundingRate - Funding rate (null if blocked)
 * @param {Object|null} [params.smartFlowSignal] - Smart-money flow signal {direction, strength, ...} or null
 * @param {number|null} params.oraclePrice - Live Chainlink price (PolyLive WS → same source as resolution)
 * @param {number} [params.featurePipeline=1] - Feature pipeline of the loaded model; >= 2 builds the ML
 *   features through featureInputs.ts, the same builder the training rows came from.
 * @returns {Object} All computed signal data
 */
export function computeSignals({
  klines1m, klines5m, lastPrice, poly, priceToBeat, marketSlug, now,
  clobUsable, getClobUpPrice, getClobDownPrice, getClobOrderbook, getClobRecentTrades,
  feedbackStats, timeLeftMin, candleWindowMinutes,
  getMLPrediction, fundingRate, smartFlowSignal, oraclePrice,
  featurePipeline = 1,
  // Chainlink-based estimate of the price the window settles on (engines/settlePrice.ts);
  // used wherever BTC is compared with the price to beat. Falls back to lastPrice.
  settlePrice = null,
  clobQuietMs = null,
  binanceRecent3s = null,
  spotTicks = [],
  marketEndMs = null,
}: any) {
  // ── Compute all indicators ──
  const last5m = Array.isArray(klines5m) && klines5m.length > 0 ? klines5m[klines5m.length - 1] : null;
  const indKey = `${candleCacheKey(klines1m, lastPrice)}|${klines5m?.length ?? 0}:${last5m?.openTime ?? 0}:${last5m?.close ?? 0}`;
  let ind: AllIndicatorsResult;
  if (_indCacheVal && _indCacheKey === indKey) {
    ind = _indCacheVal;
  } else {
    ind = computeAllIndicators({ candles: klines1m, klines5m, lastPrice });
    _indCacheKey = indKey;
    _indCacheVal = ind;
  }
  const {
    closes, vwapSeries, vwapNow, vwapSlope, vwapDist,
    rsiNow, rsiSlope, macd, consec, vwapCrossCount,
    bb, atr, volDelta, emaCross, stochRsi,
    volumeRecent, volumeAvg, failedVwapReclaim,
    regimeInfo, lastClose, delta1m, delta3m,
    volProfile, realizedVol, multiTfConfirm,
    momentum5CandleSlope, volatilityChangeRatio, priceConsistency,
  } = ind;

  // ── Price to beat ──
  // Ranking lives in engines/ptbSources.ts; loop.ts sets every real source
  // (the 60 s TWAP tick first). Here only a placeholder for a brand-new market.
  let updatedPriceToBeat = priceToBeat;

  if (marketSlug && priceToBeat.slug !== marketSlug) {
    // New market detected — use live Chainlink WS as interim
    // (loop.js will overwrite with scheduled_ws or chainlink_round shortly after)
    updatedPriceToBeat = {
      slug: marketSlug,
      value: oraclePrice ?? null,
      source: oraclePrice ? 'oracle' : 'pending',
      updatedAt: oraclePrice ? now : 0,
    };
  }
  // scheduled_ws / chainlink_round: locked in — never overwritten by subsequent polls

  // ── Market prices: WS (instant) → REST (fallback) ──
  // The freshness judgement is made in clobFreshness.ts and handed in decided.
  // Note what the fallback costs: poly.prices is a 30s Gamma cache, so every
  // false here trades a live book for strictly older data.
  const useClobWs = clobUsable === true;
  const marketUp = useClobWs ? (getClobUpPrice() ?? poly.prices.up) : poly.prices.up;
  const marketDown = useClobWs ? (getClobDownPrice() ?? poly.prices.down) : poly.prices.down;

  // ── Orderbook: WS (instant) → REST (fallback) ──
  const wsBook = useClobWs ? getClobOrderbook() : null;
  const orderbookUp = (wsBook?.up?.bestBid != null || wsBook?.up?.bestAsk != null) ? wsBook.up : (poly?.orderbook?.up ?? null);
  const orderbookDown = (wsBook?.down?.bestBid != null || wsBook?.down?.bestAsk != null) ? wsBook.down : (poly?.orderbook?.down ?? null);

  const orderbookSignal = analyzeOrderbook({ orderbookUp, orderbookDown, marketUp, marketDown });

  // ── Arbitrage detection (BEFORE directional logic) ──
  // H11: Allow REST-based arbs but with higher min profit (1% vs 0.5%) to compensate for stale mid-prices.
  // REST mid-prices systematically understate ask prices, so require larger margin of safety.
  let arb: ReturnType<typeof detectArbitrage> & { reason?: string } = detectArbitrage({ orderbookUp, orderbookDown, marketUp, marketDown });
  if (!useClobWs && arb.found && arb.netProfit < 0.01) {
    arb = { ...arb, found: false, reason: 'rest_min_profit_insufficient' };
  }

  // ── Orderbook flow tracking ──
  recordOrderbookSnapshot(orderbookSignal, orderbookUp, orderbookDown);
  const obFlow = getOrderbookFlow();
  // P0 order-flow features: record-only, fed by the existing CLOB feed.
  recordOrderFlowBook(orderbookUp, orderbookDown, marketSlug, now);
  try { recordOrderFlowTrades(getClobRecentTrades?.() ?? [], marketSlug, now); } catch { /* record-only */ }

  recordMarketUp(marketSlug, now, marketUp);
  const { pathEfficiency, peakUpGapRatio, peakDownGapRatio } = recordBtcMicrostructure(
    marketSlug, now, settlePrice ?? lastPrice, updatedPriceToBeat.value,
  );

  // ── Market price momentum (ring buffer) ──
  // M18: Ring buffer uses fixed candle count (12 polls), not time-based.
  // At 3s polls = 36s window; at 5s polls = 60s window. Consider timestamped entries for consistency.
  let marketPriceMomentum = 0;
  if (marketUp != null) { if (now - marketUpHistory.lastPushMs >= MARKET_UP_RING_STEP_MS) { marketUpHistory.lastPushMs = now;
    marketUpHistory.buf[marketUpHistory.idx] = marketUp;
    marketUpHistory.idx = (marketUpHistory.idx + 1) % marketUpHistory.buf.length;
    if (marketUpHistory.count < marketUpHistory.buf.length) marketUpHistory.count++; }

    if (marketUpHistory.count >= 12) {
      const pastIdx = (marketUpHistory.idx - 12 + marketUpHistory.buf.length) % marketUpHistory.buf.length;
      marketPriceMomentum = marketUp - marketUpHistory.buf[pastIdx];
    }
  }

  const recent3s = binanceRecent3s ?? getRecentPriceWindow(3_000, now);
  const leadLagImpulse = computeLeadLagImpulse({
    binance3s: recent3s,
    marketMomentum: marketPriceMomentum,
    clobQuietMs,
  });

  // ── Score direction (merge trained + live signal modifiers) ──
  // M19: Trained × live multiplication may double-correct if both respond to same signal.
  // E.g. if RSI accuracy drops, trained mod → 0.8 AND live mod → 0.8, net = 0.64 (over-dampened).
  // Current approach is acceptable with the [0.3, 3.0] clamp but consider averaging instead.
  const liveModifiers = getSignalModifiers();
  const trainedMods = getTrainedSignalModifiers();
  let mergedModifiers;
  if (trainedMods) {
    mergedModifiers = {};
    for (const key of Object.keys(liveModifiers)) {
      const t = trainedMods[key] ?? 1.0;
      const l = liveModifiers[key] ?? 1.0;
      mergedModifiers[key] = Math.max(0.3, Math.min(3.0, t * l));
    }
  } else {
    mergedModifiers = liveModifiers;
  }

  const scored = scoreDirection({
    price: lastPrice, priceToBeat: updatedPriceToBeat.value,
    ptbComparePrice: settlePrice ?? lastPrice,
    vwap: vwapNow, vwapSlope, rsi: rsiNow, rsiSlope,
    macd, heikenColor: consec.color, heikenCount: consec.count,
    failedVwapReclaim, delta1m, delta3m, regime: regimeInfo,
    orderbookSignal, volProfile, multiTfConfirm, feedbackStats,
    bb, atr,
    minutesLeft: timeLeftMin,
    signalModifiers: mergedModifiers,
  });

  const timeAware = applyTimeAwareness(scored.rawUp, timeLeftMin, candleWindowMinutes);

  // ── Rule-based edge (spread-aware) ──
  const ruleEdge = computeEdge({
    modelUp: timeAware.adjustedUp, modelDown: timeAware.adjustedDown,
    marketYes: marketUp, marketNo: marketDown,
    orderbookUp, orderbookDown,
  });

  // ── Smart money features (from MetEngine → ML feature vector) ──
  const sf = smartFlowSignal ?? {};
  const sfHasData = sf.sampleCount >= 3 && sf.direction !== 'NEUTRAL' && sf.direction !== 'INSUFFICIENT';
  const smBullRatio = sfHasData
    ? (sf.direction === 'UP' ? 0.5 + sf.strength * 0.5 : 0.5 - sf.strength * 0.5)
    : 0.5;
  const smFlowIntensity = sfHasData ? Math.min(sf.confidence, 1) : 0;
  const smEarlySignal = sfHasData && sf.earlyFlow !== 0
    ? (sf.earlyFlow > 0 ? 0.5 + Math.min(Math.abs(sf.earlyFlow), 0.5) : 0.5 - Math.min(Math.abs(sf.earlyFlow), 0.5))
    : 0.5;
  const smFlowAccel = sfHasData
    ? Math.max(-1, Math.min(1, (sf.lateFlow || sf.midFlow || 0) - (sf.earlyFlow || 0)))
    : 0;
  const smActivity = sfHasData ? 1 : 0;

  // ── ML prediction ──
  const session = getSessionName();
  const binanceWindowOpen = candleOpenAt(klines1m, windowStartMs(marketSlug, now, timeLeftMin));
  const exactPtbVal = isExactPtbSource(updatedPriceToBeat?.source) ? updatedPriceToBeat?.value : null;
  const crossFeed = computeCrossFeedMetrics({
    lastPrice,
    binanceWindowOpen,
    settlePrice: settlePrice ?? lastPrice,
    exactPtb: exactPtbVal,
    clSpot: oraclePrice ?? null,
  });

  // Pipeline v4 Chainlink-native telemetry (always computed for diagnostics/UI;
  // fed into ML feature vector only when loaded model declares featurePipeline >= 4).
  const binanceDelta3s = recent3s && recent3s.tickCount >= 2 && Number.isFinite(recent3s.deltaPct)
    ? recent3s.deltaPct / 100 : 0;
  const oracleDelta3s = computeOracleDeltaWindowRatio(spotTicks, now, 3_000).deltaRatio;
  const sigma1s = spotVolPerSecond(spotTicks);
  const rangeVol15m = computeGarmanKlassVol(klines1m);
  const effectiveEndMs = marketEndMs ?? (timeLeftMin != null && Number.isFinite(timeLeftMin) ? now + timeLeftMin * 60_000 : null);
  const twapPhys = twapPhysics({
    settle: settlePrice,
    settle30sAgo: null,
    ptb: exactPtbVal,
    spotTicks,
    nowMs: now,
    endMs: effectiveEndMs,
    rangeVol15m,
  });

  const twapZ = twapPhys?.z ?? null;

  const v4Metrics = computeChainlinkNativeFeatures({
    binancePrice: lastPrice,
    binanceWindowOpen,
    oraclePrice: oraclePrice ?? null,
    settlePrice: settlePrice ?? lastPrice,
    exactPtb: exactPtbVal,
    twapPhysicsZ: twapZ,
    binanceDelta3s,
    oracleDelta3s,
  });
  const v4Signals = {
    ...v4Metrics,
    binanceDelta3s,
    oracleDelta3s,
    sigma1s,
    orderbookImbalance: orderbookSignal?.imbalance ?? null,
    spreadPct: orderbookUp?.spread ?? null,
    hasExactPtb: exactPtbVal != null,
  };
  const mlResult = featurePipeline >= 2
    ? predictWithSharedBuilder()
    : getMLPrediction({
    price: lastPrice, priceToBeat: updatedPriceToBeat.value,
    rsi: rsiNow, rsiSlope, macd, vwap: vwapNow, vwapSlope,
    heikenColor: consec.color, heikenCount: consec.count,
    delta1m, delta3m, volumeRecent, volumeAvg,
    regime: regimeInfo.regime, regimeConfidence: regimeInfo.confidence, session,
    minutesLeft: timeLeftMin,
    bestEdge: Math.max(ruleEdge.edgeUp ?? 0, ruleEdge.edgeDown ?? 0),
    vwapCrossCount, multiTfAgreement: multiTfConfirm?.agreement ?? false,
    failedVwapReclaim,
    bbWidth: bb?.width ?? null, bbPercentB: bb?.percentB ?? null,
    bbSqueeze: bb?.squeeze ?? false, bbSqueezeIntensity: bb?.squeezeIntensity ?? 0,
    atrPct: atr?.atrPct ?? null, atrRatio: atr?.atrRatio ?? null,
    volDeltaBuyRatio: volDelta?.buyRatio ?? null,
    volDeltaAccel: volDelta?.deltaAccel ?? null,
    volDeltaBuyRatio300s: volDelta?.buyRatio300s ?? null,
    volDeltaBuyRatio60s: volDelta?.buyRatio60s ?? null,
    hurstExponent: regimeInfo?.hurst ?? null,
    realizedVolPct: realizedVol?.realizedVolPct ?? null,
    emaDistPct: emaCross?.distancePct ?? null,
    emaCrossSignal: emaCross?.cross === 'BULL_CROSS' ? 1 : emaCross?.cross === 'BEAR_CROSS' ? -1 : 0,
    stochK: stochRsi?.k ?? null,
    stochKD: stochRsi ? (stochRsi.k - stochRsi.d) : null,
    fundingRate,
    marketYesPrice: marketUp,
    marketPriceMomentum,
    orderbookImbalance: orderbookSignal?.imbalance ?? null,
    spreadPct: orderbookUp?.spread ?? null,
    momentum5CandleSlope, volatilityChangeRatio, priceConsistency,
    smBullRatio, smFlowIntensity, smEarlySignal, smFlowAccel, smActivity,
  }, timeAware.adjustedUp, regimeInfo.regime);

  /**
   * Feature pipeline v2: the model was trained on rows from featureInputs.ts,
   * so it is fed from the same builder: Binance window-open as the price to
   * beat (not the Chainlink PTB), the token price 60s ago from the timestamped
   * history, and a rule probability with neutral live-only inputs. The live
   * rule probability (with modifiers) is still what the ML output is blended
   * with; only the feature vector changes.
   *
   * 5m candles are aggregated from this poll's 1m candles, exactly as training
   * does, not taken from the separately cached 5m fetch (up to 10s staler).
   */
  function predictWithSharedBuilder() { const candles5m = getCached5m(klines1m);
    const inputs = buildMlFeatureInputs({
      candles1m: klines1m,
      candles5m,
      lastPrice,
      windowOpenPrice: binanceWindowOpen,
      minutesLeft: timeLeftMin,
      nowMs: now,
      marketUp,
      marketUpLag: marketUpAtOrBefore(now - MARKET_MOMENTUM_WINDOW_MS),
      fundingRate,
      featurePipeline,
      orderbookImbalance: orderbookSignal?.imbalance ?? null,
      spreadPct: orderbookUp?.spread ?? null,
      oraclePrice: oraclePrice ?? null,
      settlePrice: settlePrice ?? lastPrice,
      exactPtb: exactPtbVal,
      twapPhysicsZ: twapZ,
      binanceDelta3s,
      oracleDelta3s,
      precomputedInd: sameLastCandle(candles5m, klines5m) ? ind : undefined,
    });
    return getMLPrediction(inputs.marketState, timeAware.adjustedUp, regimeInfo.regime,
      { featureRuleProbUp: inputs.ruleProbUp, ...(clobUsable && orderbookUp && marketUp != null && marketUp > 0.01 && marketUp < 0.99 ? { hybridInputs: buildHybridOverlayInputs(v4Signals, orderbookSignal, orderbookUp, timeLeftMin, candleWindowMinutes, marketUp, inputs.ruleProbUp) } : {}) });
  }

  // ── Monte Carlo simulation (independent probability from GBM price paths) ──
  const mcResult = simulateBTCPaths({
    currentBTC: settlePrice ?? lastPrice,
    targetPrice: updatedPriceToBeat.value,
    timeLeftSec: (timeLeftMin ?? 0) * 60,
    atrPct: atr?.atrPct ?? null,
    tokenPrice: marketUp,
  });

  // ── Ensemble edge (spread-aware) ──
  const useMlOnly = process.env.ENSEMBLE_ML_ONLY === 'true';
  const ensembleUp = mlResult.available
    ? (useMlOnly && Number.isFinite(mlResult.mlProbUp) ? mlResult.mlProbUp : mlResult.ensembleProbUp)
    : timeAware.adjustedUp;
  const ensembleDown = 1 - ensembleUp;

  const edge = computeEdge({
    modelUp: ensembleUp, modelDown: ensembleDown,
    marketYes: marketUp, marketNo: marketDown,
    orderbookUp, orderbookDown,
  });

  const ruleSide = timeAware.adjustedUp >= 0.5 ? 'UP' : 'DOWN';
  const mlAgreesWithRules = mlResult.available && mlResult.mlSide === ruleSide;

  return {
    // Indicators (full objects)
    ind, vwapNow, vwapDist, vwapSlope, rsiNow, rsiSlope,
    macd, consec, vwapCrossCount,
    bb, atr, volDelta, emaCross, stochRsi,
    volumeRecent, volumeAvg, failedVwapReclaim,
    regimeInfo, lastClose, delta1m, delta3m,
    volProfile, realizedVol, multiTfConfirm,
    momentum5CandleSlope, volatilityChangeRatio, priceConsistency,

    // Market prices
    useClobWs, marketUp, marketDown,
    orderbookUp, orderbookDown, orderbookSignal,
    arb, obFlow, marketPriceMomentum, leadLagImpulse,
    pathEfficiency, peakUpGapRatio, peakDownGapRatio,

    // Price to beat (potentially updated)
    updatedPriceToBeat,
    crossFeed,
    v4Signals,

    // Scoring
    scored, timeAware, ruleEdge,

    // ML
    mlResult, ensembleUp, ensembleDown, mlAgreesWithRules, ruleSide,

    // Edge
    edge,

    // Monte Carlo
    mcResult,

    // Metadata
    session, fundingRate,

    // Signal freshness timestamp — used to detect stale signals before execution
    computedAt: Date.now(),
  };
}


function ratioFromPair(bidVal: number, askVal: number): number {
  const total = bidVal + askVal;
  return total > 0 ? bidVal / total : 0.5;
}

function buildHybridOverlayInputs(
  v4Signals: {
    oraclePtbDistPct: number;
    twapPhysicsZ: number;
    basisPct: number;
    basisDriftPct: number;
    crossFeedLead: number;
  },
  orderbookSignal: { imbalance?: number | null } | null | undefined,
  orderbookUp: {
    spread?: number | null;
    bidSize?: number | null;
    askSize?: number | null;
    bidLiquidity?: number | null;
    askLiquidity?: number | null;
  },
  timeLeftMin: number | null | undefined,
  candleWindowMinutes: number,
  marketUp: number,
  ruleProbUp: number,
) {
  return {
    oraclePtbDistPct: v4Signals.oraclePtbDistPct,
    twapPhysicsZ: v4Signals.twapPhysicsZ,
    basisPct: v4Signals.basisPct,
    basisDriftPct: v4Signals.basisDriftPct,
    crossFeedLead: v4Signals.crossFeedLead,
    orderbookImbalance: orderbookSignal?.imbalance ?? 0,
    spreadPct: orderbookUp.spread ?? 0.02,
    imb1: ratioFromPair(orderbookUp.bidSize ?? 0, orderbookUp.askSize ?? 0),
    imb5: ratioFromPair(orderbookUp.bidLiquidity ?? 0, orderbookUp.askLiquidity ?? 0),
    minutesLeftNorm: Math.max(0, Math.min(1, (timeLeftMin ?? 7.5) / candleWindowMinutes)),
    marketYesPrice: marketUp,
    crowdModelDivergence: Math.abs(ruleProbUp - marketUp),
  };
}
