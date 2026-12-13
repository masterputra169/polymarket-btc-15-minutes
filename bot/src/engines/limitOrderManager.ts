/**
 * Limit Order Manager — passive entry at optimal prices via GTD limit orders.
 *
 * State machine:
 *   IDLE → EVALUATING → PLACED → MONITORING → FILLED | CANCELLED | FOK_FALLBACK
 *
 * Strategy:
 *   Place GTD limit BUY at 55-62¢ during first 0:30-3:00 of market.
 *   Monitor fill status every 2s. Cancel on signal flip or 10 min timeout.
 *   If not filled by cutoff, release to FOK fallback (existing step 10b).
 *
 * Price tiers (by ML confidence):
 *   ML ≥ 85% → max 62¢ (high confidence = tolerate worse price)
 *   ML 70-85% → max 58¢
 *   ML 60-70% → max 55¢
 *   Floor: 50¢ (below = random walk territory)
 *
 * Similar pattern to recoveryBuy.js — stateful module with tick-based evaluation.
 */

import { getEffectiveLimitOrderConfig, getEffectiveMaxBetAmountUsd } from '../ml/modelProfiles.ts';
import { createLogger } from '../logger.ts';
import { getSpreadTrend } from './executionTiming.ts';
import {
  makerJoinPrice,
  shouldCancelUnfilled,
  shouldCancelEdgeErosion,
  shouldCancelTwapAdverse,
  shouldCancelToxicFlow,
} from './makerFillGate.ts';

const log = createLogger('LimitOrder');

type LimitFillData = {
  side: any;
  tokenId: any;
  price: any;
  size: any;
  conditionId: any;
  marketSlug: any;
  orderId: any;
  /**
   * Decision-time signal block captured at PLACEMENT (see placeLimitOrder).
   * Carried through the order lifecycle so the journal entry written at FILL
   * time records the numbers the bot actually acted on, not re-sampled ones.
   */
  signalSnapshot?: Record<string, any> | null;
};

type MonitorLimitOrderResult = {
  action: string;
  detail: string;
  fillData?: LimitFillData;
};

type CancelLimitOrderResult = {
  cancelled: boolean;
  filledInstead: boolean;
  fillData?: LimitFillData;
};

// ── Anti-loop protection (module-level, persists across state resets) ──
// Prevents place→cancel→place cycle that caused $16 loss on 2026-03-02.
// Scoped by market slug — fresh market = fresh attempts.
// v2: Raised to 2 — allows ONE re-placement after confirmed cancel (not phantom fill).
//     Phantom fills count as attempt, confirmed cancels allow 1 retry.
const MAX_ATTEMPTS_PER_MARKET = 2;     // Max 2 limit order attempts per market (cancel + retry allowed)
const CANCEL_COOLDOWN_MS = 30_000;     // 30s cooldown after cancel before re-placement (was 1min)
let attemptCount = 0;
let lastCancelAt = 0;
let marketForAttempts = null;

function recordAttempt(slug: string | null): void {
  if (marketForAttempts !== slug) {
    marketForAttempts = slug;
    attemptCount = 1;
  } else {
    attemptCount++;
  }
  lastCancelAt = Date.now();
}

// ── Last event (persists across state resets for frontend transition display) ──
const LAST_EVENT_TTL_MS = 20_000; // Show fill/cancel event for 20s on frontend
let lastEvent = { type: null, data: null, at: 0 };

// ── Fill verification (prevents phantom fills from CLOB API indexing lag) ──
// Race condition: getOpenOrders() may return null right after placement (not yet indexed).
// Fix: require grace period + consecutive null checks before declaring "filled".
const FILL_GRACE_MS = 8_000;          // Don't check fills for 8s after placement
const FILL_CONFIRM_NULL_COUNT = 3;    // Require 3 consecutive null returns to confirm fill

// ── State ──
let state = {
  phase: 'IDLE',           // IDLE | PLACED | MONITORING | FILLED | FOK_FALLBACK
  orderId: null,           // CLOB order ID
  tokenId: null,           // Token being bought
  side: null,              // 'UP' | 'DOWN'
  targetPrice: null,       // Our limit price
  size: null,              // Shares
  marketSlug: null,        // Market this order belongs to
  conditionId: null,       // Oracle condition ID
  placedAt: null,          // Timestamp
  expirationTs: null,      // Unix seconds for GTD
  mlConfAtPlacement: null, // ML confidence when placed
  signalSnapshot: null,    // Decision-time signal block for the trade journal
  cancelReason: null,      // Why cancelled (if applicable)
  lastCheckAt: 0,          // Last CLOB status check timestamp
  evalCount: 0,            // Polls spent evaluating before placement
  nullCheckCount: 0,       // Consecutive null returns from getOrderById (fill verification)
  _lastRejectLogAt: 0,     // Throttle repeated reject logs
};

/**
 * Compute target limit price by joining bestBid cleanly (no deep -12% discount trap).
 *
 * 54d 1 Hz tape evidence (135 signals): placing bids 12% below bestBid caused -14% to -29%
 * adverse selection (only filling on crashing markets), whereas joining bestBid within
 * [minEntryPrice, maxEntryPrice] filled 60–68% in 1.2–2.0s median with positive ROI.
 *
 * @param {number} _mlConf - ML confidence (0-1)
 * @param {number|null} bestBid - Best bid from CLOB orderbook for our side
 * @param {number|null} [bestAsk] - Best ask from CLOB orderbook (prevents crossing spread)
 * @returns {number} Target limit price (rounded to 0.001 tick)
 */
export function computeTargetPrice(_mlConf, bestBid, bestAsk = null) {
  const cfg = getEffectiveLimitOrderConfig();
  const minPx = cfg.minEntryPrice ?? 0.50;

  let target;
  if (bestBid != null && Number.isFinite(bestBid) && bestBid > 0) {
    target = makerJoinPrice(bestBid, bestAsk, minPx, 0.01) ?? bestBid;
  } else {
    // No orderbook data — use conservative fixed price
    target = cfg.priceTierLow;
  }

  // Cap at config maximum (never overpay)
  target = Math.min(target, cfg.maxEntryPrice);

  // Floor: don't go below minEntryPrice (below 50¢ = random walk territory)
  target = Math.max(target, minPx);

  // Round to Polymarket tick size (0.001)
  return Math.round(target * 1000) / 1000;
}

/**
 * Check if ML/BTC signal has flipped against our order.
 *
 * CONSERVATIVE: Limit orders already have GTD expiration as safety net.
 * Only cancel on very strong contrary evidence to avoid premature cancels
 * that miss profitable fills when price temporarily dips to our target.
 *
 * Previous triggers (prob drop <40%, BTC crosses PTB) were too noisy —
 * caused cancel at 50¢ then re-entry at 55¢ (worse price).
 *
 * @param {Object} params
 * @returns {{ flipped: boolean, reason: string }}
 */
function detectSignalFlip({ side, mlSide, mlConfidence, ensembleProb, btcPrice, priceToBeat }) {
  // Only cancel on very strong ML flip (≥85% confidence in opposite direction).
  // Lower thresholds caused premature cancels on noisy ML fluctuations.
  if (mlSide && mlSide !== side && mlConfidence != null && mlConfidence >= 0.85) {
    return { flipped: true, reason: `ml_flip_${mlSide}_${(mlConfidence * 100).toFixed(0)}%` };
  }

  return { flipped: false, reason: '' };
}

/**
 * Evaluate whether to place a limit order.
 * Called during minutes 0:30 - 3:00 of market.
 *
 * @param {Object} params
 * @param {number|null} params.mlConfidence - ML confidence (0-1)
 * @param {string|null} params.mlSide - ML predicted side ('UP' | 'DOWN')
 * @param {number|null} params.btcPrice - Current BTC price
 * @param {number|null} params.priceToBeat - PTB threshold
 * @param {number|null} params.bestBidUp - Best bid for UP token
 * @param {number|null} params.bestBidDown - Best bid for DOWN token
 * @param {boolean} params.hasPosition - Whether already has a position
 * @param {boolean} params.isHalted - Circuit breaker active
 * @param {string} params.marketSlug - Current market slug
 * @param {number} params.elapsedMin - Minutes since market opened
 * @param {number|null} [params.btcDelta1m] - BTC 1-minute price delta ($)
 * @param {number|null} [params.spread] - Orderbook spread (decimal, e.g. 0.02 = 2%)
 * @returns {{ shouldPlace: boolean, side: string|null, targetPrice: number|null, reason: string }}
 */
export function evaluateLimitEntry({
  mlConfidence, mlSide, btcPrice, priceToBeat,
  bestBidUp, bestBidDown, bestAskUp = null, bestAskDown = null,
  hasPosition, isHalted,
  marketSlug, elapsedMin,
  btcDelta1m, spread,
}) {
  const cfg = getEffectiveLimitOrderConfig();
  const no = (reason) => {
    // Log first rejection per market for debugging (every 30s to avoid spam)
    if (!state._lastRejectLogAt || Date.now() - state._lastRejectLogAt > 30_000) {
      log.debug(`LIMIT_SKIP: ${reason} | ML=${mlConfidence != null ? (mlConfidence * 100).toFixed(0) + '%' : 'null'} ${mlSide ?? '?'} | elapsed=${elapsedMin?.toFixed(1) ?? '?'}m`);
      state._lastRejectLogAt = Date.now();
    }
    return { shouldPlace: false, side: null, targetPrice: null, reason };
  };

  // Basic guards
  if (!cfg?.enabled) return no('disabled');
  if (hasPosition) return no('has_position');
  if (isHalted) return no('halted');

  // Anti-loop: configurable attempts per market (default 1 = one-shot limit per window, npcnpc09)
  const maxAttempts = cfg.maxAttemptsPerMarket ?? 1;
  if (marketSlug === marketForAttempts && attemptCount >= maxAttempts) {
    return no(`max_attempts_${attemptCount}`);
  }
  // Cooldown after cancel (even across market boundaries — prevent rapid fire)
  if (lastCancelAt > 0 && Date.now() - lastCancelAt < CANCEL_COOLDOWN_MS) {
    return no(`cancel_cooldown_${Math.round((Date.now() - lastCancelAt) / 1000)}s`);
  }

  // Time window: only evaluate during configured window
  if (elapsedMin < cfg.minElapsedMin) return no(`too_early_${elapsedMin.toFixed(1)}m`);
  if (elapsedMin > cfg.maxElapsedMin) return no(`past_window_${elapsedMin.toFixed(1)}m`);

  // ML must be loaded and confident enough
  if (mlConfidence == null || mlConfidence < cfg.minMlConfidence) {
    return no(`ml_conf_${mlConfidence != null ? (mlConfidence * 100).toFixed(0) + '%' : 'null'}`);
  }
  if (!mlSide) return no('no_ml_side');

  // Side from ML + BTC-PTB consensus
  // ML gives direction, BTC vs PTB confirms market agrees
  let side = mlSide;

  // v19 verdict (2026-05-15): LIMIT DOWN historically 38% WR (bottom-catch trap).
  // disableDownSide is the hard kill-switch (LIMIT_DISABLE_DOWN). Default OFF —
  // the smart directional guard below protects DOWN instead of blanket-disable.
  if (cfg.disableDownSide && side === 'DOWN') {
    return no('limit_down_disabled');
  }

  // BTC-PTB consensus gate (ASYMMETRIC — audit 2026-05-15):
  //   UP:   loose buffer (0.3%) — BTC oscillates, don't over-block UP (71% WR side)
  //   DOWN: TIGHT — only allow when BTC at/near/below PTB (downtrend confirmed).
  //         Root-cause fix for bottom-catch trap: prev 0.3% buffer let DOWN fill
  //         at BTC +0.08% above PTB ($69@$80k) → fails when BTC bounces. Now DOWN
  //         requires distPct <= downMaxAbovePtbPct (default 0.05%, env-tunable).
  const PTB_BUFFER_PCT = 0.003;
  const DOWN_MAX_ABOVE = cfg.downMaxAbovePtbPct ?? 0.0005;
  if (btcPrice != null && priceToBeat != null && Number.isFinite(btcPrice) && Number.isFinite(priceToBeat)) {
    const distPct = (btcPrice - priceToBeat) / priceToBeat;
    if (side === 'UP' && distPct < -PTB_BUFFER_PCT) {
      return no(`btc_below_ptb_${(distPct * 100).toFixed(2)}%`);
    }
    if (side === 'DOWN' && distPct > DOWN_MAX_ABOVE) {
      // DOWN bet needs BTC at/below PTB — block bottom-catch (BTC well above PTB)
      return no(`down_no_confirm_btc_+${(distPct * 100).toFixed(3)}%>${(DOWN_MAX_ABOVE * 100).toFixed(2)}%`);
    }
  }

  // ── Momentum gate — don't place limit orders during active selling pressure ──
  // Problem: limit orders placed during selloff get filled right as price keeps dropping.
  // Solution: wait for selling pressure to stabilize before placing.
  // Gate 1: BTC momentum opposing signal direction (strong move against us)
  if (btcDelta1m != null && Number.isFinite(btcDelta1m)) {
    const ADVERSE_MOMENTUM_USD = 30; // $30 BTC move against us in 1 min = strong adverse momentum
    if (side === 'UP' && btcDelta1m < -ADVERSE_MOMENTUM_USD) {
      return no(`momentum_adverse_delta_${btcDelta1m.toFixed(0)}`);
    }
    if (side === 'DOWN' && btcDelta1m > ADVERSE_MOMENTUM_USD) {
      return no(`momentum_adverse_delta_+${btcDelta1m.toFixed(0)}`);
    }
  }
  // Gate 2: Spread widening = orderbook stress, price likely still moving
  if (spread != null && Number.isFinite(spread)) {
    const spreadTrend = getSpreadTrend(spread);
    if (spreadTrend === 'wide') {
      return no(`spread_wide_${(spread * 100).toFixed(1)}%`);
    }
  }

  // Compute target price (JOIN bestBid, never crossing bestAsk)
  const bestBid = side === 'UP' ? bestBidUp : bestBidDown;
  const bestAsk = side === 'UP' ? bestAskUp : bestAskDown;
  const targetPrice = computeTargetPrice(mlConfidence, bestBid, bestAsk);

  // Limit-specific edge gate — side probability (0.5 + mlConf/2) minus entry price must clear minRemainingEdge.
  // mlConfidence is |P - 0.5| * 2, not a win probability (matches Kelly & monitor math in this module).
  const sideProb = 0.5 + mlConfidence / 2;
  const minLimitEdge = cfg.minRemainingEdge ?? 0.03;
  const limitEdge = sideProb - targetPrice;
  if (limitEdge + 1e-9 < minLimitEdge) {
    return no(`limit_edge_${(limitEdge * 100).toFixed(1)}%<${(minLimitEdge * 100).toFixed(0)}%`);
  }

  // Increment eval count
  state.evalCount++;

  // Require minimum evaluation polls for confidence
  if (state.evalCount < cfg.minEvalPolls) {
    return no(`eval_${state.evalCount}/${cfg.minEvalPolls}`);
  }

  const discountPct = bestBid ? ((1 - targetPrice / bestBid) * 100).toFixed(0) : '?';
  log.info(
    `LIMIT_EVAL: ${side} target=${(targetPrice * 100).toFixed(1)}c (-${discountPct}%) | ` +
    `ML=${(mlConfidence * 100).toFixed(0)}% ${mlSide} | ` +
    `bestBid=${bestBid != null ? (bestBid * 100).toFixed(1) + 'c' : 'null'} | ` +
    `elapsed=${elapsedMin.toFixed(1)}m`
  );

  return { shouldPlace: true, side, targetPrice, reason: 'eval_passed' };
}

/**
 * Place a GTD limit buy order.
 *
 * @param {Object} params
 * @param {string} params.side - 'UP' | 'DOWN'
 * @param {number} params.targetPrice - Limit price
 * @param {string} params.tokenId - Token to buy
 * @param {string} params.marketSlug - Market slug
 * @param {string|null} params.conditionId - Oracle condition ID
 * @param {number} params.marketEndMs - Market end timestamp (ms)
 * @param {number} params.bankroll - Available bankroll
 * @param {number} params.mlConfidence - ML conf at placement
 * @param {number} [params.sessionQuality] - Session quality multiplier (1.0=US, 0.85=Asia, 0.7=Off)
 * @param {Object|null} [params.signalSnapshot] - Decision-time signal block (ML/edge/spread/
 *        indicators) captured by the caller at the moment the entry decision was made.
 *        Stored verbatim and returned in fillData so the journal entry written on a LATER
 *        poll records the numbers the bot acted on. Never re-sampled at fill time.
 * @param {Object} deps - Dependencies
 * @param {Function} deps.placeLimitBuyOrder - CLOB limit order function
 * @param {Function} deps.setPendingCost - Reserve bankroll
 * @returns {Promise<{ placed: boolean, orderId: string|null, reason: string }>}
 */
export async function placeLimitOrder({
  side, targetPrice, tokenId, marketSlug, conditionId,
  marketEndMs, bankroll, mlConfidence, sessionQuality,
  signalSnapshot = null,
}, deps) {
  const cfg = getEffectiveLimitOrderConfig();

  // ── Kelly Criterion sizing for limit orders ──
  // Same formula as asymmetricBet.js but adapted for limit order entry price.
  // Limit orders at 55-65¢ have much better payoff ratio than FOK at 70-80¢,
  // so Kelly naturally recommends larger bets at cheap prices.
  const CLOB_MIN_SHARES = 5;
  const HALF_KELLY = 0.50;          // Conservative half-Kelly
  // A resting limit order is a maker: CLOB V2 charges makers nothing (fee
  // schedule takerOnly; they share a rebate of the taker fees instead).
  const SPREAD_COST = 0.01;         // Limit orders = maker → lower spread cost
  const grossB = (1 / targetPrice) - 1;                   // Gross payoff ratio
  const netB = grossB * (1 - SPREAD_COST);                // Net after costs
  // mlConfidence is |P(UP) − 0.5| × 2, not a probability: the side's win
  // probability is 0.5 + conf / 2 (conf 0.70 → 85%). Until 2026-09-26 the raw
  // confidence was used as the probability, under-sizing every limit order.
  const p = 0.5 + mlConfidence / 2;
  const q = 1 - p;
  const rawKelly = (netB * p - q) / netB;

  if (!Number.isFinite(rawKelly) || rawKelly <= 0) {
    return { placed: false, orderId: null, reason: `negative_kelly_${(rawKelly * 100).toFixed(1)}%` };
  }

  // Confidence-tiered Kelly cap — portfolio $100+: moderate risk sizing.
  // HALF_KELLY (0.5) applied inside, so effective exposure = kellyCapPct × 0.5 × bankroll.
  const kellyCapPct = mlConfidence >= 0.85 ? 0.05
    : mlConfidence >= 0.70 ? 0.04
    : 0.03;

  // Fix #5: Scale maxBet with bankroll (same as tradePipeline.js audit v5 M4)
  const fixedMaxBet = getEffectiveMaxBetAmountUsd() ?? 2.50;
  const maxBet = Math.max(fixedMaxBet, bankroll * kellyCapPct);
  const kellyBet = bankroll * rawKelly * HALF_KELLY;
  const kellyCap = bankroll * kellyCapPct;
  const betAmount = Math.min(kellyBet, kellyCap, maxBet);

  // Fix #7: Apply session quality scaling (Asia=0.85, Off=0.7)
  const sq = (sessionQuality != null && Number.isFinite(sessionQuality) && sessionQuality > 0) ? sessionQuality : 1.0;
  const sqBetAmount = sq < 1.0 ? Math.round(betAmount * sq * 100) / 100 : betAmount;
  if (sq < 1.0) log.info(`LIMIT session quality: $${betAmount.toFixed(2)} × ${sq} = $${sqBetAmount.toFixed(2)}`);

  let size = Math.floor(sqBetAmount / targetPrice);

  // Enforce CLOB minimum 5 shares — bump up if affordable
  if (size < CLOB_MIN_SHARES) {
    const minCost = CLOB_MIN_SHARES * targetPrice;
    if (minCost <= maxBet && minCost <= bankroll * 0.15) {
      size = CLOB_MIN_SHARES;
    } else {
      return { placed: false, orderId: null, reason: `min_shares_${size}<${CLOB_MIN_SHARES}_cost_$${minCost.toFixed(2)}` };
    }
  }

  const orderCost = Math.round(size * targetPrice * 100) / 100;
  if (orderCost < 1.00) {
    return { placed: false, orderId: null, reason: `below_minimum_$${orderCost.toFixed(2)}` };
  }

  log.info(
    `LIMIT SIZING: Kelly=${(rawKelly * 100).toFixed(1)}% × ${HALF_KELLY} → ` +
    `$${kellyBet.toFixed(2)} | cap=${(kellyCapPct * 100).toFixed(0)}%=$${kellyCap.toFixed(2)} | ` +
    `bet=$${betAmount.toFixed(2)} → ${size}@${(targetPrice * 100).toFixed(1)}c`
  );

  // GTD expiration: market end - buffer (default 2 min)
  const expirationTs = Math.floor(marketEndMs / 1000) - cfg.expirationBufferSec;
  const nowSec = Math.floor(Date.now() / 1000);
  if (expirationTs <= nowSec) {
    return { placed: false, orderId: null, reason: 'expiration_past' };
  }

  // Reserve bankroll
  deps.setPendingCost(orderCost);

  try {
    const postOnly = cfg.postOnly !== false;
    const result = await deps.placeLimitBuyOrder({
      tokenId,
      price: targetPrice,
      size,
      expiration: expirationTs,
      postOnly,
    });

    const orderId = result?.orderId ?? null;

    // Update state
    state = {
      phase: 'MONITORING',
      orderId,
      tokenId,
      side,
      targetPrice,
      size,
      marketSlug,
      conditionId: conditionId ?? null,
      placedAt: Date.now(),
      expirationTs,
      mlConfAtPlacement: mlConfidence,
      // Freeze the decision-time signal block for the whole order lifecycle
      // (PLACED → MONITORING → FILLED). Journal writes happen on a later poll.
      signalSnapshot: signalSnapshot ?? null,
      cancelReason: null,
      lastCheckAt: 0,
      evalCount: 0,
      nullCheckCount: 0,  // Audit fix Tier-1 HIGH (2026-05-15): initialize to match state shape
      _lastRejectLogAt: 0,
    };

    log.info(
      `LIMIT ORDER PLACED: ${side} ${size}@${(targetPrice * 100).toFixed(1)}c ($${orderCost.toFixed(2)}) | ` +
      `orderId=${orderId} | exp=${new Date(expirationTs * 1000).toISOString()}`
    );

    return { placed: true, orderId, reason: 'placed' };
  } catch (err) {
    deps.setPendingCost(0); // Release reservation on failure
    const errMsg = String(err?.message ?? err ?? '');
    const isPostOnlyReject = /post.?only|crosses?\s+book/i.test(errMsg);
    if (isPostOnlyReject) {
      log.warn(`LIMIT ORDER postOnly rejected (would cross book — protected from taker fee): ${errMsg}`);
    } else {
      log.error(`LIMIT ORDER FAILED: ${errMsg}`);
    }
    // Count as attempt to prevent retry spam (anti-loop)
    recordAttempt(marketSlug);
    resetLimitOrderState();
    return {
      placed: false,
      orderId: null,
      reason: isPostOnlyReject ? 'post_only_rejected' : `error: ${errMsg}`,
    };
  }
}

/**
 * Monitor active limit order each poll.
 * Checks fill status, signal flip, time cutoff.
 *
 * @param {Object} params
 * @param {number|null} params.mlConfidence
 * @param {string|null} params.mlSide
 * @param {number|null} params.ensembleProb - Ensemble prob for our side
 * @param {number|null} params.btcPrice
 * @param {number|null} params.priceToBeat
 * @param {number|null} params.elapsedMin - Minutes since market opened
 * @param {string} params.marketSlug
 * @param {Object} deps
 * @param {Function} deps.getOrderById - Check order status
 * @param {Function} [deps.getOrderStatus] - Definitive order status check (/data/order/{id})
 * @param {Function} deps.cancelOrder - Cancel order
 * @param {Function} deps.setPendingCost - Release bankroll
 * @returns {Promise<{ action: string, detail: string, fillData?: Object }>}
 */
export async function monitorLimitOrder({
  mlConfidence, mlSide, ensembleProb, btcPrice, priceToBeat,
  elapsedMin, marketSlug,
  sideProb = null,
  twapProbUp = null,
  secsLeft = null,
  leadLagDirection = null,
  kalmanVelocityUsdPerSec = null,
  kalmanVelocityBpsPerSec = null,
  vpin = null,
  kylesLambda = null,
  kylesLambdaR2 = null,
  tradeImbalance = null,
  hftOrderFlowAlpha = null,
  clobDown = false,
}, deps): Promise<MonitorLimitOrderResult> {
  const cfg = getEffectiveLimitOrderConfig();

  if (state.phase !== 'MONITORING' || !state.orderId) {
    return { action: 'NONE', detail: 'not_monitoring' };
  }

  // Market switched while order active
  if (marketSlug !== state.marketSlug) {
    return { action: 'CANCEL_MARKET_SWITCH', detail: `market_switched_${state.marketSlug}_to_${marketSlug}` };
  }

  // CLOB feed down guard (poly-market-maker pattern): never leave a resting bid live while blind
  if (clobDown) {
    log.warn(`LIMIT ORDER CLOB feed down — cancelling resting ${state.side} @ ${((state.targetPrice ?? 0) * 100).toFixed(1)}c`);
    return { action: 'CANCEL_CLOB_DOWN', detail: 'clob_feed_down' };
  }

  // Signal flip detection (check every poll — cancels are time-critical)
  const flip = detectSignalFlip({
    side: state.side,
    mlSide,
    mlConfidence,
    ensembleProb,
    btcPrice,
    priceToBeat,
  });
  if (flip.flipped) {
    log.info(`LIMIT ORDER signal flip: ${flip.reason}`);
    return { action: 'CANCEL_SIGNAL_FLIP', detail: flip.reason };
  }

  // Maker fill gate: edge at our resting price eroded (makers pay 0; edge = P − limit).
  // Prefer explicit sideProb (ensemble for our side); fall back to placement ML conf mapped to P.
  const pSide = Number.isFinite(sideProb)
    ? sideProb
    : (Number.isFinite(mlConfidence) && mlSide === state.side
      ? 0.5 + (mlConfidence as number) / 2
      : null);
  if (shouldCancelEdgeErosion(pSide, state.targetPrice, cfg.minRemainingEdge ?? 0.03)) {
    log.info(
      `LIMIT ORDER edge erosion: P=${pSide != null ? (pSide * 100).toFixed(1) : '?'}% ` +
      `limit=${((state.targetPrice ?? 0) * 100).toFixed(1)}c < min ${(cfg.minRemainingEdge * 100).toFixed(0)}pp`
    );
    return { action: 'CANCEL_EDGE_EROSION', detail: 'edge_erosion' };
  }

  // Instant adverse-selection pull on live TWAP nowcast turning against our resting bid (krabduke)
  const twapPull = shouldCancelTwapAdverse({
    twapProbUp,
    side: state.side,
    limitPrice: state.targetPrice,
    secsLeft,
    minEdge: cfg.minRemainingEdge ?? 0.03,
  });
  if (twapPull.cancel) {
    log.info(
      `LIMIT ORDER TWAP adverse pull: ${twapPull.reason} @ limit=${((state.targetPrice ?? 0) * 100).toFixed(1)}c`
    );
    return { action: 'CANCEL_EDGE_EROSION', detail: twapPull.reason ?? 'twap_adverse' };
  }

  // Cancel-on-Toxicity: pull resting bid before opposing lead-lag / Kalman velocity / informed VPIN-lambda flow fills it
  const toxicPull = shouldCancelToxicFlow({
    side: state.side,
    leadLagDirection,
    kalmanVelocityUsdPerSec,
    kalmanVelocityBpsPerSec,
    vpin,
    kylesLambda,
    kylesLambdaR2,
    tradeImbalance,
    hftOrderFlowAlpha,
  });
  if (toxicPull.cancel) {
    log.info(
      `LIMIT ORDER toxic flow pull: ${toxicPull.reason} @ limit=${((state.targetPrice ?? 0) * 100).toFixed(1)}c`
    );
    return { action: 'CANCEL_TOXIC_FLOW', detail: toxicPull.reason ?? 'toxic_flow' };
  }

  // Maker fill gate: resting too long without a fill (tape: most fills arrive in ~15–45 s).
  const heldSecNow = state.placedAt ? (Date.now() - state.placedAt) / 1000 : 0;
  if (shouldCancelUnfilled(heldSecNow, cfg.maxUnfilledSec ?? 0)) {
    log.info(`LIMIT ORDER unfilled timeout: ${heldSecNow.toFixed(0)}s >= ${cfg.maxUnfilledSec}s`);
    return { action: 'CANCEL_UNFILLED_TIMEOUT', detail: 'unfilled_timeout' };
  }

  // Time cutoff — cancel after N minutes to allow FOK fallback
  if (elapsedMin != null && elapsedMin >= cfg.cancelAfterElapsedMin) {
    log.info(`LIMIT ORDER time cutoff: ${elapsedMin.toFixed(1)}m >= ${cfg.cancelAfterElapsedMin}m`);
    return { action: 'CANCEL_TIME_CUTOFF', detail: `elapsed_${elapsedMin.toFixed(1)}m` };
  }

  // Real-time authenticated User WS event bypasses 8s REST grace/polling wait
  const wsEv = deps.getUserOrderEvent?.(state.orderId);
  if (wsEv?.status === 'MATCHED') {
    log.info(
      `LIMIT ORDER FILLED (UserWS): ${state.side} ${wsEv.sizeMatched > 0 ? Math.round(wsEv.sizeMatched) : state.size}` +
      `@${((wsEv.price ?? state.targetPrice) * 100).toFixed(1)}c | orderId=${state.orderId}`
    );
    return {
      action: 'FILLED',
      detail: 'ws_user_matched',
      fillData: {
        side: state.side,
        tokenId: state.tokenId,
        price: wsEv.price ?? state.targetPrice,
        size: wsEv.sizeMatched > 0 ? Math.round(wsEv.sizeMatched) : state.size,
        conditionId: state.conditionId,
        marketSlug: state.marketSlug,
        orderId: state.orderId,
        signalSnapshot: state.signalSnapshot ?? null,
      },
    };
  }
  if (wsEv?.status === 'CANCELLED') {
    log.info(`LIMIT ORDER cancelled/expired (UserWS) | orderId=${state.orderId}`);
    deps.setPendingCost(0);
    resetLimitOrderState();
    return { action: 'CANCEL_EXPIRED', detail: 'ws_user_cancelled' };
  }
  if (
    wsEv?.status === 'PARTIAL' &&
    wsEv.originalSize != null &&
    wsEv.originalSize > 0 &&
    (wsEv.sizeMatched / wsEv.originalSize) >= (cfg.partialFillAcceptRatio ?? 0.60)
  ) {
    const partialPct = ((wsEv.sizeMatched / wsEv.originalSize) * 100).toFixed(0);
    log.info(`LIMIT ORDER PARTIAL ACCEPT (UserWS): ${partialPct}% (${wsEv.sizeMatched}/${wsEv.originalSize}) | orderId=${state.orderId}`);
    return {
      action: 'PARTIAL_ACCEPT',
      detail: 'ws_user_partial',
      fillData: {
        side: state.side,
        tokenId: state.tokenId,
        price: wsEv.price ?? state.targetPrice,
        size: Math.max(1, Math.round(wsEv.sizeMatched)),
        conditionId: state.conditionId,
        marketSlug: state.marketSlug,
        orderId: state.orderId,
        signalSnapshot: state.signalSnapshot ?? null,
      },
    };
  }

  // Grace period — don't check fills too soon after placement (CLOB API indexing lag)
  const now = Date.now();
  const holdMs = now - state.placedAt;
  if (holdMs < FILL_GRACE_MS) {
    return { action: 'HOLD', detail: `grace_${Math.round(holdMs / 1000)}s/${Math.round(FILL_GRACE_MS / 1000)}s` };
  }

  // Throttled CLOB status check (every checkIntervalMs)
  if (now - state.lastCheckAt < cfg.checkIntervalMs) {
    return { action: 'HOLD', detail: 'check_throttled' };
  }
  state.lastCheckAt = now;

  // Check order status via CLOB API
  try {
    const order = await deps.getOrderById(state.orderId);

    if (order === null) {
      // Order not in open orders — could be filled OR API indexing lag.
      // Require multiple consecutive null returns to confirm fill (prevents phantom fills).
      state.nullCheckCount++;
      if (state.nullCheckCount < FILL_CONFIRM_NULL_COUNT) {
        log.debug(
          `LIMIT_CHECK: order null ${state.nullCheckCount}/${FILL_CONFIRM_NULL_COUNT} — ` +
          `awaiting confirmation (held ${(holdMs / 1000).toFixed(0)}s)`
        );
        return { action: 'HOLD', detail: `null_${state.nullCheckCount}/${FILL_CONFIRM_NULL_COUNT}` };
      }
      // Order gone after multiple null checks — verify via getOrderStatus before declaring filled.
      // GTD-expired orders also disappear from getOpenOrders(); only MATCHED status = real fill.
      if (deps.getOrderStatus) {
        try {
          const detail = await deps.getOrderStatus(state.orderId);
          const st = (detail?.status ?? detail?.order_status ?? '').toUpperCase();
          if (!st) {
            log.warn(`LIMIT ORDER status check inconclusive (null/empty) — holding until confirmed | orderId=${state.orderId}`);
            return { action: 'HOLD', detail: 'order_status_unavailable' };
          }
          if (st !== 'MATCHED') {
            log.info(`LIMIT ORDER not filled (status: ${st}) — GTD expired or cancelled on-chain | orderId=${state.orderId}`);
            deps.setPendingCost(0);
            resetLimitOrderState();
            return { action: 'CANCEL_EXPIRED', detail: `order_status_${st.toLowerCase()}` };
          }
        } catch (err) {
          log.warn(`getOrderStatus during fill check failed: ${err.message} — holding until confirmed`);
          return { action: 'HOLD', detail: 'order_status_error' };
        }
      }

      // Confirmed: order gone after multiple checks + status is MATCHED (or status check unavailable)
      log.info(
        `LIMIT ORDER FILLED: ${state.side} ${state.size}@${(state.targetPrice * 100).toFixed(1)}c | ` +
        `held ${(holdMs / 1000).toFixed(0)}s | confirmed after ${state.nullCheckCount} null checks | orderId=${state.orderId}`
      );
      return {
        action: 'FILLED',
        detail: `filled_after_${(holdMs / 1000).toFixed(0)}s`,
        fillData: {
          side: state.side,
          tokenId: state.tokenId,
          price: state.targetPrice,
          size: state.size,
          conditionId: state.conditionId,
          marketSlug: state.marketSlug,
          orderId: state.orderId,
          signalSnapshot: state.signalSnapshot ?? null,
        },
      };
    }

    // Order found on book — reset null counter (previous nulls were API glitches)
    if (state.nullCheckCount > 0) {
      log.debug(`LIMIT_CHECK: order found on book — resetting null count (was ${state.nullCheckCount})`);
      state.nullCheckCount = 0;
    }

    // Order still on book — check for partial fills
    const originalSize = parseFloat(order.original_size ?? order.size ?? state.size);
    const sizeMatched = parseFloat(order.size_matched ?? 0);
    if (sizeMatched > 0 && originalSize > 0) {
      const fillRatio = sizeMatched / originalSize;
      const holdMs = now - state.placedAt;

      if (fillRatio >= cfg.partialFillAcceptRatio) {
        // Accept partial fill — enough to be meaningful
        log.info(
          `LIMIT ORDER PARTIAL ACCEPT: ${(fillRatio * 100).toFixed(0)}% filled (${sizeMatched}/${originalSize}) | ` +
          `${state.side} @${(state.targetPrice * 100).toFixed(1)}c | held ${(holdMs / 1000).toFixed(0)}s`
        );
        // Fix #6: Use actual sizeMatched (not Math.floor) — CLOB reports exact filled shares.
        // Flooring loses real shares → bankroll drift. Round to nearest integer for ERC-1155.
        const acceptedSize = Math.round(sizeMatched);
        return {
          action: 'PARTIAL_ACCEPT',
          detail: `partial_${(fillRatio * 100).toFixed(0)}%`,
          fillData: {
            side: state.side,
            tokenId: state.tokenId,
            price: state.targetPrice,
            size: Math.max(1, acceptedSize), // At least 1 share if partial accepted
            conditionId: state.conditionId,
            marketSlug: state.marketSlug,
            orderId: state.orderId,
            signalSnapshot: state.signalSnapshot ?? null,
          },
        };
      } else if (fillRatio > 0) {
        log.debug(`LIMIT_CHECK: partial ${(fillRatio * 100).toFixed(0)}% < accept ${(cfg.partialFillAcceptRatio * 100).toFixed(0)}% — still monitoring`);
      }
    }

    // Still on book, no meaningful fill — keep waiting
    const holdSec = ((now - state.placedAt) / 1000).toFixed(0);
    log.debug(`LIMIT_CHECK: ${state.side} order active ${holdSec}s | orderId=${state.orderId}`);
    return { action: 'HOLD', detail: `active_${holdSec}s` };
  } catch (err) {
    log.warn(`LIMIT_CHECK error: ${err.message} — will retry next interval`);
    return { action: 'HOLD', detail: `check_error: ${err.message}` };
  }
}

/**
 * Cancel the active limit order. Verifies cancel success with TWO-LAYER
 * fill detection:
 *   Layer 1: getOpenOrders() — order gone = likely filled
 *   Layer 2: getOrderStatus() via /data/order/{id} — definitive MATCHED status
 *
 * Fixes the phantom fill bug where getOpenOrders() has stale data (order
 * appears on book even though matching engine already filled it).
 *
 * @param {string} reason - Why cancelling
 * @param {Object} deps
 * @param {Function} deps.cancelOrder
 * @param {Function} deps.setPendingCost
 * @param {Function} [deps.getOrderById] - For verifying cancel success (open orders)
 * @param {Function} [deps.getOrderStatus] - Secondary check via /data/order/{id}
 * @returns {Promise<{ cancelled: boolean, filledInstead: boolean, fillData?: Object }>}
 */
export async function cancelLimitOrder(reason, deps): Promise<CancelLimitOrderResult> {
  if (state.phase === 'IDLE' || !state.orderId) {
    log.debug(`cancelLimitOrder(${reason}): already idle`);
    return { cancelled: true, filledInstead: false };
  }

  const orderId = state.orderId;
  // Snapshot fill data BEFORE reset — needed if order was actually filled
  const savedFillData = {
    side: state.side,
    tokenId: state.tokenId,
    price: state.targetPrice,
    size: state.size,
    conditionId: state.conditionId,
    marketSlug: state.marketSlug,
    orderId: state.orderId,
    signalSnapshot: state.signalSnapshot ?? null,
  };
  const savedMarketSlug = state.marketSlug;
  state.cancelReason = reason;

  let cancelApiOk = false;

  try {
    const result = await deps.cancelOrder(orderId);

    // CLOB client swallows HTTP errors — check result.error
    if (result?.error) {
      log.warn(`LIMIT cancel rejected by CLOB: ${JSON.stringify(result.error)} — verifying order status`);
    } else {
      cancelApiOk = true;
    }
  } catch (err) {
    log.warn(`LIMIT ORDER cancel threw (${reason}): ${err.message} — verifying order status`);
  }

  // ── Helper: finalize phantom fill ──
  const returnPhantomFill = (scenario) => {
    log.warn(
      `LIMIT ORDER PHANTOM FILL (${scenario}): cancel(${reason}) order ${orderId} → ` +
      `recording as filled: ${savedFillData.side} ${savedFillData.size}@${(savedFillData.price * 100).toFixed(1)}c`
    );
    deps.setPendingCost(0);
    lastEvent = { type: 'FILLED', data: savedFillData, at: Date.now() };
    recordAttempt(savedMarketSlug);
    resetLimitOrderState();
    return { cancelled: false, filledInstead: true, fillData: savedFillData };
  };

  // ── LAYER 1: Check open orders list ──
  // CLOB cancel API "success" does NOT guarantee the order wasn't filled.
  // Race condition: matching engine fills the order, THEN processes cancel.
  if (deps.getOrderById) {
    try {
      const order = await deps.getOrderById(orderId);
      const holdMs = state.placedAt ? Date.now() - state.placedAt : Infinity;

      if (order === null && holdMs >= FILL_GRACE_MS) {
        // Order gone from open orders AND past grace period.
        // When cancel API succeeded, order null is EXPECTED (we just cancelled it).
        // Must verify via Layer 2 (getOrderStatus) to distinguish cancel vs fill.
        if (deps.getOrderStatus) {
          try {
            const orderDetail = await deps.getOrderStatus(orderId);
            const status = (orderDetail?.status ?? orderDetail?.order_status ?? '').toUpperCase();
            if (status === 'MATCHED') {
              return returnPhantomFill(cancelApiOk ? 'CANCEL_API_OK_BUT_MATCHED' : 'CANCEL_FAILED_AND_MATCHED');
            }
            // Status is CANCELLED, EXPIRED, or other non-MATCHED → cancel worked, not filled
            log.info(`LIMIT ORDER verified not filled (status: ${status || 'unknown'}) — cancel confirmed`);
          } catch (statusErr) {
            log.debug(`getOrderStatus after cancel failed: ${statusErr.message}`);
            // If status check fails AND cancel API failed → assume phantom fill (safer)
            if (!cancelApiOk) {
              return returnPhantomFill('CANCEL_FAILED_STATUS_UNKNOWN');
            }
            // Cancel API OK but status check failed → trust the cancel API
            log.info(`LIMIT ORDER cancel API OK, status check failed — trusting cancel`);
          }
        } else if (!cancelApiOk) {
          // No Layer 2 available and cancel failed → assume phantom fill
          return returnPhantomFill('CANCEL_FAILED_NO_STATUS_CHECK');
        }
        // cancelApiOk=true with no Layer 2 → trust cancel API
      } else if (order === null && holdMs < FILL_GRACE_MS) {
        // Within grace period — null COULD be API indexing lag OR a genuine fill.
        // KEY SIGNAL: if cancel API also returned an error ("Invalid order payload"),
        // the order likely doesn't exist anymore (was already matched on-chain).
        // Use Layer 2 (getOrderStatus via /data/order/{id}) for definitive answer.
        if (!cancelApiOk && deps.getOrderStatus) {
          try {
            const orderDetail = await deps.getOrderStatus(orderId);
            const status = (orderDetail?.status ?? orderDetail?.order_status ?? '').toUpperCase();
            if (status === 'MATCHED') {
              return returnPhantomFill('GRACE_PERIOD_BUT_MATCHED');
            }
            log.info(`LIMIT ORDER /data/order status during grace: ${status || 'unknown'} — not matched, treating as cancelled`);
          } catch (statusErr) {
            log.debug(`getOrderStatus grace check failed: ${statusErr.message}`);
          }
        }

        if (!cancelApiOk) {
          // Cancel API error + order null within grace = high suspicion of fill
          // Layer 2 either wasn't available or returned non-MATCHED status
          log.warn(
            `LIMIT ORDER cancel: order null + cancel API error within grace period ` +
            `(${Math.round(holdMs / 1000)}s < ${Math.round(FILL_GRACE_MS / 1000)}s) — ` +
            `treating as cancelled but status uncertain (Layer 2 inconclusive)`
          );
        } else {
          log.warn(
            `LIMIT ORDER cancel: order null but only ${Math.round(holdMs / 1000)}s after placement ` +
            `(< ${Math.round(FILL_GRACE_MS / 1000)}s grace) — treating as cancelled, not filled`
          );
        }
      } else if (order !== null && !cancelApiOk) {
        // ── LAYER 2: Order appears on book but cancel failed ──
        // getOpenOrders() can have STALE data — matching engine may have filled
        // the order but the open orders index hasn't updated yet.
        // Use /data/order/{id} for the definitive status.
        if (deps.getOrderStatus) {
          try {
            const orderDetail = await deps.getOrderStatus(orderId);
            const status = (orderDetail?.status ?? orderDetail?.order_status ?? '').toUpperCase();
            if (status === 'MATCHED') {
              return returnPhantomFill('STALE_BOOK_BUT_MATCHED');
            }
            log.info(`LIMIT ORDER /data/order status: ${status || 'unknown'} — not matched, retrying cancel`);
          } catch (statusErr) {
            log.debug(`getOrderStatus fallback failed: ${statusErr.message}`);
          }
        }

        // Truly still on book — retry cancel once
        log.warn(`LIMIT ORDER still on book after failed cancel — retry once`);
        let retryOk = false;
        try {
          const retryResult = await deps.cancelOrder(orderId);
          if (retryResult?.error) {
            log.warn(`LIMIT ORDER cancel retry also returned error: ${retryResult.error}`);
          } else {
            log.info(`LIMIT ORDER cancel retry succeeded: ${orderId}`);
            retryOk = true;
          }
        } catch (retryErr) {
          log.warn(`LIMIT ORDER cancel retry threw: ${retryErr.message}`);
        }

        // ── FINAL VERIFICATION: If retry also failed, check definitive status ──
        // The order may have been matched between our checks (race condition).
        if (!retryOk && deps.getOrderStatus) {
          try {
            const finalDetail = await deps.getOrderStatus(orderId);
            const finalStatus = (finalDetail?.status ?? finalDetail?.order_status ?? '').toUpperCase();
            if (finalStatus === 'MATCHED') {
              return returnPhantomFill('RETRY_FAILED_BUT_MATCHED');
            }
            log.warn(`LIMIT ORDER final status after failed retry: ${finalStatus || 'unknown'} — GTD expiration is safety net`);
          } catch (finalErr) {
            log.debug(`Final getOrderStatus check failed: ${finalErr.message}`);
          }
        }
      }
      // else: order still on book + cancel API OK → truly cancelled
    } catch (checkErr) {
      log.warn(`Order status verification failed: ${checkErr.message} — checking Layer 2 / GTD fallback`);
      if (!cancelApiOk && deps.getOrderStatus) {
        try {
          const orderDetail = await deps.getOrderStatus(orderId);
          const status = (orderDetail?.status ?? orderDetail?.order_status ?? '').toUpperCase();
          if (status === 'MATCHED') {
            return returnPhantomFill('OPEN_ORDERS_ERROR_BUT_MATCHED');
          }
        } catch (statusErr) {
          log.debug(`getOrderStatus recovery after checkErr failed: ${statusErr.message}`);
        }
      }
    }
  } else if (!cancelApiOk && deps.getOrderStatus) {
    // ── No getOrderById but getOrderStatus available — use it directly ──
    try {
      const orderDetail = await deps.getOrderStatus(orderId);
      const status = (orderDetail?.status ?? orderDetail?.order_status ?? '').toUpperCase();
      if (status === 'MATCHED') {
        return returnPhantomFill('NO_OPEN_ORDERS_CHECK_BUT_MATCHED');
      }
    } catch (statusErr) {
      log.debug(`getOrderStatus fallback failed: ${statusErr.message}`);
    }
  }

  log.info(`LIMIT ORDER CANCELLED: ${reason} | orderId=${orderId} | side=${state.side}`);

  // Preserve event for frontend transition display
  lastEvent = { type: 'CANCELLED', data: { ...savedFillData, reason }, at: Date.now() };

  // Track cooldown (prevents immediate re-placement)
  recordAttempt(savedMarketSlug);

  // Release bankroll reservation
  deps.setPendingCost(0);
  resetLimitOrderState();
  return { cancelled: true, filledInstead: false };
}

/**
 * Reset all limit order state. Called on market switch, settlement, etc.
 */
export function resetLimitOrderState() {
  state = {
    phase: 'IDLE',
    orderId: null,
    tokenId: null,
    side: null,
    targetPrice: null,
    size: null,
    marketSlug: null,
    conditionId: null,
    placedAt: null,
    expirationTs: null,
    mlConfAtPlacement: null,
    signalSnapshot: null,
    cancelReason: null,
    lastCheckAt: 0,
    evalCount: 0,
    nullCheckCount: 0,
    _lastRejectLogAt: 0,
  };
}

/**
 * Reset anti-loop protection. Called on market switch to allow fresh attempts
 * for new market. NOT called on cut-loss/take-profit (same market = no retry).
 */
export function resetLimitAttempts() {
  attemptCount = 0;
  lastCancelAt = 0;
  marketForAttempts = null;
}

/**
 * Record a fill event for frontend transition display.
 * Called from loop.js after recordTrade() and before resetLimitOrderState().
 */
export function recordFillEvent(fillData) {
  lastEvent = { type: 'FILLED', data: fillData, at: Date.now() };
}

/**
 * Get limit order status for dashboard broadcast.
 * Includes recent fill/cancel events (within TTL) for frontend transition animations.
 */
export function getLimitOrderStatus() {
  const cfg = getEffectiveLimitOrderConfig();

  // Include recent event if within TTL (fill/cancel transition for frontend)
  const recentEvent = (lastEvent.at && Date.now() - lastEvent.at < LAST_EVENT_TTL_MS)
    ? { type: lastEvent.type, side: lastEvent.data?.side, price: lastEvent.data?.price,
        size: lastEvent.data?.size, reason: lastEvent.data?.reason, ageSec: Math.round((Date.now() - lastEvent.at) / 1000) }
    : null;

  if (!cfg?.enabled || state.phase === 'IDLE') {
    return { enabled: cfg?.enabled ?? false, phase: 'IDLE', lastEvent: recentEvent };
  }

  return {
    enabled: true,
    phase: state.phase,
    side: state.side,
    targetPrice: state.targetPrice,
    size: state.size,
    orderId: state.orderId,
    marketSlug: state.marketSlug,
    placedAt: state.placedAt,
    elapsedMs: state.placedAt ? Date.now() - state.placedAt : 0,
    mlConfAtPlacement: state.mlConfAtPlacement,
    cancelReason: state.cancelReason,
    cancelAfterMin: cfg.cancelAfterElapsedMin,
    lastEvent: recentEvent,
  };
}

/**
 * Check if a limit order is currently active (on book or being monitored).
 */
export function isLimitOrderActive() {
  return state.phase === 'MONITORING' || state.phase === 'PLACED';
}
