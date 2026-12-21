/**
 * Trade execution pipeline — handles arb and directional trade entry.
 *
 * Receives all callbacks via params (plus an isolated resting queue-sim state
 * when `DRY_RUN_QUEUE_SIM=true` evaluates paper maker orders across polls).
 */

import { execSync } from 'child_process';
import { createLogger } from '../logger.ts';
import { getSessionName } from '../../../src/utils.ts';
import { EXECUTION, polyTakerFeePerShare } from '../../../src/config.ts';
import { BOT_CONFIG } from '../config.ts';
import { notify } from '../monitoring/notifier.ts';
import { SIGNAL_CONFIRM_POLLS } from './signalStability.ts';
import { noteTapeStage, noteTapeFilters } from '../tape/marketTape.ts';
import { parseClobAmount } from '../utils/clobAmount.ts';
import { envInt } from '../utils/env.ts';
import { getJevSummary, getJevLatestForTape, shouldAwaitEntryJevRefresh, waitForJevRefresh } from '../ai/jevAdvisor.ts';

function dispatchEntryTradeAlert(
  marketSlug: string,
  notifyTrade: (msg: string) => void,
  buildMsg: (jevSummary: string | null) => string,
): void {
  if (!shouldAwaitEntryJevRefresh(marketSlug)) {
    notifyTrade(buildMsg(getJevSummary(marketSlug, { includeGuard: true })));
    return;
  }
  void waitForJevRefresh(2500)
    .catch(() => {})
    .then(() => {
      notifyTrade(buildMsg(getJevSummary(marketSlug, { includeGuard: true })));
    });
}
import { checkMetaLabelerAdvisory, computeJevAlignedSignal } from '../ml/metaLabeler.ts';
import { getAdaptiveCalibrationSigma, getLiveVennAbersBounds } from '../ml/onlineCalibration.ts';
import { escapeHtml, formatEntryBtcLine, entryAnomalyAlert, tradeEntryAlert } from '../monitoring/alertTemplates.ts';
import { maxBetForRiskOfRuin, gammaSizingDampener } from '../../../src/indicators/quantMath.ts';
import {
  dryRunMakerWouldFill,
  makerJoinPrice,
  shouldAllowFokFallback,
  shouldCancelTwapAdverse,
  shouldCancelToxicFlow,
  feeAdjustedEdge,
} from './makerFillGate.ts';
import {
  bakerMcHaleShrink,
  checkCorrelatedWindowGuard,
  recordCorrelatedEntry,
  clearCorrelatedEntry,
} from '../trading/crossAssetRisk.ts';
import { routeOrder } from './orderRouter.ts';
import { estimatedMakerRebate } from './settlementMath.ts';
import { getEffectiveLimitOrderConfig, getEffectiveMaxBetAmountUsd } from '../ml/modelProfiles.ts';
import { isClobOutageActive } from '../trading/clobOutageLatch.ts';
import { isFillSizeWithinClip } from '../trading/fillTracker.ts';
import { computeStepCompoundingCap } from '../trading/stepCompounding.ts';
import {
  createQueueSimOrder,
  estimateQueueFillFeasibility,
  stepQueueOrder,
  type QueueSimOrder,
  type QueueTradeTick,
} from './queueSim.ts';
import { CLOB_QUIET_MS } from '../streams/clobFreshness.ts';
import { checkEntryInvariants } from '../safety/entryInvariants.ts';

/** Pre-execution 2c runaway ask haircut (emoubarak): abort chasing if live ask spiked above signal price. */
function isAskRunaway(
  side: string,
  decisionPrice: number,
  orderbookUp: { bestAsk?: number | null } | null | undefined,
  orderbookDown: { bestAsk?: number | null } | null | undefined,
): { runaway: boolean; liveAsk: number | null; maxAllowed: number } {
  const maxRunaway = (BOT_CONFIG as { maxRunawaySlippage?: number })?.maxRunawaySlippage ?? 0.02;
  const book = side === 'UP' ? orderbookUp : orderbookDown;
  const liveAsk = book?.bestAsk;
  if (!(maxRunaway > 0) || liveAsk == null || !Number.isFinite(liveAsk) || !(decisionPrice > 0)) {
    return { runaway: false, liveAsk: liveAsk ?? null, maxAllowed: maxRunaway };
  }
  return {
    runaway: liveAsk - decisionPrice > maxRunaway + 1e-9,
    liveAsk,
    maxAllowed: maxRunaway,
  };
}

export interface L2SlippageCheck {
  ok: boolean;
  vwapAsk: number | null;
  bestAsk: number | null;
  expectedSlippage: number;
  netEdgeAtVwap: number | null;
  reason: 'ok' | 'no_ladder' | 'insufficient_l2_depth' | 'l2_slippage_exceeds_cap' | 'edge_eroded_at_vwap';
}

/**
 * Walk ascending L2 asks for `shares` to bound multi-level slippage and ensure
 * net edge survives actual fill VWAP (ported from NautilusTrader L2 MBP replay).
 */
export function evaluateL2AskSlippage({
  topAsks,
  shares,
  maxSlippage = 0.01,
  modelProb = null,
  minNetEdge = null,
}: {
  topAsks?: Array<[number, number]> | null;
  shares: number;
  maxSlippage?: number;
  modelProb?: number | null;
  minNetEdge?: number | null;
}): L2SlippageCheck {
  if (!Array.isArray(topAsks) || topAsks.length === 0 || !Number.isFinite(shares) || shares <= 0) {
    return { ok: true, vwapAsk: null, bestAsk: null, expectedSlippage: 0, netEdgeAtVwap: null, reason: 'no_ladder' };
  }
  const bestAsk = topAsks[0][0];
  let rem = shares;
  let notional = 0;
  for (const [px, sz] of topAsks) {
    if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) continue;
    const take = Math.min(rem, sz);
    notional += take * px;
    rem -= take;
    if (rem <= 1e-9) break;
  }
  if (rem > 1e-6) {
    return {
      ok: false,
      vwapAsk: null,
      bestAsk,
      expectedSlippage: Infinity,
      netEdgeAtVwap: null,
      reason: 'insufficient_l2_depth',
    };
  }
  const vwapAsk = notional / shares;
  const expectedSlippage = Math.max(0, vwapAsk - bestAsk);
  const cap = Number.isFinite(maxSlippage) && maxSlippage > 0 ? maxSlippage : Infinity;
  if (expectedSlippage > cap + 1e-9) {
    return {
      ok: false,
      vwapAsk,
      bestAsk,
      expectedSlippage,
      netEdgeAtVwap: modelProb != null && Number.isFinite(modelProb) ? modelProb - vwapAsk - polyTakerFeePerShare(vwapAsk) : null,
      reason: 'l2_slippage_exceeds_cap',
    };
  }
  const netEdgeAtVwap =
    modelProb != null && Number.isFinite(modelProb)
      ? modelProb - vwapAsk - polyTakerFeePerShare(vwapAsk)
      : null;
  if (
    netEdgeAtVwap != null &&
    minNetEdge != null &&
    Number.isFinite(minNetEdge) &&
    netEdgeAtVwap < minNetEdge
  ) {
    return {
      ok: false,
      vwapAsk,
      bestAsk,
      expectedSlippage,
      netEdgeAtVwap,
      reason: 'edge_eroded_at_vwap',
    };
  }
  return { ok: true, vwapAsk, bestAsk, expectedSlippage, netEdgeAtVwap, reason: 'ok' };
}

const log = createLogger('TradePipeline');

/** Short git SHA resolved once at startup so every trade journal row is stamped with its exact code version (midas-core pattern). */
const RUNTIME_GIT_COMMIT: string = (() => {
  const fromEnv = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || '';
  if (fromEnv.trim()) return fromEnv.trim().slice(0, 8);
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
})();

const PIPELINE_LOG_THROTTLE_MS = 5_000;
let _lastUnstableLogAt = 0;
let _lastUnstableKey = '';
let _lastFastEntryLogAt = 0;
let _lastFastEntryKey = '';

function logThrottled(
  msg: string,
  key: string,
  prevAt: number,
  prevKey: string,
  intervalMs = PIPELINE_LOG_THROTTLE_MS,
): [number, string] {
  const now = Date.now();
  if (key !== prevKey || now - prevAt >= intervalMs) {
    log.info(msg);
    return [now, key];
  }
  return [prevAt, prevKey];
}

/** Live CLOB minimum for BTC 15m — dry-run must match when fixed sizing is on. */
const LIVE_MIN_SHARES = 5;

// ── Execution quality tracking (rolling slippage) ──
const SLIPPAGE_BUF_SIZE = 20;
const slippageBuf = new Float64Array(SLIPPAGE_BUF_SIZE);
let slippageBufIdx = 0;
let slippageBufCount = 0;

function recordSlippage(pct) {
  if (!Number.isFinite(pct)) return;
  slippageBuf[slippageBufIdx] = pct;
  slippageBufIdx = (slippageBufIdx + 1) % SLIPPAGE_BUF_SIZE;
  if (slippageBufCount < SLIPPAGE_BUF_SIZE) slippageBufCount++;
}

export function getAvgSlippage() {
  if (slippageBufCount === 0) return null;
  let sum = 0;
  for (let i = 0; i < slippageBufCount; i++) sum += slippageBuf[i];
  return sum / slippageBufCount;
}

/**
 * Compute FOK buy limit price with adaptive slippage tolerance.
 * Audit fix H: Fixed slippage (1 cent) was 10% at $0.10 but only 1% at $0.90.
 * Now uses max(fixed minimum, 2% of target price) for proportional tolerance.
 * FOK fills at the best available price UP TO the limit — you still pay the actual ask.
 * Polymarket prices: [0.01, 0.99], precision 0.001.
 */
function fokBuyPrice(targetPrice, spread) {
  // Audit v2 M2: Reduced slippage 2%→1% — systematic overpayment ≈ 0.5-1% per trade.
  // 1% still provides 6-7 ticks tolerance on a $0.65 token.
  const fixedSlippage = Math.max(0.005, targetPrice * 0.005);
  const pctSlippage = targetPrice * 0.005; // GC4: 1%→0.5% — reduces systematic overpayment ~$0.30/trade
  const spreadSlippage = (spread != null && Number.isFinite(spread)) ? spread * 0.5 : 0;
  const slippage = Math.max(fixedSlippage, pctSlippage, spreadSlippage);
  // Round to Polymarket's 0.001 tick size, cap at 0.99
  return Math.min(Math.round((targetPrice + slippage) * 1000) / 1000, 0.99);
}

interface DryRunCommitContext {
  betSide: 'UP' | 'DOWN' | string;
  tokenId: string;
  currentConditionId: string | null;
  marketSlug: string;
  shares: number;
  dryFillPrice: number;
  quotePrice: number;
  fillModel: string;
  isMakerFill: boolean;
  edge: any;
  rec: any;
  flowTag: string;
  smartFlowTag: string;
  betSizing: any;
  betEnsembleProb: number;
  lastPrice: number | null;
  settlePrice?: number | null;
  priceToBeat: { value: number | null; source?: string | null };
  regimeInfo: any;
  mlResult: any;
  fillMlConfidence?: number | null;
  timeToFillMs?: number | null;
  timeLeftMin: number | null;
  smartFlowSignal: any;
  entryData: Record<string, any>;
  deps: any;
}

function commitDryRunFill(ctx: DryRunCommitContext): true {
  const {
    betSide, tokenId, currentConditionId, marketSlug, shares,
    dryFillPrice, quotePrice, fillModel, isMakerFill, edge, rec,
    flowTag, smartFlowTag, betSizing, betEnsembleProb, lastPrice,
    settlePrice = null, priceToBeat, regimeInfo, mlResult,
    fillMlConfidence = null, timeToFillMs = null, timeLeftMin, smartFlowSignal,
    entryData, deps,
  } = ctx;
  const dryFillCost = Math.round(shares * dryFillPrice * 100) / 100;
  const drySlippagePct = quotePrice > 0
    ? ((dryFillPrice - quotePrice) / quotePrice) * 100
    : 0;
  recordSlippage(drySlippagePct);

  log.info(
    `[DRY RUN] BUY ${betSide}: ${shares} shares @ $${dryFillPrice.toFixed(3)} = $${dryFillCost.toFixed(2)} ` +
    `(${fillModel}; quote $${quotePrice.toFixed(3)}, slip ${drySlippagePct.toFixed(2)}%) | ` +
    `Edge: ${((edge?.bestEdge ?? 0) * 100).toFixed(1)}% (spread: -${(((edge?.spreadPenaltyUp ?? 0) + (edge?.spreadPenaltyDown ?? 0)) * 50).toFixed(1)}%) | ` +
    `Conf: ${rec?.confidence}${flowTag}${smartFlowTag} | ${betSizing?.rationale}`
  );
  deps.setPendingCost(0);
  deps.recordTrade({
    side: betSide, tokenId,
    conditionId: currentConditionId,
    price: dryFillPrice, size: shares,
    marketSlug, orderId: null, actualCost: dryFillCost,
    isMaker: isMakerFill,
  });
  deps.confirmFill?.();
  deps.setEntryRegime(regimeInfo?.regime ?? 'moderate');
  deps.recordTradeForMarket(marketSlug);
  deps.recordTradeTimestamp?.();
  recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug, side: betSide as 'UP' | 'DOWN' });
  entryData.expectedPrice = quotePrice;
  entryData.tokenPrice = dryFillPrice;
  entryData.cost = dryFillCost;
  entryData.actualPrice = dryFillPrice;
  entryData.slippagePct = drySlippagePct;
  entryData.fillModel = fillModel;
  entryData.isMaker = isMakerFill;
  entryData.estimatedMakerRebateUsd = isMakerFill ? estimatedMakerRebate(shares, dryFillPrice) : 0;
  entryData.avgSlippage = getAvgSlippage();
  deps.captureEntrySnapshot(entryData);
  try {
    deps.recordPrediction({
      side: betSide, modelProb: betEnsembleProb,
      marketPrice: quotePrice, btcPrice: lastPrice,
      priceToBeat: priceToBeat?.value ?? null, marketSlug,
      regime: regimeInfo?.regime ?? 'moderate',
      mlConfidence: mlResult?.available ? mlResult.mlConfidence : null,
      mlSide: mlResult?.available ? mlResult.mlSide : null,
    });
  } catch (feedbackErr: any) { log.debug(`Feedback error: ${feedbackErr.message}`); }
  if (deps.notifyTrade) {
    const bankrollNow = deps.getBankroll();
    dispatchEntryTradeAlert(marketSlug, deps.notifyTrade, (jevTag) => tradeEntryAlert({
      dryRun: true, side: betSide, price: dryFillPrice, shares, cost: dryFillCost,
      btcPrice: settlePrice ?? lastPrice,
      priceToBeat: priceToBeat?.value ?? null,
      edge: edge?.bestEdge ?? null,
      mlConfidence: mlResult?.available ? mlResult.mlConfidence : null,
      mlSide: mlResult?.available ? mlResult.mlSide : null,
      fillMlConfidence,
      fillModel,
      timeToFillMs,
      jevSummary: jevTag, bankroll: bankrollNow,
      phase: rec?.phase, timeLeftMin, regime: regimeInfo?.regime ?? null,
      smartFlow: smartFlowSignal?.direction ?? null, marketSlug,
    }));
  }
  return true;
}

interface PendingDryRunMaker {
  order: QueueSimOrder;
  placedQuotePrice: number;
  shares: number;
  tokenId: string;
  currentConditionId: string | null;
  marketSlug: string;
  maxUnfilledMs: number;
  edge: any;
  rec: any;
  flowTag: string;
  smartFlowTag: string;
  betSizing: any;
  betEnsembleProb: number;
  lastPrice: number | null;
  settlePrice?: number | null;
  priceToBeat: { value: number | null; source?: string | null };
  regimeInfo: any;
  mlResult: any;
  timeLeftMin: number | null;
  smartFlowSignal: any;
  entryData: Record<string, any>;
  deps: any;
}

let _pendingDryRunMaker: PendingDryRunMaker | null = null;
let _dryRunMakerAttempts: { slug: string | null; count: number } = { slug: null, count: 0 };

/** Reset resting dry-run queue-sim maker order and per-market attempt count. */
export function resetDryRunMaker(): void {
  if (_pendingDryRunMaker) {
    try { _pendingDryRunMaker.deps.setPendingCost(0); } catch {}
  }
  _pendingDryRunMaker = null;
  _dryRunMakerAttempts = { slug: null, count: 0 };
}

/** Whether a paper maker order is currently resting in the queue simulator. */
export function hasActiveDryRunMaker(marketSlug?: string): boolean {
  return _pendingDryRunMaker != null && (!marketSlug || _pendingDryRunMaker.marketSlug === marketSlug);
}

/**
 * Step a resting DRY_RUN FIFO queue-sim maker order on subsequent polls.
 * Evaluates TWAP/ML adverse pulls, consumes real CLOB trade prints via stepQueueOrder,
 * and applies delayed live-quote FOK fallback if unfilled at maxUnfilledSec.
 */
export function stepDryRunMaker(params: {
  marketSlug: string;
  timeLeftMin: number | null;
  lastPrice: number | null;
  settlePrice?: number | null;
  priceToBeat: { value: number | null; source?: string | null };
  orderbookUp: any;
  orderbookDown: any;
  marketUp: number | null;
  marketDown: number | null;
  ensembleUp: number | null;
  ensembleDown: number | null;
  mlResult: any;
  regimeInfo: any;
  twapProbUp: number | null | undefined;
  leadLagDirection?: 'UP' | 'DOWN' | string | null;
  kalmanVelocityUsdPerSec?: number | null;
  kalmanVelocityBpsPerSec?: number | null;
  vpin?: number | null;
  kylesLambda?: number | null;
  kylesLambdaR2?: number | null;
  tradeImbalance?: number | null;
  hftOrderFlowAlpha?: number | null;
  recentTrades: readonly QueueTradeTick[];
  lastBookQuoteMs: number;
  nowMs?: number;
}): { active: boolean; entered: boolean; deniedFokForSlug: string | null; filledSide?: string | null } {
  const pending = _pendingDryRunMaker;
  if (!pending) return { active: false, entered: false, deniedFokForSlug: null };

  const now = params.nowMs ?? Date.now();
  const clearPending = () => {
    pending.deps.setPendingCost(0);
    _pendingDryRunMaker = null;
  };

  if (params.marketSlug !== pending.marketSlug || params.timeLeftMin == null || params.timeLeftMin < 0.5) {
    log.info(`[DRY RUN] MAKER cleared (${params.marketSlug !== pending.marketSlug ? 'market_switch' : 'too_close_to_expiry'})`);
    clearPending();
    return { active: false, entered: false, deniedFokForSlug: null };
  }

  const { order } = pending;
  const secsLeft = params.timeLeftMin * 60;
  const adversePull = shouldCancelTwapAdverse({
    twapProbUp: params.twapProbUp,
    side: order.side,
    limitPrice: order.targetPrice,
    secsLeft,
  });
  const toxicPull = shouldCancelToxicFlow({
    side: order.side,
    leadLagDirection: params.leadLagDirection ?? null,
    kalmanVelocityUsdPerSec: params.kalmanVelocityUsdPerSec ?? null,
    kalmanVelocityBpsPerSec: params.kalmanVelocityBpsPerSec ?? null,
    vpin: params.vpin ?? null,
    kylesLambda: params.kylesLambda ?? null,
    kylesLambdaR2: params.kylesLambdaR2 ?? null,
    tradeImbalance: params.tradeImbalance ?? null,
    hftOrderFlowAlpha: params.hftOrderFlowAlpha ?? null,
  });
  const mlFlip = Boolean(
    params.mlResult?.available &&
    params.mlResult.mlSide &&
    params.mlResult.mlSide !== order.side &&
    (params.mlResult.mlConfidence ?? 0) >= 0.85
  );
  if (adversePull.cancel || toxicPull.cancel || mlFlip) {
    const reason = adversePull.cancel
      ? adversePull.reason
      : toxicPull.cancel
        ? toxicPull.reason
        : `ml_flip_${params.mlResult.mlSide}_${((params.mlResult.mlConfidence ?? 0) * 100).toFixed(0)}%`;
    log.info(`[DRY RUN] MAKER pulled (${reason}) — no FOK chase`);
    clearCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug: pending.marketSlug });
    clearPending();
    return { active: false, entered: false, deniedFokForSlug: pending.marketSlug };
  }

  const betBook = order.side === 'UP' ? params.orderbookUp : params.orderbookDown;
  stepQueueOrder({
    order,
    trades: params.recentTrades ?? [],
    lastBookQuoteMs: params.lastBookQuoteMs ?? 0,
    nowMs: now,
    maxBookStaleMs: CLOB_QUIET_MS,
    allowComplementaryBuys: true,
    currentBestAsk: betBook?.bestAsk ?? null,
  });

  if (order.status === 'FILLED') {
    _pendingDryRunMaker = null;
    const fillElapsedSec = ((order.filledAtMs ?? now) - order.placedAtMs) / 1000;
    pending.entryData.queueRemainingAtFill = order.queueAhead;
    pending.entryData.timeToFillMs = Math.max(0, (order.filledAtMs ?? now) - order.placedAtMs);
    log.info(
      `[DRY RUN] MAKER queue FILLED ${order.side}: ${pending.shares} @ $${order.targetPrice.toFixed(3)} ` +
      `in ${fillElapsedSec.toFixed(1)}s (initialAhead=${order.initialQueueAhead.toFixed(1)})`
    );
    commitDryRunFill({
      ...pending,
      betSide: order.side,
      dryFillPrice: order.targetPrice,
      quotePrice: pending.placedQuotePrice,
      fillModel: 'maker_join',
      isMakerFill: true,
      lastPrice: params.lastPrice ?? pending.lastPrice,
      settlePrice: params.settlePrice ?? pending.settlePrice ?? null,
      priceToBeat: params.priceToBeat ?? pending.priceToBeat,
      regimeInfo: params.regimeInfo ?? pending.regimeInfo,
      mlResult: pending.mlResult ?? params.mlResult,
      fillMlConfidence: params.mlResult?.available ? params.mlResult.mlConfidence : null,
      timeToFillMs: Math.max(0, (order.filledAtMs ?? now) - order.placedAtMs),
      timeLeftMin: params.timeLeftMin,
    });
    return { active: false, entered: true, deniedFokForSlug: null, filledSide: order.side };
  }

  if (order.status === 'STALE_CANCELLED') {
    log.info(`[DRY RUN] MAKER cancelled (stale_book >${(CLOB_QUIET_MS / 1000).toFixed(0)}s) — no FOK chase`);
    clearPending();
    return { active: false, entered: false, deniedFokForSlug: pending.marketSlug };
  }

  if (now - order.placedAtMs >= pending.maxUnfilledMs) {
    _pendingDryRunMaker = null;
    const limCfg = getEffectiveLimitOrderConfig();
    const currentAsk = betBook?.bestAsk ?? (order.side === 'UP' ? params.marketUp : params.marketDown);
    const currentSideProb = order.side === 'UP' ? params.ensembleUp : params.ensembleDown;
    const currentMlConf = params.mlResult?.available ? params.mlResult.mlConfidence : null;
    const fokGate = shouldAllowFokFallback({
      cancelReason: 'unfilled_timeout',
      sideProb: currentSideProb,
      ask: currentAsk,
      minEdge: limCfg.fokFallbackMinEdge ?? 0.05,
      mlConfidence: currentMlConf,
      minMlConfidence: limCfg.fokFallbackMinMlConf ?? 0.32,
    });
    const runCheck = isAskRunaway(order.side, pending.placedQuotePrice, params.orderbookUp, params.orderbookDown);
    const askLiqShares = betBook?.askLiquidity;
    const askEmpty = betBook?.bestAsk === null;
    const liqOk = !askEmpty && !(Number.isFinite(askLiqShares) && askLiqShares >= 0 && pending.shares > askLiqShares);
    const invCheck = currentAsk != null
      ? checkEntryInvariants({
          side: order.side,
          entryPrice: currentAsk,
          sideBook: betBook,
          marketUp: params.marketUp,
          marketDown: params.marketDown,
        })
      : { ok: false as const, code: 'invalid_price' as const, reason: 'missing ask price' };

    if (fokGate.allow && !runCheck.runaway && liqOk && invCheck.ok && currentAsk != null && currentAsk > 0.01 && currentAsk < 0.99) {
      const fallbackSpread = betBook ? (betBook.spread ?? null) : (params.orderbookUp?.spread ?? null);
      const fokPx = fokBuyPrice(currentAsk, fallbackSpread);
      pending.entryData.queueRemainingAtTimeout = order.queueAhead;
      pending.entryData.timeToFillMs = now - order.placedAtMs;
      log.info(
        `[DRY RUN] MAKER queue timeout (${(pending.maxUnfilledMs / 1000).toFixed(0)}s, ` +
        `aheadLeft=${order.queueAhead.toFixed(1)}) → FOK fallback (${fokGate.reason}) @ $${fokPx.toFixed(3)}`
      );
      commitDryRunFill({
        ...pending,
        betSide: order.side,
        dryFillPrice: fokPx,
        quotePrice: currentAsk,
        fillModel: 'fok_after_maker_miss',
        isMakerFill: false,
        lastPrice: params.lastPrice ?? pending.lastPrice,
        settlePrice: params.settlePrice ?? pending.settlePrice ?? null,
        priceToBeat: params.priceToBeat ?? pending.priceToBeat,
        regimeInfo: params.regimeInfo ?? pending.regimeInfo,
        mlResult: params.mlResult ?? pending.mlResult,
        timeLeftMin: params.timeLeftMin,
      });
      return { active: false, entered: true, deniedFokForSlug: null, filledSide: order.side };
    }

    const denyWhy = !fokGate.allow
      ? fokGate.reason
      : runCheck.runaway
        ? `runaway_ask_${Number(runCheck.liveAsk).toFixed(3)}`
        : !liqOk
          ? (askEmpty ? 'empty_ask' : `thin_ask_${Number(askLiqShares).toFixed(0)}`)
          : !invCheck.ok
            ? `invariant_${invCheck.code}`
            : 'invalid_ask';
    log.info(`[DRY RUN] MAKER queue timeout + FOK blocked (${denyWhy}) — skip`);
    pending.deps.setPendingCost(0);
    return { active: false, entered: false, deniedFokForSlug: pending.marketSlug };
  }

  return { active: true, entered: false, deniedFokForSlug: null };
}

/**
 * Execute arbitrage trade (buy UP + DOWN for riskless profit).
 *
 * @param {Object} params
 * @param {Object} params.arb - Arbitrage detection result
 * @param {Object} params.poly - Polymarket snapshot (for token IDs)
 * @param {string} params.marketSlug - Current market slug
 * @param {string|null} params.currentConditionId - Oracle condition ID
 * @param {Object} params.regimeInfo - Current regime
 * @param {Object} params.rec - Decision recommendation
 * @param {Object} params.priceToBeat - { slug, value }
 * @param {number} params.lastPrice - Current BTC price
 * @param {Object|null} [params.orderbookUp] - Orderbook for UP token { bestAsk, askLiquidity, ... }
 * @param {Object|null} [params.orderbookDown] - Orderbook for DOWN token
 * @param {boolean} params.dryRun - Whether in dry-run mode
 * @param {Object} deps - Dependencies (functions)
 */
export async function executeArbitrage({
  arb, poly, marketSlug, currentConditionId, regimeInfo, rec, priceToBeat, lastPrice,
  orderbookUp, orderbookDown, dryRun,
}, deps) {
  const arbBudget = deps.getAvailableBankroll() * 0.05; // Audit fix C1: 10→5% — arb is 2 legs, 5% total = Kelly max per trade

  // Cap arb size to available orderbook liquidity at the target price.
  // Without this, we'd try to fill more shares than what's available at the ask,
  // causing FOK rejection or worse price fills.
  const upAskLiq = orderbookUp?.askLiquidity ?? Infinity;
  const downAskLiq = orderbookDown?.askLiquidity ?? Infinity;
  const minAskLiq = Math.min(upAskLiq, downAskLiq);

  const budgetShares = Math.floor(arbBudget / arb.totalCost);
  const liqShares = Number.isFinite(minAskLiq) && minAskLiq >= 0
    ? Math.floor(minAskLiq) // askLiquidity sums book `size` over the top 5 levels — SHARES, not dollars
    : budgetShares;
  const arbShares = Math.min(budgetShares, liqShares);

  if (liqShares < budgetShares && Number.isFinite(minAskLiq)) {
    log.info(`ARB size capped by liquidity: ${budgetShares} → ${arbShares} shares (ask liq: UP=$${upAskLiq.toFixed(0)} DOWN=$${downAskLiq.toFixed(0)})`);
  }

  const estCost = Math.round(arbShares * arb.totalCost * 100) / 100;

  if (arbShares <= 0) return;

  if (dryRun) {
    log.info(
      `[DRY RUN] ARB: Would BUY ${arbShares} UP@${arb.askUp.toFixed(3)} + ${arbShares} DOWN@${arb.askDown.toFixed(3)} | ` +
      `Cost: $${estCost.toFixed(2)} | Net profit: $${(arbShares * arb.netProfit).toFixed(2)} (${arb.profitPct.toFixed(1)}%)`
    );
    return;
  }

  // Reserve capital before arb attempt
  deps.setPendingCost(estCost);
  try {
    // Leg 1: Buy UP (FOK with slippage to prevent rejection on tiny price moves)
    const upResult = await deps.placeBuyOrder({
      tokenId: poly.tokens.upTokenId,
      price: fokBuyPrice(arb.askUp, orderbookUp?.spread), // M1: pass spread for proportional slippage
      size: arbShares,
    });
    const upFillCost = parseClobAmount(upResult?.makingAmount, arbShares * arb.askUp);
    const upOrderId = upResult?.orderId ?? null;

    // Leg 2: Buy DOWN
    let arbLeg2Failed = false;
    try {
      const downResult = await deps.placeBuyOrder({
        tokenId: poly.tokens.downTokenId,
        price: fokBuyPrice(arb.askDown, orderbookDown?.spread), // M1: pass spread for proportional slippage
        size: arbShares,
      });
      const downFillCost = parseClobAmount(downResult?.makingAmount, arbShares * arb.askDown);
      const downOrderId = downResult?.orderId ?? null;

      // Both legs succeeded — record arb with actual fill costs
      deps.setPendingCost(0);
      // H2 FIX: Track order placements BEFORE recording arb position.
      // If recordArbTrade throws (e.g. bankroll guard), orders are still tracked.
      // H9 FIX: Check amount > 0 not just truthy (CLOB could return "0")
      const upConfirmed = parseClobAmount(upResult?.makingAmount, 0) > 0 || parseClobAmount(upResult?.takingAmount, 0) > 0;
      const downConfirmed = parseClobAmount(downResult?.makingAmount, 0) > 0 || parseClobAmount(downResult?.takingAmount, 0) > 0;
      if (upOrderId) deps.trackOrderPlacement(upOrderId, { tokenId: poly.tokens.upTokenId, price: arb.askUp, size: arbShares, side: 'ARB_UP', confirmed: upConfirmed });
      if (downOrderId) deps.trackOrderPlacement(downOrderId, { tokenId: poly.tokens.downTokenId, price: arb.askDown, size: arbShares, side: 'ARB_DOWN', confirmed: downConfirmed });
      try {
        deps.recordArbTrade({
          upCost: upFillCost,
          downCost: downFillCost,
          shares: arbShares,
          marketSlug,
          orderId: upOrderId,
          conditionId: currentConditionId ?? poly?.market?.conditionId ?? poly?.market?.condition_id ?? null,
        });
        deps.recordTradeForMarket(marketSlug);
        deps.recordTradeTimestamp?.(); // H7: hourly trade frequency tracking
        // RC3 Fix (ARB): ERC-1155 approval for both token sides after ARB BUY
        if (deps.updateConditionalApproval) {
          deps.updateConditionalApproval(poly.tokens.upTokenId).catch(e => log.debug(`ARB UP approval: ${e.message}`));
          deps.updateConditionalApproval(poly.tokens.downTokenId).catch(e => log.debug(`ARB DOWN approval: ${e.message}`));
        }
      } catch (recErr) {
        log.error(`Arb recording failed (trades placed but not tracked): ${recErr.message}`);
      }
    } catch (downErr) {
      // ONE-LEGGED: Only UP bought, DOWN failed.
      // Audit fix C9: Attempt to UNWIND leg 1 instead of holding unvalidated directional exposure.
      // The UP position was entered without any signal validation (edge, ML, stability gates).
      arbLeg2Failed = true;
      // C4 FIX: Don't clear pendingCost here — clear AFTER unwind succeeds or fallback completes.
      // Previously: cleared immediately → concurrent trade could enter during unwind attempt.
      log.error(`ARB leg 2 (DOWN) failed: ${downErr.message} — attempting to unwind leg 1 (UP)`);

      let unwindSucceeded = false;
      try {
        // Try to sell the UP tokens back at a slight discount
        const unwindResult = await deps.placeSellOrder?.({
          tokenId: poly.tokens.upTokenId,
          price: Math.max(0.01, Math.round((arb.askUp - 0.02) * 1000) / 1000), // 2 cent discount for fast fill
          size: arbShares,
        });
        if (unwindResult) {
          unwindSucceeded = true;
          deps.setPendingCost(0); // C4: Clear only after unwind succeeds
          const recovered = parseClobAmount(unwindResult?.takingAmount, arbShares * (arb.askUp - 0.02));
          log.info(`ARB leg 1 unwound: recovered $${(recovered || 0).toFixed(2)} of $${upFillCost.toFixed(2)}`);
        }
      } catch (unwindErr) {
        log.warn(`ARB leg 1 unwind failed: ${unwindErr.message} — falling back to directional position`);
      }

      if (!unwindSucceeded) {
        deps.setPendingCost(0); // C4: Clear now that we're committing to fallback
        // Fallback: record as directional position (legacy behavior)
        const actualPrice = upFillCost / arbShares;
        deps.recordTrade({
          side: 'UP',
          tokenId: poly.tokens.upTokenId,
          conditionId: currentConditionId ?? poly?.market?.conditionId ?? poly?.market?.condition_id ?? null,
          price: actualPrice,
          size: arbShares,
          marketSlug,
          orderId: upOrderId,
          actualCost: upFillCost,
        });
        deps.setEntryRegime(regimeInfo?.regime ?? 'moderate');
        deps.recordTradeForMarket(marketSlug);
        if (upOrderId) deps.trackOrderPlacement(upOrderId, { tokenId: poly.tokens.upTokenId, price: arb.askUp, size: arbShares, side: 'UP', confirmed: !!(upResult?.makingAmount || upResult?.takingAmount) });
        deps.captureEntrySnapshot({
          side: 'UP', tokenPrice: arb.askUp, btcPrice: lastPrice,
          priceToBeat: priceToBeat.value, marketSlug,
          cost: upFillCost, size: arbShares,
          confidence: 'ARB_ONE_LEG', phase: rec?.phase, reason: 'arb_leg2_failed_unwind_failed',
          timeLeftMin: null, session: getSessionName(),
        });
        // RC3 Fix (ARB one-leg): ERC-1155 approval for fallback directional position
        if (deps.updateConditionalApproval) {
          deps.updateConditionalApproval(poly.tokens.upTokenId).catch(e => log.debug(`ARB one-leg approval: ${e.message}`));
        }
        log.warn('One-legged arb: unwind failed — recorded as directional UP position');
      }
    }
  } catch (err) {
    deps.setPendingCost(0); // Release reservation on leg 1 failure
    log.error(`ARB leg 1 (UP) failed: ${err.message}`);
  }
}

/**
 * Execute directional trade (buy UP or DOWN based on signal).
 *
 * @param {Object} params - Signal data
 * @param {Object} deps - Dependencies (functions)
 * @returns {Promise<boolean>} Whether trade was executed
 */
export async function executeDirectionalTrade({
  rec, betSide, betMarketPrice, betEnsembleProb, betSizing, edge,
  ensembleUp, timeAware, mlResult, mlAgreesWithRules,
  regimeInfo, poly, marketSlug, currentConditionId, priceToBeat,
  lastPrice, timeLeftMin, dryRun,
  // Chainlink-based settlement estimate (engines/settlePrice.ts): what BTC is
  // compared with the price to beat by. Binance (lastPrice) sits ~$24 above it.
  settlePrice = null,
  // Signal stability
  signalConfirmCount, recentFlipCount,
  // Tilt
  tiltMarketsLeft, tiltMlConfMin,
  // Indicators for entry data
  rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
  bb, atr, stochRsi, emaCross, volDelta,
  consec, delta1m, delta3m, orderbookSignal, orderbookUp, orderbookDown,
  marketUp, marketDown, obFlow,
  // Smart money flow
  smartFlowSignal,
  // Monte Carlo simulation
  mcResult,
  // Microstructure anti-chop & anti-retrace metrics (GitHub openmarket v14 + trade-engine)
  pathEfficiency = null,
  peakUpGapRatio = null,
  peakDownGapRatio = null,
  realizedVolPct = null,
  leadLagImpulse = null,
  crossFeed = null,
  twapPhysicsZ = null,
  d1Shock = null,
}, deps) {
  const isD1ShockEntry = Boolean(d1Shock?.fire && d1Shock.side === betSide);
  // ── ML availability gate ──
  // Every ML gate in applyTradeFilters is skipped when the model is not loaded (mlConfidence
  // is null), so without this the bot would quietly trade on the rule engine alone — a rule
  // set that was only ever validated together with the model (its edge is where the model
  // and the market disagree). Rule-only trading needs an explicit opt-in.
  if (!mlResult?.available && process.env.ALLOW_RULE_ONLY_TRADING !== 'true') {
    log.warn('ML model unavailable — entry blocked (set ALLOW_RULE_ONLY_TRADING=true to trade on rules alone)');
    noteTapeStage('pre', ['ML unavailable']);
    return false;
  }

  const clobOutage = isClobOutageActive();
  if (clobOutage.active) {
    const remSec = Math.ceil(clobOutage.remainingMs / 1000);
    log.warn(`[ClobOutage] Holding entry — CLOB matching cooldown active (${clobOutage.reason}, ${remSec}s left)`);
    noteTapeStage('pre', [`CLOB outage: ${clobOutage.reason}`]);
    return false;
  }

  // ── Signal Confirmation Gate ──
  // Audit v2 H3: Edge-adaptive confirmation. High edge (≥15%) or high ML (≥80%) → fast entry.
  // Lead-lag 3s Binance impulse (openmarket) and R4 300s taker surge (Bwijn) also accelerate confirmation.
  const mlConf = mlResult.available ? mlResult.mlConfidence : null;
  const highEdge = edge.bestEdge != null && edge.bestEdge >= 0.15;
  const r4Surge =
    (volDelta?.r4Bullish === true && rec.side === 'UP') ||
    (volDelta?.r4Bearish === true && rec.side === 'DOWN');
  const leadLagFast =
    leadLagImpulse?.active === true &&
    leadLagImpulse.direction === rec.side &&
    edge.bestEdge != null &&
    edge.bestEdge >= 0.08;

  let requiredPolls = (mlConf != null && mlConf >= 0.80) ? 1
    : highEdge ? Math.max(1, Math.ceil(SIGNAL_CONFIRM_POLLS / 2))
    : SIGNAL_CONFIRM_POLLS;
  if (r4Surge) {
    requiredPolls = Math.min(requiredPolls, Math.max(1, Math.ceil(SIGNAL_CONFIRM_POLLS / 3)));
  }
  if (leadLagFast) {
    const lagPolls = Math.min(SIGNAL_CONFIRM_POLLS, Math.max(10, Math.ceil(SIGNAL_CONFIRM_POLLS / 12)));
    requiredPolls = Math.min(requiredPolls, lagPolls);
  }

  deps.updateConfirmation(rec.side);

  if (!isD1ShockEntry && !deps.isSignalStable(requiredPolls)) {
    const reasons = deps.getInstabilityReasons(requiredPolls);
    const unstableKey = `${marketSlug ?? ''}|${rec.side ?? ''}|${requiredPolls}|${reasons.map(r => r.replace(/^confirm\b.*/, 'confirm')).join('|')}`;
    [_lastUnstableLogAt, _lastUnstableKey] = logThrottled(
      `Signal unstable, holding: ${reasons.join(' | ')}`,
      unstableKey,
      _lastUnstableLogAt,
      _lastUnstableKey,
    );
    noteTapeStage('unstable', reasons);
    return false;
  }

  if (requiredPolls < SIGNAL_CONFIRM_POLLS) {
    const fastReason = (mlConf != null && mlConf >= 0.80)
      ? `ML conf ${(mlConf * 100).toFixed(0)}% ≥ 80%`
      : leadLagFast
        ? `3s lead-lag impulse ${leadLagImpulse.direction} (${leadLagImpulse.btcDelta3sPct.toFixed(3)}%)`
        : r4Surge
          ? `300s R4 taker surge (${((volDelta?.buyRatio300s ?? 0) * 100).toFixed(0)}%)`
          : `high edge ${((edge.bestEdge ?? 0) * 100).toFixed(0)}% ≥ 15%`;
    [_lastFastEntryLogAt, _lastFastEntryKey] = logThrottled(
      `Fast-entry: ${fastReason} → confirm ${requiredPolls}/${SIGNAL_CONFIRM_POLLS} polls`,
      `${marketSlug ?? ''}|${rec.side ?? ''}|${requiredPolls}|${fastReason.replace(/[+-]?\d+(?:\.\d+)?/g, '#')}`,
      _lastFastEntryLogAt,
      _lastFastEntryKey,
      10_000,
    );
  }

  // ── Tilt protection ──
  const effectiveMlConf = mlResult.available ? mlResult.mlConfidence : null;
  if (tiltMarketsLeft > 0 && effectiveMlConf != null && effectiveMlConf < tiltMlConfMin) {
    log.info(`Tilt protection active: ML conf ${(effectiveMlConf * 100).toFixed(0)}% < ${tiltMlConfMin * 100}% (${tiltMarketsLeft} markets left) — will raise threshold in filters`);
  }

  // ── Smart trade filters ──
  // Compute ET hour for blackout filter (DST-aware via Intl API)
  const etHour = parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }), 10);
  const sideBook = betSide === 'UP' ? orderbookUp : orderbookDown;
  const sideSpread = sideBook ? (sideBook.spread ?? null) : (orderbookUp?.spread ?? null);
  const jevForFilter = (() => {
    const d = getJevLatestForTape();
    return d && d.slug === marketSlug ? d : null;
  })();
  const jevConflictForFilter =
    jevForFilter && jevForFilter.direction !== 'NO_EDGE' && rec.side
      ? jevForFilter.direction !== rec.side
      : null;

  const filterResult = isD1ShockEntry
    ? { pass: true, reasons: ['d1_shock_fastpath'], sessionQuality: 1.0 }
    : deps.applyTradeFilters({
    mlConfidence: effectiveMlConf,
    mlAvailable: mlResult.available,
    mlSide: mlResult.available ? mlResult.mlSide : null,
    marketPrice: betMarketPrice,
    atrRatio: atr?.atrRatio ?? null,
    timeLeftMin,
    marketSlug,
    consecutiveLosses: deps.getConsecutiveLosses(),
    session: getSessionName(),
    btcPrice: settlePrice ?? lastPrice,
    priceToBeat: priceToBeat.value,
    tiltMlConfMin: tiltMarketsLeft > 0 ? tiltMlConfMin : null,
    bestEdge: edge.bestEdge,
    delta1m,
    signalSide: rec.side,
    regime: regimeInfo?.regime ?? 'moderate',
    etHour,
    spread: sideSpread,
    mlAccuracy: deps.getMLAccuracy?.() ?? null,
    buyRatio: volDelta?.buyRatio ?? null,
    buyRatio300s: volDelta?.buyRatio300s ?? null,
    ptbSource: priceToBeat?.source ?? null,
    pathEfficiency,
    peakGapRatio: rec.side === 'UP' ? peakUpGapRatio : rec.side === 'DOWN' ? peakDownGapRatio : null,
    orderbookImbalance: orderbookSignal?.imbalance ?? null,
    leadLagDirection: leadLagImpulse?.active ? leadLagImpulse.direction : null,
    binanceDistPct: crossFeed?.binanceDistPct ?? null,
    oracleDistPct: crossFeed?.oracleDistPct ?? null,
    twapPhysicsZ,
    rsiNow: rsiNow ?? null,
    stochK: stochRsi?.k ?? null,
    ruleSideProb:
      timeAware?.adjustedUp != null && Number.isFinite(timeAware.adjustedUp)
        ? (rec.side === 'UP' ? timeAware.adjustedUp : rec.side === 'DOWN' ? (1 - timeAware.adjustedUp) : null)
        : null,
    recentFlips: recentFlipCount ?? null,
    bbSqueeze: bb?.squeeze ?? null,
    hybridDeltaProb: mlResult?.hybridDeltaProb ?? null,
    baseMlProbUp: mlResult?.baseMlProbUp ?? null,
    jevConflict: jevConflictForFilter,
    realizedVolPct,
    sideBook: sideBook ? {
      bestBid: sideBook.bestBid ?? null,
      bestAsk: sideBook.bestAsk ?? null,
      bidSize: sideBook.bidSize ?? null,
      askSize: sideBook.askSize ?? null,
    } : null,
  });
  // Market tape decision trail: every reason, including the ones after the first.
  noteTapeFilters(filterResult.pass, filterResult.reasons);
  if (isD1ShockEntry) {
    log.info(
      `[D1Shock] Fast-path FOK ${betSide} @ ${(betMarketPrice * 100).toFixed(1)}c ` +
      `(netEdge=${((d1Shock?.edge ?? 0) * 100).toFixed(1)}%, P=${((betEnsembleProb ?? 0) * 100).toFixed(1)}%, underdog=${Boolean(d1Shock?.isUnderdog)})`,
    );
  }

  // Orderbook flow alignment check
  const flowAlign = deps.checkFlowAlignment(betSide);

  // Smart money flow gate: if early flow strongly disagrees, block the trade.
  // Only block when confidence is high (>0.5) and strength is strong (>0.4).
  // This prevents entering against the dominant early-market flow direction.
  if (!isD1ShockEntry && smartFlowSignal && smartFlowSignal.confidence > 0.5 && smartFlowSignal.strength > 0.4) {
    const flowAgrees = smartFlowSignal.agreesWithSide?.(betSide) ?? true;
    if (!flowAgrees && smartFlowSignal.window === 'EARLY') {
      log.info(`Smart flow gate blocked: ${betSide} vs early flow ${smartFlowSignal.direction} (str=${smartFlowSignal.strength} conf=${smartFlowSignal.confidence})`);
      return false;
    }
  }

  // ── Monte Carlo Simulation Gate ──
  // Independent P(UP) from GBM price paths. Block when MC strongly disagrees or tail risk elevated.
  if (!isD1ShockEntry && mcResult && BOT_CONFIG.monteCarlo.enabled) {
    const mcProbForSide = betSide === 'UP' ? mcResult.pUp : mcResult.pDown;
    const minAgree = BOT_CONFIG.monteCarlo.minAgreementProb;

    // Gate 1: MC direction disagreement (MC says <35% chance our side wins)
    if (mcProbForSide < minAgree) {
      log.info(`MC gate blocked: P(${betSide})=${(mcProbForSide * 100).toFixed(0)}% < ${(minAgree * 100).toFixed(0)}% min | BTC dist=${(mcResult.currentDistance * 100).toFixed(2)}%`);
      return false;
    }

    // Gate 2: Tail risk elevated (high probability of adverse extreme move)
    const adverseTailP = betSide === 'UP' ? mcResult.tailRisk.pBigDown : mcResult.tailRisk.pBigUp;
    if (adverseTailP > BOT_CONFIG.monteCarlo.maxTailRisk) {
      log.info(`MC tail risk blocked: P(adverse >0.5%)=${(adverseTailP * 100).toFixed(0)}% > ${(BOT_CONFIG.monteCarlo.maxTailRisk * 100).toFixed(0)}% | σ=${(mcResult.totalSigma * 100).toFixed(2)}%`);
      return false;
    }

    // Gate 3: token price diverges >15pp from MC fair value. No ML bypass.
    if (mcResult.priceEfficiency?.isNoisy && mcResult.priceEfficiency.absDivergence > 0.15) {
      log.info(`MC noise gate: token ${(mcResult.priceEfficiency.tokenPrice * 100).toFixed(0)}c vs MC fair ${(mcResult.priceEfficiency.mcFairValue * 100).toFixed(0)}c | div=${(mcResult.priceEfficiency.absDivergence * 100).toFixed(0)}pp`);
      return false;
    }
  }

  if (!filterResult.pass) {
    return false;
  }

  // Stage-2 Meta-Labeler veto gate (no-op in SHADOW or pre-promotion AUTO mode; blocks low P(WIN) once promoted to VETO)
  if (!isD1ShockEntry && mlResult.available && (betSide === 'UP' || betSide === 'DOWN') && betMarketPrice != null && Number.isFinite(betMarketPrice)) {
    const mlSideProb = betSide === 'UP' ? mlResult.mlProbUp : (1 - mlResult.mlProbUp);
    const metaBlock = checkMetaLabelerAdvisory({
      entryPrice: betMarketPrice,
      mlConfidence: mlResult.mlConfidence,
      rawMlEdge: Number.isFinite(mlSideProb) ? (mlSideProb - betMarketPrice) : 0,
      timeLeftMin: timeLeftMin ?? 7.5,
      regime: regimeInfo?.regime ?? null,
      side: betSide,
      phase: rec?.phase ?? null,
      hybridDeltaProb: typeof mlResult.hybridDeltaProb === 'number' ? mlResult.hybridDeltaProb : null,
      baseMlConf: typeof mlResult.baseMlProbUp === 'number' && Number.isFinite(mlResult.baseMlProbUp)
        ? Math.abs(mlResult.baseMlProbUp - 0.5) * 2
        : mlResult.mlConfidence,
      jevNetConvAligned: computeJevAlignedSignal(betSide, jevForFilter ? {
        netConviction: jevForFilter.netConviction,
        direction: jevForFilter.direction,
        confidence: jevForFilter.directionConfidence,
        conflict: jevConflictForFilter,
      } : null),
    }, marketSlug);
    if (metaBlock?.action === 'block') {
      log.info(`[MetaLabeler] VETO blocked ${betSide} @ ${(betMarketPrice * 100).toFixed(1)}c: ${metaBlock.reason}`);
      noteTapeStage('pre', ['meta_labeler_veto']);
      return false;
    }
  }

  // ── MetEngine smart money gate (F1: consensus, F2: insider, F3: conviction wallet) ──
  // Pre-filter: query when prob >= 0.65 (lowered from 0.75 — catches more signals while
  // still avoiding marginal noise). Cached 90s so cost stays ~$0.50-1.00/day.
  // BOOST → +10% bet size (smart money confirms our direction → Kelly says size up).
  // BLOCK → return false immediately (smart money strongly opposes our signal).
  const ME_MIN_PROB = 0.65;
  const ME_BOOST_MULTIPLIER = 1.10; // +10% bet when smart money agrees
  let meBoostActive = false;
  let meConsensusStrength = 0;
  let meInsiderScore = 0;
  if (deps.querySmartMoney && betEnsembleProb >= ME_MIN_PROB) {
    try {
      const meResult = await deps.querySmartMoney(currentConditionId, betSide);
      if (meResult.blocked) {
        log.info(`[MetEngine] Gate blocked: ${meResult.reason}`);
        notify('warn', `🧠 MetEngine BLOCKED ${escapeHtml(betSide)}: ${escapeHtml(meResult.reason)}`, { key: `me:block:${currentConditionId}` }).catch(e => log.debug(`Notify ME block: ${e.message}`));
        return false;
      }
      if (meResult.boost) {
        log.info(`[MetEngine] Insider boost: ${meResult.reason}`);
        meBoostActive = true;
        meConsensusStrength = meResult.consensusStrength ?? 0;
        meInsiderScore = meResult.insiderScore ?? 0;
      }
    } catch (_e) { /* never propagate — MetEngine errors must not kill the trade loop */ }
  }

  // Resolve fixed share sizing BEFORE validateTrade and Kelly share rounding:
  // when FIXED_SHARE_SIZE > 0 (e.g. 5 shares = ~$2.75), validation must see
  // the real fixed order cost rather than a sub-$0.50 Kelly dollar calculation
  // that would block (`Bet too small`) or floor to `0 shares` on smaller bankrolls.
  const fixedShareSize = envInt(process.env.FIXED_SHARE_SIZE, 0, 0, 100);
  const fixedShares = fixedShareSize > 0 ? Math.max(fixedShareSize, LIVE_MIN_SHARES) : 0;
  const fixedOrderCost = fixedShares > 0 ? Math.round(fixedShares * betMarketPrice * 100) / 100 : 0;
  const tradeCheckSizing = (fixedShares > 0 && betSizing?.shouldBet)
    ? { ...betSizing, betAmount: fixedOrderCost }
    : betSizing;

  const priceCheck = deps.validatePrice(betMarketPrice);
  const tradeCheck = deps.validateTrade({
    rec, betSizing: tradeCheckSizing, timeLeftMin,
    bankroll: deps.getBankroll(),
    availableBankroll: deps.getAvailableBankroll(),
    hasPosition: deps.hasOpenPosition(marketSlug),
  });

  if (!priceCheck.valid || !tradeCheck.valid) {
    log.info(`Trade blocked: ${!priceCheck.valid ? priceCheck.reason : tradeCheck.reason}`);
    return false;
  }

  const invCheck = checkEntryInvariants({
    side: betSide,
    entryPrice: betMarketPrice,
    sideBook,
    marketUp,
    marketDown,
    twapPhysicsZ,
    bestEdge: edge?.bestEdge ?? null,
  });
  if (!invCheck.ok) {
    log.warn(`[EntryInvariant] Blocked ${betSide} entry (${invCheck.code}): ${invCheck.reason}`);
    noteTapeStage('pre', [`invariant:${invCheck.code}`]);
    notify(
      'warn',
      entryAnomalyAlert({
        dryRun,
        code: invCheck.code,
        side: betSide,
        price: betMarketPrice,
        reason: invCheck.reason,
        btcPrice: settlePrice ?? lastPrice,
        priceToBeat: priceToBeat?.value ?? null,
        marketSlug,
      }),
      { key: `entry-invariant:${marketSlug}:${invCheck.code}` },
    ).catch(e => log.debug(`Notify entry invariant: ${e.message}`));
    return false;
  }

  // Cross-Asset Correlation Window Guard (Markowitz/Kelly Sigma^-1 * mu):
  // prevents 3x correlated wipeouts when BTC/ETH/SOL fire same-direction in the same 15m window.
  const corrGuard = checkCorrelatedWindowGuard({
    asset: process.env.ASSET || 'BTC',
    marketSlug,
    side: betSide as 'UP' | 'DOWN',
    mlConfidence: mlResult?.available ? mlResult.mlConfidence : null,
    netEdge: edge?.bestEdge ?? null,
    fixedShares,
  });
  if (!corrGuard.allow) {
    log.info(`[CrossAsset] Blocked ${betSide}: ${corrGuard.reason}`);
    noteTapeStage('pre', ['cross_asset_corr']);
    return false;
  }

  // Inductive Venn-Abers conservative lower-bound edge guard (Vovk et al., NeurIPS 2015; opt-in):
  // Once >=20 live calibrated samples exist, require conservative lower-bound P(win) >= market price.
  if (
    !isD1ShockEntry &&
    process.env.VENN_ABERS_EDGE_GUARD === 'true' &&
    mlResult?.available &&
    typeof mlResult.mlProbUp === 'number' &&
    Number.isFinite(mlResult.mlProbUp)
  ) {
    const va = getLiveVennAbersBounds(mlResult.mlProbUp);
    if (va) {
      const lowerWinProb = betSide === 'UP' ? va.p0 : (1 - va.p1);
      const minConsEdge = Number(process.env.VENN_ABERS_MIN_EDGE ?? 0);
      const consEdge = lowerWinProb - betMarketPrice;
      if (consEdge < minConsEdge) {
        log.info(
          `[VennAbers] Blocked ${betSide} @ ${(betMarketPrice * 100).toFixed(1)}c: ` +
          `lowerP=${(lowerWinProb * 100).toFixed(1)}% (width=${(va.width * 100).toFixed(1)}pp, n=${va.samples}) < ` +
          `min ${(betMarketPrice * 100 + minConsEdge * 100).toFixed(1)}%`,
        );
        noteTapeStage('pre', ['venn_abers_edge']);
        return false;
      }
    }
  }

  const tokenId = betSide === 'UP' ? poly.tokens.upTokenId : poly.tokens.downTokenId;
  let shares: number;
  if (fixedShares > 0) {
    shares = fixedShares;
    log.info(`Fixed share sizing active: ${shares} shares (floor ${LIVE_MIN_SHARES}; env FIXED_SHARE_SIZE=${fixedShareSize})`);
  } else {
    // Hard dollar cap from BOT_CONFIG (data shows ~$1.30 avg is most consistent)
    let effectiveBetAmount = betSizing.betAmount;

    // MetEngine BOOST: +10% bet when smart money confirms our direction.
    // Kelly Criterion rationale: when an independent high-quality signal agrees,
    // the edge is higher → optimal Kelly fraction increases proportionally.
    if (meBoostActive) {
      const boosted = Math.round(effectiveBetAmount * ME_BOOST_MULTIPLIER * 100) / 100;
      log.info(`[MetEngine] Bet boosted: $${effectiveBetAmount.toFixed(2)} → $${boosted.toFixed(2)} (smart money +${((ME_BOOST_MULTIPLIER - 1) * 100).toFixed(0)}%)`);
      effectiveBetAmount = boosted;
    }

    // Confidence-tiered Kelly cap — portfolio $100+: reduced for moderate risk.
    // LOW=1.5%, MEDIUM=2.5%, HIGH=3.5%, VERY_HIGH=4% of bankroll.
    const KELLY_CAP_BY_CONF = { VERY_HIGH: 0.04, HIGH: 0.035, MEDIUM: 0.025, LOW: 0.015 }; // Max 4% porto per entry
    const kellyCapPct = KELLY_CAP_BY_CONF[rec.confidence] ?? 0.03;
    const currentBankroll = deps.getBankroll();
    const kellyMaxBet = currentBankroll * kellyCapPct;
    if (currentBankroll >= 100 && effectiveBetAmount > kellyMaxBet && kellyMaxBet > 0) {
      log.info(`Kelly cap: $${effectiveBetAmount.toFixed(2)} → $${kellyMaxBet.toFixed(2)} (${(kellyCapPct * 100).toFixed(0)}% of $${currentBankroll.toFixed(0)}, conf=${rec.confidence})`);
      effectiveBetAmount = kellyMaxBet;
    }

    // C2 Audit fix: Session quality scaling (Kelly adjustment for session reliability).
    // Low-liquidity sessions (Asia/Off-hours) have wider spreads and less reliable signals.
    const sessionQuality = filterResult.sessionQuality ?? 1.0;
    if (sessionQuality < 1.0) {
      const sqScaled = Math.round(effectiveBetAmount * sessionQuality * 100) / 100;
      log.info(`Session quality: $${effectiveBetAmount.toFixed(2)} × ${sessionQuality} = $${sqScaled.toFixed(2)} (${getSessionName()})`);
      effectiveBetAmount = sqScaled;
    }

    // Solution D: Asymmetry-aware scaling — at higher entry prices, loss/win ratio worsens.
    // Binary option at price p: win payout = (1-p)/p of bet, loss = 100% of bet.
    // At 50c: symmetric. At 65c: loss 1.86× win. At 68c: loss 2.13× win.
    // Scale bet inversely: factor = max(0.60, 2 × (1 - price)).
    // 55c→0.90, 60c→0.80, 65c→0.70, 68c→0.64. Floor 0.60.
    // Equalizes dollar impact: smaller bets where losses are disproportionately large.
    const asymFactor = Math.max(0.85, Math.min(1.0, 2 * (1 - betMarketPrice))); // Audit v5 M2: 0.70→0.85 floor — Kelly already accounts for price asymmetry via b=(1/p-1), double-penalization was causing ~20-30% under-betting at 60-65¢
    if (asymFactor < 0.99) {
      const asymScaled = Math.round(effectiveBetAmount * asymFactor * 100) / 100;
      log.info(`Asymmetry adj: $${effectiveBetAmount.toFixed(2)} \u00d7 ${asymFactor.toFixed(2)} = $${asymScaled.toFixed(2)} (${(betMarketPrice * 100).toFixed(0)}c entry)`);
      effectiveBetAmount = asymScaled;
    }

    // Late Gamma Dampener (quant formula C-4): In the final 5 minutes, binary gamma diverges (|Γ| ~ 1/√T).
    // Dampen sizing proportional to √T_left to avoid catastrophic whipsaws.
    let gammaDamp = 1.0;
    if (timeLeftMin != null && timeLeftMin > 0 && timeLeftMin < 5) {
      gammaDamp = gammaSizingDampener(timeLeftMin);
      if (gammaDamp < 1.0) {
        const dampened = Math.round(effectiveBetAmount * gammaDamp * 100) / 100;
        log.info(`[QuantMath] Gamma dampener: $${effectiveBetAmount.toFixed(2)} \u00d7 ${gammaDamp.toFixed(2)} = $${dampened.toFixed(2)} (${timeLeftMin.toFixed(1)}m left)`);
        effectiveBetAmount = Math.max(0.50, dampened);
      }
    }

    // Baker & McHale (2013) parameter-uncertainty Kelly shrinkage: mu^2 / (mu^2 + sigma_p^2)
    // Uses Temporal Conformal adaptive sigma_p (Aich et al., arXiv:2507.05470) when >=12 live samples exist.
    if (process.env.BAKER_MCHALE_SIZING === 'true' && edge?.bestEdge != null) {
      const adaptiveSigma = getAdaptiveCalibrationSigma(0.06);
      const bmFactor = Math.max(0.45, bakerMcHaleShrink(edge.bestEdge, adaptiveSigma));
      if (bmFactor < 0.99) {
        const bmScaled = Math.round(effectiveBetAmount * bmFactor * 100) / 100;
        log.info(`[QuantMath] Baker-McHale shrink: $${effectiveBetAmount.toFixed(2)} × ${bmFactor.toFixed(2)} = $${bmScaled.toFixed(2)} (edge ${(edge.bestEdge * 100).toFixed(1)}%, σp=${(adaptiveSigma * 100).toFixed(1)}pp)`);
        effectiveBetAmount = Math.max(0.50, bmScaled);
      }
    }

    // Cross-asset correlation scaling when another bot is already in the same direction this window
    if (corrGuard.sizeMult < 1.0) {
      const corrScaled = Math.round(effectiveBetAmount * corrGuard.sizeMult * 100) / 100;
      log.info(`[CrossAsset] Correlated scaling (${corrGuard.peers.join('+')} same-side): $${effectiveBetAmount.toFixed(2)} × ${corrGuard.sizeMult.toFixed(2)} = $${corrScaled.toFixed(2)}`);
      effectiveBetAmount = Math.max(0.50, corrScaled);
    }

    // Risk of Ruin safety cap (quant formula 7.5): Ensure ruin probability <= 0.5%
    let rorCapActive = false;
    if (currentBankroll > 0) {
      const rorMaxBet = maxBetForRiskOfRuin(currentBankroll, 0.58, 0.005);
      if (rorMaxBet > 0 && effectiveBetAmount > rorMaxBet) {
        log.info(`[QuantMath] Risk of ruin cap (R<=0.5%): $${effectiveBetAmount.toFixed(2)} → $${rorMaxBet.toFixed(2)} (bankroll: $${currentBankroll.toFixed(2)})`);
        effectiveBetAmount = rorMaxBet;
        rorCapActive = true;
      }
    }

    // Scale max bet with bankroll — or enforce Step-Compounding tiers with peak-drawdown step-down.
    const bankrollForCap = deps.getBankroll?.() ?? 0;
    let stepCompSteppedDown = false;
    if (BOT_CONFIG.stepCompounding?.enabled) {
      const peakForCap = deps.getPeakBankroll?.() ?? bankrollForCap;
      const stepRes = computeStepCompoundingCap(bankrollForCap, peakForCap, BOT_CONFIG.stepCompounding);
      stepCompSteppedDown = stepRes.steppedDown;
      if (effectiveBetAmount > stepRes.capUsd) {
        log.info(
          `[StepComp] Tier ${stepRes.effectiveTier} cap: $${effectiveBetAmount.toFixed(2)} → $${stepRes.capUsd.toFixed(2)} ` +
          `(bankroll=$${bankrollForCap.toFixed(2)}, peak=$${peakForCap.toFixed(2)}, dd=${stepRes.drawdownPct.toFixed(1)}%${stepRes.steppedDown ? ', STEPPED DOWN' : ''})`,
        );
        effectiveBetAmount = stepRes.capUsd;
      }
    } else {
      const scaledMaxBet = Math.max(getEffectiveMaxBetAmountUsd(), bankrollForCap * kellyCapPct);
      if (scaledMaxBet > 0 && effectiveBetAmount > scaledMaxBet) {
        log.info(`Bet capped: $${effectiveBetAmount.toFixed(2)} → $${scaledMaxBet.toFixed(2)} (${bankrollForCap > 0 ? 'scaled' : 'fixed'} maxBet)`);
        effectiveBetAmount = scaledMaxBet;
      }
    }

    shares = Math.floor(effectiveBetAmount / betMarketPrice);

    // H9: Guard against 0 shares (e.g. betAmount < marketPrice)
    if (shares <= 0) {
      log.info(`Trade skipped: 0 shares (betAmount=$${betSizing.betAmount.toFixed(2)} / price=$${betMarketPrice.toFixed(3)})`);
      return false;
    }

    // FOK confidence-tier size floor (user request 2026-05-14):
    //   LOW=5 (CLOB minimum), MEDIUM=5, HIGH=6, VERY_HIGH=7.
    // Kelly often returns 2 shares for FOK — bump up to match confidence level
    // since v19 ML triggers FOK at higher confidence than LIMIT.
    // Safety: capped at 15% of bankroll (matches LIMIT's CLOB_MIN bump rule).
    const FOK_MIN_BY_CONF = {
      LOW:       envInt(process.env.FOK_MIN_SHARES_LOW,       5, 1, 50),
      MEDIUM:    envInt(process.env.FOK_MIN_SHARES_MEDIUM,    5, 1, 50),
      HIGH:      envInt(process.env.FOK_MIN_SHARES_HIGH,      6, 1, 50),
      VERY_HIGH: envInt(process.env.FOK_MIN_SHARES_VERY_HIGH, 7, 1, 50),
    };
    const minShares = stepCompSteppedDown ? LIVE_MIN_SHARES : (FOK_MIN_BY_CONF[rec.confidence] ?? 5);
    // Quant safety: do not inflate shares with FOK bump if gamma dampener is active (late phase) or RoR cap binds
    const allowBump = gammaDamp >= 1.0 && !rorCapActive;
    if (allowBump && shares < minShares) {
      const minCost = minShares * betMarketPrice;
      const bankrollCap = (deps.getBankroll?.() ?? 0) * 0.15;
      if (minCost <= bankrollCap || bankrollCap <= 0) {
        log.info(`FOK confidence-tier bump: ${shares}→${minShares} shares (conf=${rec.confidence}, cost=$${minCost.toFixed(2)} ≤ 15%×bankroll=$${bankrollCap.toFixed(2)})`);
        shares = minShares;
      } else {
        log.info(`FOK confidence-tier bump SKIPPED: ${minShares}×$${betMarketPrice.toFixed(3)}=$${minCost.toFixed(2)} > 15%×bankroll=$${bankrollCap.toFixed(2)} — keep ${shares}`);
      }
    }
  }

  // Flow alignment info for logging
  const flowTag = flowAlign.signal !== 'INSUFFICIENT_DATA'
    ? ` | Flow:${flowAlign.signal}${flowAlign.agrees ? '(agree)' : '(DISAGREE)'}`
    : '';
  const smartFlowTag = smartFlowSignal && smartFlowSignal.sampleCount >= 3
    ? ` | SmartFlow:${smartFlowSignal.direction}(${smartFlowSignal.strength})`
    : '';

  // Reserve bankroll — FINTECH: round to cents to prevent float drift in available bankroll
  const orderCost = Math.round(shares * betMarketPrice * 100) / 100;

  // Polymarket minimum order size: $1.00 USDC (makerAmount). Reject below this to avoid HTTP 400.
  const POLYMARKET_MIN_ORDER_USD = 1.00;
  if (orderCost < POLYMARKET_MIN_ORDER_USD) {
    log.info(`Trade skipped: orderCost $${orderCost.toFixed(2)} < $${POLYMARKET_MIN_ORDER_USD} Polymarket minimum`);
    return false;
  }

  deps.setPendingCost(orderCost);

  // Build entry snapshot data (shared by DRY_RUN + live paths)
  const session = getSessionName();
  const entryData: Record<string, any> = {
    gitCommit: RUNTIME_GIT_COMMIT,
    side: betSide, tokenPrice: betMarketPrice, btcPrice: lastPrice,
    priceToBeat: priceToBeat.value, marketSlug, cost: orderCost, size: shares,
    ptbSource: priceToBeat.source ?? null, settlePrice,
    liveBasisUsd: crossFeed?.liveBasisUsd ?? null,
    crossFeedSkewUsd: crossFeed?.crossFeedSkewUsd ?? null,
    binanceWindowOpen: crossFeed?.binanceWindowOpen ?? null,
    twapPhysicsZ: twapPhysicsZ ?? null,
    conditionId: currentConditionId, // lets the fallback verifier ask the CLOB oracle later
    confidence: rec.confidence, phase: rec.phase, reason: rec.reason,
    edgeUp: edge.edgeUp, edgeDown: edge.edgeDown, bestEdge: edge.bestEdge,
    ensembleUp, ruleUp: timeAware.adjustedUp,
    mlProbUp: mlResult.mlProbUp, mlConfidence: mlResult.mlConfidence,
    mlSide: mlResult.mlSide, mlAgreesWithRules,
    baseMlProbUp: mlResult.baseMlProbUp ?? null,
    hybridDeltaProb: mlResult.hybridDeltaProb ?? 0,
    hybridActive: Boolean(mlResult.hybridActive),
    hybridId: mlResult.hybridId ?? null,
    rsiNow, rsiSlope, macdHist: macd?.hist, macdLine: macd?.line,
    vwapDist, vwapSlope,
    bbPercentB: bb?.percentB, bbWidth: bb?.width, bbSqueeze: bb?.squeeze,
    atrPct: atr?.atrPct, atrRatio: atr?.atrRatio,
    stochK: stochRsi?.k, stochD: stochRsi?.d,
    emaCrossSignal: emaCross?.cross, emaDistPct: emaCross?.distancePct,
    volDeltaBuyRatio: volDelta?.buyRatio,
    haColor: consec.color, haCount: consec.count,
    delta1m, delta3m,
    regime: regimeInfo.regime, regimeConfidence: regimeInfo.confidence,
    marketUp, marketDown,
    orderbookImbalance: orderbookSignal?.imbalance, spread: sideSpread,
    timeLeftMin, session,
    betAmount: betSizing.betAmount, kellyFraction: betSizing.kellyFraction,
    riskLevel: betSizing.riskLevel, expectedValue: betSizing.expectedValue,
    signalConfirmCount, recentFlips: recentFlipCount,
    smartFlowDirection: smartFlowSignal?.direction ?? null,
    smartFlowStrength: smartFlowSignal?.strength ?? null,
    smartFlowWindow: smartFlowSignal?.window ?? null,
    meBoost: meBoostActive,
    expectedPrice: betMarketPrice,
    slippagePct: null,     // populated after fill for live orders
    avgSlippage: null,     // populated after fill for live orders
  };

  // JEV snapshot at the actual directional fill: lets the journal measure
  // conflicts between the final position and the advisor, not just reconstruct
  // call times after the fact.
  const jevForEntry = (() => {
    const d = getJevLatestForTape();
    return d && d.slug === marketSlug ? d : null;
  })();
  entryData.jevDirection = jevForEntry?.direction ?? null;
  entryData.jevConfidence = jevForEntry?.directionConfidence ?? null;
  entryData.jevNetConviction = jevForEntry?.netConviction ?? null;
  entryData.jevSettleUp = jevForEntry?.settleUpProbability ?? null;
  entryData.jevRegime = jevForEntry?.regime ?? null;
  entryData.jevCallTs = jevForEntry?.ts ?? null;
  entryData.jevConflict = jevForEntry && jevForEntry.direction !== 'NO_EDGE' ? jevForEntry.direction !== betSide : null;
  if (isD1ShockEntry) {
    entryData.d1Shock = true;
    entryData.d1ShockNetEdge = d1Shock?.edge ?? null;
    entryData.d1ShockUnderdog = Boolean(d1Shock?.isUnderdog);
  }

  if (dryRun) {
    // Simulate the fill and book it through the same hooks the live path uses.
    // Maker JOIN only when the live router would choose LIMIT (same elapsed /
    // ML / spread gates) — not merely because LIMIT_ORDER_ENABLED is on.
    const betBook = betSide === 'UP' ? orderbookUp : orderbookDown;
    const limCfg = getEffectiveLimitOrderConfig();
    const elapsedMin = timeLeftMin != null ? Math.max(0, 15 - timeLeftMin) : null;
    const directionalMakerDisabled = process.env.DISABLE_DIRECTIONAL_MAKER === 'true' || isD1ShockEntry;
    const liveRoute = (!directionalMakerDisabled && limCfg?.enabled && limCfg?.dryRunMakerSim !== false && elapsedMin != null)
      ? routeOrder({
        bestAsk: betBook?.bestAsk ?? betMarketPrice,
        mlConf: mlResult.available ? mlResult.mlConfidence : null,
        elapsedMin,
        delta1m,
        mlSide: betSide,
        regime: regimeInfo?.regime ?? 'moderate',
        spread: betBook?.spread ?? null,
        btcPrice: lastPrice ?? 0,
        atrPct: atr?.atrPct ?? null,
        atrRatio: atr?.atrRatio ?? null,
        netEdge: edge?.bestEdge ?? null,
      })
      : { route: 'FOK', reason: directionalMakerDisabled ? 'directional_maker_disabled' : 'maker_sim_off' };
    const makerSimOn = liveRoute.route === 'LIMIT';
    const joinPx = makerSimOn
      ? makerJoinPrice(betBook?.bestBid ?? null, betBook?.bestAsk ?? betMarketPrice, limCfg.minEntryPrice ?? 0.50)
      : null;
    const bookQuoteMs = typeof deps.getLastBookQuoteMs === 'function' ? deps.getLastBookQuoteMs() : 0;
    const bookQuoteAgeMs = bookQuoteMs > 0 ? Math.max(0, Date.now() - bookQuoteMs) : null;
    const queueShadow = estimateQueueFillFeasibility({
      initialBookSizeAtBid: betBook?.bidSize ?? 0,
      shares,
      spread: betBook?.spread ?? null,
      lastBookQuoteAgeMs: bookQuoteAgeMs,
    });
    entryData.queueAheadShares = queueShadow.queueAhead;
    entryData.queueBookAgeMs = bookQuoteAgeMs;
    entryData.queueBookFresh = queueShadow.bookFresh;
    entryData.queueExpectedPressure = queueShadow.expectedQueuePressure;

    // Queue simulator mode (DRY_RUN_QUEUE_SIM=true): maker JOIN rests on the FIFO queue
    // across polls, consumes live CLOB trade prints, rejects stale quotes, and runs timed
    // FOK fallback on delayed live quotes instead of drawing a deterministic 60% hash.
    const queueSimEnabled = process.env.DRY_RUN_QUEUE_SIM === 'true';
    if (queueSimEnabled && _pendingDryRunMaker != null) {
      deps.setPendingCost(0);
      return false;
    }

    if (queueSimEnabled && makerSimOn && joinPx != null) {
      if (!queueShadow.bookFresh) {
        log.info(`[DRY RUN] MAKER skipped (stale book ${bookQuoteAgeMs ?? '?'}ms > 500ms)`);
        deps.setPendingCost(0);
        return false;
      }
      const maxAttempts = limCfg.maxAttemptsPerMarket ?? 1;
      if (_dryRunMakerAttempts.slug === marketSlug && _dryRunMakerAttempts.count >= maxAttempts) {
        log.info(`[DRY RUN] MAKER skipped: maxAttempts (${maxAttempts}) reached for ${marketSlug}`);
        deps.setPendingCost(0);
        return false;
      }
      const qOrder = createQueueSimOrder({
        marketSlug,
        side: betSide === 'DOWN' ? 'DOWN' : 'UP',
        targetPrice: joinPx,
        shares,
        initialBookSizeAtBid: betBook?.bidSize ?? 0,
        nowMs: Date.now(),
        entryLatencyMs: envInt(process.env.DRY_RUN_QUEUE_LATENCY_MS, 120, 0, 2000),
      });
      deps.setPendingCost(Math.round(shares * joinPx * 100) / 100);
      if (_dryRunMakerAttempts.slug !== marketSlug) {
        _dryRunMakerAttempts = { slug: marketSlug, count: 1 };
      } else {
        _dryRunMakerAttempts.count += 1;
      }
      _pendingDryRunMaker = {
        order: qOrder,
        placedQuotePrice: betMarketPrice,
        shares,
        tokenId,
        currentConditionId,
        marketSlug,
        maxUnfilledMs: (limCfg.maxUnfilledSec ?? 45) * 1000,
        edge,
        rec,
        flowTag,
        smartFlowTag,
        betSizing,
        betEnsembleProb,
        lastPrice,
        settlePrice,
        priceToBeat,
        regimeInfo,
        mlResult,
        timeLeftMin,
        smartFlowSignal,
        entryData,
        deps,
      };
      log.info(
        `[DRY RUN] MAKER RESTING ${betSide}: ${shares} @ $${joinPx.toFixed(3)} ` +
        `(queueAhead=${qOrder.queueAhead.toFixed(1)}, age=${bookQuoteAgeMs ?? '?'}ms, wait<=${limCfg.maxUnfilledSec ?? 45}s)`
      );
      return false;
    }

    const strictQueueBlocked = queueSimEnabled && !queueShadow.bookFresh;
    const makerFilled = !strictQueueBlocked && joinPx != null && dryRunMakerWouldFill(marketSlug, limCfg.dryRunMakerFillRate ?? 0.60);

    let dryFillPrice;
    let fillModel;
    let isMakerFill = false;
    if (makerSimOn && makerFilled && joinPx != null) {
      dryFillPrice = joinPx;
      fillModel = 'maker_join';
      isMakerFill = true;
      log.info(
        `[DRY RUN] MAKER fill ${betSide}: ${shares} @ $${dryFillPrice.toFixed(3)} ` +
        `(JOIN; fee 0; route=${liveRoute.reason}; fillRate=${((limCfg.dryRunMakerFillRate ?? 0.60) * 100).toFixed(0)}% draw hit)`
      );
    } else if (makerSimOn && !makerFilled) {
      const ask = betBook?.bestAsk ?? betMarketPrice;
      const fokGate = shouldAllowFokFallback({
        cancelReason: 'unfilled_timeout',
        sideProb: betEnsembleProb,
        ask,
        minEdge: limCfg.fokFallbackMinEdge ?? 0.05,
        mlConfidence: mlResult?.available ? mlResult.mlConfidence : null,
        minMlConfidence: limCfg.fokFallbackMinMlConf ?? 0.32,
      });
      if (!fokGate.allow) {
        log.info(
          `[DRY RUN] MAKER unfilled + FOK blocked (${fokGate.reason}) — skip ` +
          `${betSide} @ ask $${Number(ask).toFixed(3)} | edge=${feeAdjustedEdge(betEnsembleProb, ask)}`
        );
        deps.setPendingCost(0);
        return false;
      }
      dryFillPrice = fokBuyPrice(betMarketPrice, sideSpread);
      fillModel = 'fok_after_maker_miss';
      log.info(`[DRY RUN] MAKER miss → FOK fallback (${fokGate.reason}) @ $${dryFillPrice.toFixed(3)}`);
    } else {
      // Price mirrors live FOK (same fokBuyPrice / spread input as the live path).
      dryFillPrice = fokBuyPrice(betMarketPrice, sideSpread);
      fillModel = 'fok_limit';
    }

    // FOK (and FOK fallback) is all-or-nothing against resting ask liquidity and runaway asks.
    if (fillModel !== 'maker_join') {
      const runCheck = isAskRunaway(betSide, betMarketPrice, orderbookUp, orderbookDown);
      if (runCheck.runaway) {
        log.info(
          `[DRY RUN] FOK aborted (2c haircut): live ask $${Number(runCheck.liveAsk).toFixed(3)} > ` +
          `quote $${betMarketPrice.toFixed(3)} + $${runCheck.maxAllowed.toFixed(2)}`
        );
        deps.setPendingCost(0);
        return false;
      }
      const askEmpty = betBook?.bestAsk === null;
      const askLiqShares = betBook?.askLiquidity;
      const thinAsk = Number.isFinite(askLiqShares) && askLiqShares >= 0 && shares > askLiqShares;
      if (askEmpty || thinAsk) {
        log.info(
          `[DRY RUN] FOK rejected: ${shares} ${betSide} shares @ $${dryFillPrice.toFixed(3)} ` +
          `${askEmpty ? '(empty ask — no sellers on book)' : `> ${Number(askLiqShares).toFixed(0)} shares resting on the ask`} — a live FOK would not fill`
        );
        deps.setPendingCost(0);
        return false;
      }
      const l2Check = evaluateL2AskSlippage({
        topAsks: betBook?.topAsks,
        shares,
        maxSlippage: (BOT_CONFIG as { maxExpectedL2Slippage?: number })?.maxExpectedL2Slippage ?? 0.01,
        modelProb: betEnsembleProb,
        minNetEdge: null,
      });
      entryData.expectedVwapAsk = l2Check.vwapAsk;
      entryData.expectedSlippageCents = l2Check.vwapAsk != null ? Math.round(l2Check.expectedSlippage * 10000) / 100 : null;
      if (!l2Check.ok) {
        log.info(
          `[DRY RUN] FOK aborted (L2 ${l2Check.reason}): ${shares} ${betSide} shares, ` +
          `best=$${Number(l2Check.bestAsk ?? betMarketPrice).toFixed(3)}, ` +
          `vwap=${l2Check.vwapAsk != null ? `$${l2Check.vwapAsk.toFixed(3)}` : 'thin'} (+${(l2Check.expectedSlippage * 100).toFixed(2)}c)`
        );
        deps.setPendingCost(0);
        return false;
      }
    }

    return commitDryRunFill({
      betSide,
      tokenId,
      currentConditionId,
      marketSlug,
      shares,
      dryFillPrice,
      quotePrice: betMarketPrice,
      fillModel,
      isMakerFill,
      edge,
      rec,
      flowTag,
      smartFlowTag,
      betSizing,
      betEnsembleProb,
      lastPrice,
      settlePrice,
      priceToBeat,
      regimeInfo,
      mlResult,
      timeLeftMin,
      smartFlowSignal,
      entryData,
      deps,
    });
  }

  // ── Live order (FOK with slippage + 2c runaway ask guard) ──
  const liveRunCheck = isAskRunaway(betSide, betMarketPrice, orderbookUp, orderbookDown);
  if (liveRunCheck.runaway) {
    log.info(
      `[Execution] Live FOK aborted (2c haircut): live ask $${Number(liveRunCheck.liveAsk).toFixed(3)} > ` +
      `quote $${betMarketPrice.toFixed(3)} + $${liveRunCheck.maxAllowed.toFixed(2)}`
    );
    deps.setPendingCost(0);
    return false;
  }
  const liveAskEmpty = sideBook?.bestAsk === null || sideBook?.askLiquidity === 0;
  if (liveAskEmpty) {
    log.info(`[Execution] Live FOK aborted: ${betSide} ask side empty (no sellers resting on book)`);
    deps.setPendingCost(0);
    return false;
  }
  const liveL2Check = evaluateL2AskSlippage({
    topAsks: sideBook?.topAsks,
    shares,
    maxSlippage: (BOT_CONFIG as { maxExpectedL2Slippage?: number })?.maxExpectedL2Slippage ?? 0.01,
    modelProb: betEnsembleProb,
    minNetEdge: null,
  });
  entryData.expectedVwapAsk = liveL2Check.vwapAsk;
  entryData.expectedSlippageCents = liveL2Check.vwapAsk != null ? Math.round(liveL2Check.expectedSlippage * 10000) / 100 : null;
  if (!liveL2Check.ok) {
    log.info(
      `[Execution] Live FOK aborted (L2 ${liveL2Check.reason}): ${shares} ${betSide} shares, ` +
      `best=$${Number(liveL2Check.bestAsk ?? betMarketPrice).toFixed(3)}, ` +
      `vwap=${liveL2Check.vwapAsk != null ? `$${liveL2Check.vwapAsk.toFixed(3)}` : 'thin'} (+${(liveL2Check.expectedSlippage * 100).toFixed(2)}c)`
    );
    deps.setPendingCost(0);
    return false;
  }

  try {
    const orderResult = await deps.placeBuyOrder({
      tokenId,
      price: fokBuyPrice(betMarketPrice, sideSpread),
      size: shares,
    });
    const orderId = orderResult?.orderId ?? orderResult?.orderID ?? orderResult?.id ?? null;

    // C5 FIX: Parse fill data with strict validation. If CLOB returns no fill data,
    // mark fill as unconfirmed so fill tracker will verify via getOpenOrders/trade history.
    const fillCost = parseClobAmount(orderResult?.makingAmount, null);
    const fillShares = parseClobAmount(orderResult?.takingAmount, null);
    const clipOk = fillShares == null || fillShares <= 0 || isFillSizeWithinClip(fillShares, shares);
    if (!clipOk) {
      log.error(`[GuardHalt] Order ${orderId ?? 'unknown'}: CLOB takingAmount ${fillShares} > submitted clip ${shares} — ignoring bloated fill size and deferring to fill tracker`);
    }
    const hasFillData = clipOk && ((fillCost != null && fillCost > 0) || (fillShares != null && fillShares > 0));
    if (!hasFillData) {
      log.warn(`Order ${orderId ?? 'unknown'}: no fill data in CLOB response — position will remain unconfirmed until fill tracker verifies (cost=$${(shares * betMarketPrice).toFixed(2)}, shares=${shares})`);
    }
    const actualSize = (clipOk && fillShares != null && fillShares > 0) ? fillShares : shares;
    const actualPrice = (clipOk && fillCost != null && fillCost > 0 && actualSize > 0) ? fillCost / actualSize : betMarketPrice;
    const actualCost = (clipOk && fillCost != null && fillCost > 0) ? fillCost : null;

    // Execution quality tracking
    const slippagePct = betMarketPrice > 0
      ? ((actualPrice - betMarketPrice) / betMarketPrice) * 100
      : 0;
    recordSlippage(slippagePct);

    deps.setPendingCost(0);
    // H2/H9 FIX: Track order BEFORE recording trade (same pattern as arb fix above)
    // H9 FIX: Use parseClobAmount > 0 for fill confirmation (not just truthy)
    const fillConfirmed = clipOk && (parseClobAmount(orderResult?.makingAmount, 0) > 0 || parseClobAmount(orderResult?.takingAmount, 0) > 0);
    if (orderId) {
      deps.trackOrderPlacement(orderId, { tokenId, price: actualPrice, size: actualSize, side: betSide, confirmed: fillConfirmed, midPrice: betMarketPrice });
    }
    deps.recordTrade({
      side: betSide, tokenId,
      conditionId: currentConditionId,
      price: actualPrice, size: actualSize,
      marketSlug, orderId, actualCost,
    });
    deps.setEntryRegime(regimeInfo?.regime ?? 'moderate');
    deps.recordTradeForMarket(marketSlug);
    deps.recordTradeTimestamp?.(); // H7: hourly trade frequency tracking
    recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug, side: betSide as 'UP' | 'DOWN' });
    // Populate execution quality fields before snapshot
    entryData.actualPrice = actualPrice;
    entryData.slippagePct = slippagePct;
    entryData.avgSlippage = getAvgSlippage();
    deps.captureEntrySnapshot(entryData);
    // RC3 Fix: ensure ERC-1155 setApprovalForAll is set for this token immediately after BUY
    // Prevents "not enough balance/allowance" errors on subsequent SELL (cut-loss) orders
    if (deps.updateConditionalApproval) {
      deps.updateConditionalApproval(tokenId).catch(err => log.debug(`Conditional approval (post-buy): ${err.message}`));
    }
    // Record prediction for accuracy tracking
    try {
      deps.recordPrediction({
        side: betSide, modelProb: betEnsembleProb,
        marketPrice: betMarketPrice, btcPrice: lastPrice,
        priceToBeat: priceToBeat.value, marketSlug,
        regime: regimeInfo.regime,
        mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
        mlSide: mlResult.available ? mlResult.mlSide : null,
      });
    } catch (feedbackErr) { log.debug(`Feedback error: ${feedbackErr.message}`); }
    if (deps.notifyTrade) {
      const cost = actualCost ?? (actualPrice * actualSize);
      if (meBoostActive) {
        // Rich MetEngine aligned notification
        const sideArrow = betSide === 'UP' ? '↑' : '↓';
        const timeText = timeLeftMin != null
          ? timeLeftMin < 1 ? `${Math.round(timeLeftMin * 60)}s` : `${timeLeftMin.toFixed(1)}m`
          : '-';
        const mlStr = mlResult.available ? `${(mlResult.mlConfidence * 100).toFixed(0)}%` : 'off';
        const marketUrl = `https://polymarket.com/event/${encodeURIComponent(marketSlug)}`;
        const btcLine = formatEntryBtcLine(settlePrice ?? lastPrice, priceToBeat?.value ?? null);
        notify('info', [
          `🧠 MetEngine + Bot ALIGNED!`,
          `${sideArrow} ${betSide} | $${cost.toFixed(2)} (smart money boost +${((ME_BOOST_MULTIPLIER - 1) * 100).toFixed(0)}%)`,
          ``,
          `Smart: ${betSide} ${(meConsensusStrength * 100).toFixed(0)}%${meInsiderScore > 0 ? ` | topInsider=${meInsiderScore}` : ''}`,
          ...(btcLine ? [btcLine] : []),
          `🎟 Token: ${(actualPrice * 100).toFixed(1)}c`,
          `📐 Edge: ${((edge.bestEdge ?? 0) * 100).toFixed(1)}% | 🤖 ML: ${mlStr}`,
          `⏱ Market ends in ${timeText}`,
          `<a href="${marketUrl}">View Market</a>`,
        ].join('\n'), { key: `me:align:${currentConditionId}` }).catch(e => log.debug(`Notify ME align: ${e.message}`));
      } else {
        const bankrollNow = deps.getBankroll();
        dispatchEntryTradeAlert(marketSlug, deps.notifyTrade, (jevTag) => tradeEntryAlert({
          dryRun: false, side: betSide, price: actualPrice, shares: actualSize, cost,
          btcPrice: settlePrice ?? lastPrice,
          priceToBeat: priceToBeat?.value ?? null,
          edge: edge.bestEdge ?? null,
          mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
          mlSide: mlResult.available ? mlResult.mlSide : null,
          fillModel: 'fok',
          jevSummary: jevTag, bankroll: bankrollNow,
          phase: rec?.phase, timeLeftMin, regime: regimeInfo?.regime ?? null,
          smartFlow: smartFlowSignal?.direction ?? null, marketSlug,
        }));
      }
    }
    return true;
  } catch (err) {
    deps.setPendingCost(0);
    log.error(`Order failed: ${err.message}`);
    return false;
  }
}
