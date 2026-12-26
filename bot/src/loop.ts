/**
 * Main analysis + trading loop — MAXIMUM SPEED edition.
 *
 * Speed optimizations vs original REST-only version:
 * 1. Binance WebSocket for real-time BTC price (~100ms vs 5s REST poll)
 * 2. CLOB WebSocket for real-time Polymarket prices + orderbook
 * 3. Tiered fetching: klines every 2s, market discovery every 30s, 5m klines every 10s
 * 4. WS price used for ML/edge when available (sub-second latency)
 * 5. Poll reduced to 2s (klines needed for indicators)
 *
 * Data source priority:
 *   BTC price:      Binance WS (instant)  → REST lastPrice (fallback)
 *   Market prices:  CLOB WS (instant)     → REST orderbook (fallback)
 *   Orderbook:      CLOB WS (instant)     → REST orderbook (fallback)
 *   Klines 1m:      REST (every 2s)       — no WS equivalent for historical
 *   Klines 5m:      REST (every 10s)      — cached between polls
 *   Market disc:    REST (every 30s)       — market changes every 15min
 *
 * Module extraction (from original 1700-line monolith):
 *   signalStability.js  — anti-whipsaw signal confirmation + flip tracking
 *   tieredCache.js      — fetch interval management for all data sources
 *   usdcSync.js         — USDC on-chain balance reconciliation
 *   settlement.js       — position settlement (expiry, switch, stale)
 *   signalComputation.js — indicators + scoring + ML + edge pipeline
 *   tradePipeline.js    — arb + directional trade execution
 */

import { CONFIG, BOT_CONFIG, ACTIVE_ASSET_PROFILE } from './config.ts';
import { createLogger } from './logger.ts';
import { envNum } from './utils/env.ts';

// WebSocket streams (real-time)
import {
  getPrice as getBinancePrice,
  isConnected as isBinanceConnected,
  getLastMsgTime as getBinanceLastMsgTime,
  getKlines1m as getBinanceKlines1m,
  seedKlines1m as seedBinanceKlines1m,
  needsKlinesResync as needsBinanceKlinesResync,
} from './streams/binanceWs.ts';
import {
  getPrice as getCoinbasePrice,
  isConnected as isCoinbaseConnected,
  getLastMsgTime as getCoinbaseLastMsgTime,
  getCoinbaseTicksBetween,
} from './streams/coinbaseWs.ts';
import { getUserOrderEvent } from './streams/clobUserWs.ts';
import { sampleMarkout, getMarkoutStats } from './monitoring/markoutTracker.ts';
import {
  getUpPrice as getClobUpPrice,
  getDownPrice as getClobDownPrice,
  getOrderbook as getClobOrderbook,
  getRecentTrades as getClobRecentTrades,
  getFeedHealth as getClobFeedHealth,
  getLastBookQuoteMs,
  isClobConnected,
  setTokenIds,
} from './streams/clobWs.ts';
import { evaluateClobFeed } from './streams/clobFreshness.ts';
import { setTapeMarket, noteTapeDecision, noteTapeStage, noteTapeEntered, getTapeDashboardStatus } from './tape/marketTape.ts';
import {
  getPrice as getPolyLivePrice,
  isConnected as isPolyLiveConnected,
  getLastUpdate as getPolyLiveLastUpdate,
  getSpotTicksBetween,
  getPolyBoltSpotHealth,
} from './streams/polymarketLiveWs.ts';
import { getTwapAt, getLatestTwap, getTwapTicksBetween, requestTwapReplay, getTwapFeedHealth } from './streams/chainlinkTwap.ts';
import { buildPriceChartSnapshot, type PriceChartSnapshot } from './engines/priceChartSnapshot.ts';
import { getOrderFlowFeatures } from './engines/orderFlowFeatures.ts';
import { predictD1Live, isD1ModelLoaded, type D1Prediction } from './ml/d1StationaryModel.ts';
import { evaluateShockTrigger, type ShockTriggerDecision } from './engines/shockTrigger.ts';
import { decidePtb, isExactPtbSource } from './engines/ptbSources.ts';
import { resolveExactPtb, PTB_RESOLVER_TIMING } from './engines/ptbResolver.ts';
import { fetchTwapWindowPrice } from './adapters/twapWindowPrice.ts';
import { refreshDeribitIv, getDeribitIvSnapshot } from './adapters/deribitIv.ts';
import {
  estimateSettlePrice,
  BasisTracker,
  ChainlinkNowcastTracker,
  KinematicKalmanTracker,
  AnchorOffsetTracker,
  PYTH_COMPOSITE_WEIGHT,
  PYTH_TWAP_OFFSET_MS,
  CHAINLINK_TWAP_OFFSET_MS,
  blendSpotPrice,
  blendSpotTicks,
  computeWindowTwap60,
  shiftSpotTicks,
  computeRollingSyntheticTwapTicks,
  nextWindowSlug,
  resolveCloseTwapCandidate,
} from './engines/settlePrice.ts';
import { computeGarch11Vol } from '../../src/engines/volatility.ts';
import { twapPhysics, SettleHistory, lateTwapLogitBlend } from './engines/twapPhysics.ts';
import { scheduleOfficialPtbCheck } from './monitoring/ptbVerifier.ts';
import {
  getPrice as getChainlinkWssPrice,
  isConnected as isChainlinkWssConnected,
  getLastUpdate as getChainlinkWssLastUpdate,
} from './streams/chainlinkWss.ts';

// REST fetchers (fallback + klines)
import {
  fetchKlines,
  fetchLastPrice,
  fetchPolymarketSnapshot,
  fetchChainlinkBtcUsd,
  fetchChainlinkAtTimestamp,
  fetchPolymarketPtb,
} from './adapters/dataFetcher.ts';

// Chainlink Data Streams — direct access to Polymarket's resolution source.
// Dormant without CHAINLINK_DS_API_KEY / CHAINLINK_DS_USER_SECRET env vars.
import {
  initDataStreams,
  fetchDataStreamsReportAt,
  isDataStreamsConfigured,
  shutdownDataStreams,
} from './adapters/chainlinkDataStreams.ts';

// ML (loaded from disk)
import { getMLPrediction, isMLReady, getCalibratedPhaseThresholds, getFeaturePipeline, getModelId } from './adapters/mlLoader.ts';
import { resetHysteresis } from '../../src/engines/ml/state.ts';
import { aggregate5m, CANDLES_5M } from '../../src/engines/ml/trainingRow.ts';
import {
  getEffectivePhaseThresholds,
  getEffectiveKellyProbShrink,
  getEffectiveMaxBetAmountUsd,
  getEffectiveOrderRouterConfig,
  getEffectiveLimitOrderConfig,
  getModelControlState,
} from './ml/modelProfiles.ts';

// Feedback (JSON file persistence)
import {
  getAccuracyStats,
  getDetailedStats,
  getMLAccuracy,
  recordPrediction,
  settlePrediction,
  autoSettle,
  onMarketSwitch,
  saveFeedbackToDisk,
} from './adapters/feedbackStore.ts';

// Signal performance (JSON file persistence)
import { saveSignalPerfToDisk } from './adapters/signalPerfStore.ts';

// Shared pure JS modules
import { computeBetSizing } from '../../src/engines/asymmetricBet.ts';
import { decide, computeEdge } from '../../src/engines/edge.ts';
import {
  getCandleWindowTiming,
  getSessionName,
  narrativeFromSign,
  narrativeFromSlope,
} from '../../src/utils.ts';

// Fill tracking
import {
  trackOrderPlacement,
  checkPendingFill,
  getFillRate,
  hasPendingOrder,
  getFillTrackerStatus,
  registerPendingOrder,
  clearPendingOrders,
} from './trading/fillTracker.ts';

// Trading
import { placeBuyOrder, placeLimitBuyOrder, getOrderById, getOrderStatus, cancelOrder, isClientReady, getUsdcBalance, getOpenOrders, cancelAllOrders, getTradeHistory, updateConditionalApproval, getConditionalTokenBalance, warmupMarketMetadata, syncClobHeartbeat } from './trading/clobClient.ts';
import {
  recordTrade,
  settleTrade,
  settleTradeEarlyExit,
  earlyExitPnl,
  hasOpenPosition,
  getBankroll,
  getAvailableBankroll,
  getDailyPnLPct,
  rolloverDayIfNeeded,
  getConsecutiveLosses,
  getStats,
  getCurrentPosition,
  unwindPosition,
  confirmFill,
  setPendingCost,
  getPendingCost,
  recordArbTrade,
  acquireSellLock,
  releaseSellLock,
  setBankroll,
  getLastSettled,
  setLastSettled,
  getLastSettlementMs,
  getDrawdownPct,
  saveState as savePositionState,
  getMarketTradeCounts,
  setMarketTradeCounts,
  getLastLossTimestamp,
  setLastLossTimestamp,
  resetConsecutiveLosses,
  resetDailyBaseline,
  updatePositionMarketPrice,
  getTradeTimestamps,
  setTradeTimestamps,
} from './trading/positionTracker.ts';
import { sellFillFee, takerFee, estimatedMakerRebate } from './engines/settlementMath.ts';
import { closePosition } from './trading/positionManager.ts';
import { evaluateCutLoss, resetCutLossState, recordSellAttempt, resetCutConfirm, getCutLossStatus } from './trading/cutLoss.ts';
import { evaluateTakeProfit, resetTakeProfitState } from './trading/takeProfit.ts';
import { onCutLoss as recoveryOnCutLoss, tick as recoveryTick, reset as resetRecovery, getRecoveryStatus, isRecoveryActive } from './trading/recoveryBuy.ts';
import { captureEntrySnapshot, writeJournalEntry, clearEntrySnapshot, getEntrySnapshot, getRecentJournal } from './trading/tradeJournal.ts';
import { getJournalAnalytics } from './trading/journalAnalytics.ts';
import {
  evaluateLimitEntry, placeLimitOrder, monitorLimitOrder, cancelLimitOrder,
  resetLimitOrderState, resetLimitAttempts, getLimitOrderStatus, isLimitOrderActive,
  recordFillEvent,
} from './engines/limitOrderManager.ts';
import { routeOrder } from './engines/orderRouter.ts';
import {
  shouldAllowFokFallback,
  classifyCancelReason,
  computeHftOrderFlowAlpha,
} from './engines/makerFillGate.ts';
import { recordCorrelatedEntry } from './trading/crossAssetRisk.ts';

// Safety
import { shouldHalt, shouldEmergencyCut, validateTrade, validatePrice, recordTradeTimestamp, exportTradeTimestamps, importTradeTimestamps } from './safety/guards.ts';
import {
  applyTradeFilters,
  recordLoss,
  recordTradeForMarket,
  resetMarketTradeCount,
  getFilterStatus,
  exportMarketTradeCounts,
  importMarketTradeCounts,
  getLastLossTimestamp as getFilterLastLoss,
  importLastLossTimestamp,
} from './safety/tradeFilters.ts';

// Orderbook flow tracking
import { checkFlowAlignment, resetFlow } from './engines/orderbookFlow.ts';

// Smart money flow tracking (time-windowed CLOB flow analysis)
import { updateSmartFlow, getSmartFlowSignal, getEntryTimingScore, resetSmartFlow } from './engines/smartMoneyTracker.ts';

// MetEngine smart money API gates (F1: consensus, F2: insider score, F3: conviction wallet)
import { initMetEngine, querySmartMoney, clearMetEngineCache, getMetEngineStats } from './engines/metEngineClient.ts';

// Sentiment signal (free APIs: Fear & Greed, BTC Dominance)
import { fetchSentiment, getSentiment, getSentimentStats, checkExtremeSentiment } from './engines/sentimentSignal.ts';
import { getGlobalRisk } from './monitoring/globalRisk.ts';
import { maybeRecordOrderFlow } from './monitoring/orderFlowLogger.ts';
import { setContextSnapshot as setLLMRegimeSnapshot } from './ai/regimeClassifier.ts';
import { maybeJevAnalyze, maybeJevDecisionShadow, recordJevWindowOutcome, getJevStatus, getJevLatestForTape } from './ai/jevAdvisor.ts';
import { noteMlWindowPrediction, recordMlWindowOutcome, getMlOnlineCalibrationStatus } from './ml/onlineCalibration.ts';
import { scoreMetaLabeler, getMetaLabelerStatus, computeJevAlignedSignal } from './ml/metaLabeler.ts';
import { checkFeedAlerts } from './monitoring/feedGuard.ts';

// Execution timing optimizer
import { evaluateExecutionTiming, getExecutionTimingStatus, resetExecutionTiming, recordSpreadTick, recordVolumeTick } from './engines/executionTiming.ts';

// AI analysis (dashboard display)
import { getLastAnalysis } from './ai/postTradeAnalyst.ts';
import { getOptimizerStatus } from './ai/selfOptimizer.ts';
import { getOpenRouterStats } from './ai/openrouterClient.ts';

// Status broadcast (dashboard integration)
import { broadcast, broadcastLazy } from './statusServer.ts';

// External notifications (Telegram/Discord)
import { notify } from './monitoring/notifier.ts';
import { escapeHtml, formatEntryBtcLine } from './monitoring/alertTemplates.ts';
import { beatLiveness } from './monitoring/processLiveness.ts';
import { recordIdleHeartbeat, recordPollHeartbeat } from './monitoring/ptbHealth.ts';
import { parseClobAmount } from './utils/clobAmount.ts';

// Live Polymarket data logger
import { shouldLog as shouldLogPoly, logSnapshot as logPolySnapshot } from './polymarketLogger.ts';

// ── Extracted modules ──
import {
  trackSignal,
  updateConfirmation,
  decayConfirmation,
  isSignalStable,
  getInstabilityReasons,
  getSignalStabilityStatus,
  resetSignalState,
  getConfirmCount,
  SIGNAL_CONFIRM_POLLS,
} from './engines/signalStability.ts';
import {
  getRefreshNeeds,
  updateChainlink,
  updatePolySnapshot,
  getChainlinkCache,
  getPolySnapshotCache,
  resetCaches,
} from './engines/tieredCache.ts';
import {
  applyPendingSync,
  scheduleUsdcCheck,
  queueSync,
  invalidateSync,
  getUsdcBalanceData,
  forceUsdcSync,
  isReconcileCooldownActive,
} from './engines/usdcSync.ts';
import {
  handleExpiry,
  handleSwitch,
  handleStalePosition,
  getLastSettlementSource,
  clearLastSettlementSource,
} from './engines/settlement.ts';
import { reconcileNow } from './trading/journalReconciler.ts';
import { scheduleFallbackVerification } from './trading/fallbackVerifier.ts';
import { triggerRedeem } from './trading/redeemer.ts';
import { computeSignals, resetMarketUpHistory } from './engines/signalComputation.ts';
import { executeArbitrage, executeDirectionalTrade, hasActiveDryRunMaker, resetDryRunMaker, stepDryRunMaker } from './engines/tradePipeline.ts';
import {
  checkPreMarketEntry,
  getPreMarketSizing,
  onPreMarketEntry,
  clearPreMarketEntry,
  isPreMarketPosition,
  getPreMarketStatus,
} from './engines/preMarketLong.ts';

const log = createLogger('Loop');

type PriceToBeat = {
  slug: string | null;
  value: number | null;
  source: string | null;
  updatedAt: number;
};

type ScheduledPrice = {
  price: number;
  capturedAt: number;
};

type FetchMap = {
  klines1m?: number;
  lastPrice?: number;
  poly?: number;
};

// ── Pause/Resume control ──
let paused = false;

export function pauseBot(source = 'dashboard') { paused = true; log.info(`Bot PAUSED (${source})`); }
export function resumeBot(source = 'dashboard') { paused = false; log.info(`Bot RESUMED (${source})`); }
export function isPaused() { return paused; }

/** The PTB the bot holds for the current market (null during a switch) — read by the market tape. */
export function getPriceToBeatForTape(): { value: number | null; source: string | null } {
  if (!priceToBeat.slug || priceToBeat.slug !== currentMarketSlug) return { value: null, source: null };
  return { value: priceToBeat.value, source: priceToBeat.source };
}

// ── Position callback (injected from index.ts to avoid circular imports) ──
let _getPositionsSummary: null | ((position?: unknown) => unknown) = null;
export function registerPositionCallback(fn) { _getPositionsSummary = fn; }

// ── Module-level state (stays in loop.js — lifecycle/identity) ──
let currentMarketSlug: string | null = null;
let currentMarketEndMs: number | null = null;
let currentConditionId: string | null = null;
let priceToBeat: PriceToBeat = { slug: null, value: null, source: null, updatedAt: 0 };
let startupPtbFetched = false;  // Guards the one-shot startup PTB resolution on restart
let cachedPriceChart: PriceChartSnapshot | null = null;
let cachedPriceChartAt = 0;
let cachedPriceChartSlug: string | null = null;
let cachedPriceChartPosKey = '';

/**
 * Offer a price-to-beat value for `slug`. It is kept only if it outranks what
 * the bot already holds for that market (engines/ptbSources.ts: the 60 s TWAP
 * sources are exact, everything read from spot is an approximation). The one
 * place that writes priceToBeat from a source.
 */
// The market PTB offers are accepted for. Set when a market is entered (switch or
// startup); a late answer for a market the bot has left is dropped, so it cannot
// replace the current market's value and make signalComputation rebuild a placeholder.
let ptbMarketSlug: string | null = null;

function offerPtb(slug: string, value: number, source: string, note = ''): boolean {
  if (ptbMarketSlug !== null && slug !== ptbMarketSlug) return false;
  const cur = priceToBeat.slug === slug ? priceToBeat : { value: null, source: null };
  const d = decidePtb(cur, { value, source });
  if (d.conflict) {
    log.warn(`PTB conflict on ${slug}: kept ${cur.source} $${cur.value?.toFixed(2)}, ${source} says $${value.toFixed(2)}`);
  }
  if (!d.replace) return false;
  const prev = cur.value;
  priceToBeat = { slug, value, source, updatedAt: Date.now() };
  if (prev !== value) {
    log.info(`PTB: $${prev?.toFixed(2) ?? 'null'} → $${value.toFixed(2)} (${source}${isExactPtbSource(source) ? ', exact' : ''}${note ? `, ${note}` : ''})`);
  }
  return true;
}

// Exact PTB resolution: the TWAP tick stamped at the window start, else Polymarket's
// TWAP openPrice (engines/ptbResolver.ts). One resolver at a time; a newer market stops it.
let ptbResolveSlug: string | null = null;
function startExactPtbResolution(slug: string, startMs: number): void {
  if (!slug || !Number.isFinite(startMs) || ptbResolveSlug === slug) return;
  ptbResolveSlug = slug;
  void resolveExactPtb(startMs, startMs + 15 * 60_000, {
    tickAt: getTwapAt,
    replay: requestTwapReplay,
    fetchWindow: (s, e) => fetchTwapWindowPrice(s, e, { symbol: ACTIVE_ASSET_PROFILE.twapApiSymbol }),
    isCurrent: () => ptbResolveSlug === slug,
    onExact: (value, source, atMs) => { offerPtb(slug, value, source, `+${((atMs - startMs) / 1000).toFixed(1)}s after open`); },
    onRefresh: (value, source, atMs) => {
      if (ptbMarketSlug !== null && slug !== ptbMarketSlug) return;
      if (priceToBeat.slug !== slug || priceToBeat.source !== source) return;
      const prev = priceToBeat.value;
      if (prev != null && Math.abs(value - prev) <= 1e-6) return;
      priceToBeat = { slug, value, source, updatedAt: Date.now() };
      const dec = value < 500 ? 4 : 2;
      log.info(
        `PTB confirmed revision (${source}): $${prev?.toFixed(dec) ?? 'null'} → $${value.toFixed(dec)} ` +
        `(+${((atMs - startMs) / 1000).toFixed(1)}s after open)`,
      );
    },
    onGiveUp: (why) => log.warn(`PTB: no exact value for ${slug} — ${why}; entries stay blocked`),
  });
}

/** Window start of a market, from Gamma's eventStartTime or the slug's timestamp. */
function marketStartMs(slug: string, eventStartTime: unknown): number {
  const t = eventStartTime ? new Date(String(eventStartTime)).getTime() : NaN;
  if (Number.isFinite(t)) return t;
  const ts = Number(String(slug).split('-').pop());
  return Number.isFinite(ts) ? ts * 1000 : NaN;
}

/**
 * A closed 15m window's settlement price:
 *   1. Native Chainlink 60s TWAP tick stamped at `endMs` (~1s after close),
 *   2. Exact official PTB of the immediately following window (`polymarket_twap_api`, ~3.3s after close —
 *      identical to this window's official 60s TWAP close, zero extra API calls),
 *   3. Calibrated 60s TWAP (`Pyth70 + Coinbase30 + lag 3s - AnchorCalib`) if neither arrives in `waitMs`.
 */
async function closeTwapFor(slug: string | null | undefined, waitMs = 4_500): Promise<number | null> {
  const startSec = Number(String(slug ?? '').split('-').pop());
  if (!Number.isFinite(startSec) || startSec <= 0) return null;
  const endMs = (startSec + 900) * 1000;
  const nextSlug = nextWindowSlug(slug, 900);
  const until = Date.now() + waitMs;
  for (;;) {
    const v = getTwapAt(endMs);
    if (v != null) return v;
    if (
      nextSlug &&
      priceToBeat.slug === nextSlug &&
      isExactPtbSource(priceToBeat.source) &&
      priceToBeat.value != null &&
      priceToBeat.value > 0
    ) {
      return priceToBeat.value;
    }
    if (Date.now() >= until) break;
    await new Promise(r => setTimeout(r, 250));
  }
  const isPythMode = getPolyBoltSpotHealth()?.provider === 'pyth';
  return resolveCloseTwapCandidate({
    nativeTwap: getTwapAt(endMs),
    nextWindowExactPtb:
      nextSlug && priceToBeat.slug === nextSlug && isExactPtbSource(priceToBeat.source)
        ? priceToBeat.value
        : null,
    spotTicks: getSpotTicksBetween(endMs - 66_000, endMs + 2_000),
    coinbaseTicks: isPythMode ? getCoinbaseTicksBetween(endMs - 76_000, endMs + 2_000) : [],
    endMs,
    isPythMode,
    anchorOffset: isPythMode ? pythAnchorOffset.getOffset() : 0,
  });
}

/**
 * Record-only: check the PTB used for a market that just closed against the one
 * Polymarket publishes a minute or two later (ptb_health.jsonl `verified`).
 * Called from both ways a market ends — expiry (which resets the cache first,
 * so it must run before that) and a slug switch — and at most once per market.
 */
const ptbVerifyScheduled = new Set<string>();
let lastMetaShadowSlug: string | null = null;
function verifyClosedMarketPtb(slug: string | null): void {
  if (!slug || ptbVerifyScheduled.has(slug) || priceToBeat.slug !== slug) return;
  ptbVerifyScheduled.add(slug);
  if (ptbVerifyScheduled.size > 50) ptbVerifyScheduled.delete(ptbVerifyScheduled.values().next().value as string);
  scheduleOfficialPtbCheck({ slug, used: priceToBeat.value, usedSource: priceToBeat.source });
  if (isExactPtbSource(priceToBeat.source) && priceToBeat.value != null) {
    const ptbVal = priceToBeat.value;
    void closeTwapFor(slug).then((closeTwap) => {
      if (closeTwap != null) {
        const outcomeSide = closeTwap >= ptbVal ? 'UP' : 'DOWN';
        recordJevWindowOutcome(slug, outcomeSide);
        recordMlWindowOutcome(slug, outcomeSide);
      }
    }).catch(() => {});
  }
}

// Settlement estimates of the last minutes, for the 30 s drift on the tape (record-only).
const settleHistory = new SettleHistory(120_000);

// Binance − Chainlink, tracked with a 21-sample rolling median + responsive EWMA
// so single-poll glitches are ignored while sustained basis shifts track rapidly.
const basisTracker = new BasisTracker(0.15, 10, 21);
const kinematicKalman = new KinematicKalmanTracker();
const chainlinkNowcastTracker = new ChainlinkNowcastTracker();
const pythAnchorOffset = new AnchorOffsetTracker();

let cachedKlines5mKey = '';
let cachedKlines5m: ReturnType<typeof aggregate5m> | null = null;
let cachedGarchKey = '';
let cachedGarchVal: ReturnType<typeof computeGarch11Vol> | null = null;

function getCachedGarch11Vol(key: string, closes: number[] | undefined) {
  const gKey = `${closes?.length ?? 0}:${key}`;
  if (cachedGarchVal !== null && cachedGarchKey === gKey) return cachedGarchVal;
  const val = computeGarch11Vol(closes);
  cachedGarchKey = gKey;
  cachedGarchVal = val;
  return val;
}

// ── Pre-scheduled PTB capture ──
// Polymarket snapshots Chainlink Data Streams at eventStartTime for PTB.
// We schedule a WS price capture at the known next market start (= current endDate).
let ptbScheduleTimer: ReturnType<typeof setTimeout> | null = null;
let ptbScheduledPrice: ScheduledPrice | null = null;

function schedulePtbCapture(nextStartMs) {
  if (ptbScheduleTimer) { clearTimeout(ptbScheduleTimer); ptbScheduleTimer = null; }
  // Do NOT reset ptbScheduledPrice here — it may hold a pending value for the current new market.
  // Consumer (every-poll check below) clears it after applying.
  const delayMs = nextStartMs - Date.now();
  if (delayMs < 0 || delayMs > 20 * 60_000) return; // sanity: max 20min ahead

  // Option C: two-stage timing to minimize drift.
  // Stage 1: coarse setTimeout lands ~20ms before target (drift ~5-15ms typical).
  // Stage 2: tight setImmediate loop (~1ms precision) until we cross target.
  // Reduces capture drift from ~50ms → ~1-3ms → ~$0.05 miss vs ~$1 miss at high vola.
  const COARSE_LEAD_MS = 25;
  const coarseDelay = Math.max(0, delayMs - COARSE_LEAD_MS);
  ptbScheduleTimer = setTimeout(() => {
    ptbScheduleTimer = null;
    const tickUntilTarget = () => {
      if (Date.now() >= nextStartMs) {
        const driftMs = Date.now() - nextStartMs;
        const p = getPolyLivePrice() || getChainlinkWssPrice();
        if (p && p > 0) {
          ptbScheduledPrice = { price: p, capturedAt: Date.now() };
          log.info(`PTB pre-captured: $${p.toFixed(2)} (scheduled, drift=${driftMs}ms)`);
        }
        return;
      }
      setImmediate(tickUntilTarget);
    };
    tickUntilTarget();
  }, coarseDelay);
}

// ── PTB page upgrade scheduler ──
// Polymarket's finalPrice (= exact PTB) usually appears in __NEXT_DATA__ 15-30min after market start.
// When initial PTB fetch returns a low-priority source (chainlink_round, polymarket_page_approx),
// schedule 2 retries to upgrade to polymarket_page_prev once finalPrice becomes available.
function schedulePtbPageUpgrade(slug) {
  const attempt = (delayMs) => setTimeout(() => {
    if (priceToBeat.slug !== slug) return; // market already switched
    if (isExactPtbSource(priceToBeat.source)) return; // already exact
    fetchPolymarketPtb(slug).then(result => {
      if (!result?.priceToBeat || priceToBeat.slug !== slug) return;
      offerPtb(slug, result.priceToBeat, result.source, 'page upgrade');
    }).catch(() => {});
  }, delayMs);
  attempt(15 * 60_000);  // 15 min: finalPrice may be available by now
  attempt(30 * 60_000);  // 30 min fallback: almost always available by this point
}

// ── Market transition grace period ──
let marketTransitionMs = 0;
const MARKET_TRANSITION_GRACE_MS = 5_000; // M15: 2s→5s — WS reconnection measured at 3-4s; 2s grace caused stale data trades

// ── Settlement pending flag — prevents new trade entry while oracle waits in background ──
let settlementPending = false;
let settlementAbort: AbortController | null = null; // AbortController: aborts oracle retries when market switches → instant price_fallback

// ── Tilt protection (post-cut-loss cooldown) ──
let tiltMarketsLeft = 0;
const TILT_ML_CONF_MIN = 0.60;
const TILT_MARKETS = 2;

// ── Entry regime tracking ──
let entryRegime: string | null = null;
export function resetEntryRegime() { entryRegime = null; }

// ── Limit order filter log throttle ──
let limitOrderFilterLogAt = 0;
let lastCutLossLogMs = 0;
/** After a maker cancel that must not chase with FOK, block FOK for this slug until the next market. */
let fokFallbackDeniedForSlug: string | null = null;

let pollCounter = 0;
let polling = false;
let modelSwitching = false;
let tokenIdsNotified = false;

/** Wait for any in-flight poll to finish while holding off new polls, then run `fn`. */
export async function runWithModelSwitchLock<T>(fn: () => Promise<T> | T): Promise<T> {
  modelSwitching = true;
  try {
    const deadline = Date.now() + 10_000;
    while (polling && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (polling) {
      throw new Error('poll_busy_timeout');
    }
    return await fn();
  } finally {
    modelSwitching = false;
  }
}

export function resetAfterModelSwitch(): void {
  resetHysteresis();
}

// Circuit breaker cooldown tracking
let cbHaltStartMs = 0;        // when circuit breaker first triggered (0 = not halted)
let cbLastLogMs = 0;           // throttle halt log spam (log every 5min, not every poll)
let startupUsdcChecked = false;
let startupOrdersReconciled = false;
let startupTradeCountsLoaded = false;
let lastAutoForceSyncMs = 0; // Auto force-sync every 40 min
let klines1mRefreshInFlight = false;
let lastKlines1mAttemptMs = 0;
let polyRefreshInFlight = false;
let polyRefreshGen = 0;
let lastPolyBgErrorMs = 0;
let chainlinkRefreshInFlight = false;
let lastChainlinkAttemptMs = 0;

// ── MetEngine init (runs once at module load) ──
initMetEngine(BOT_CONFIG.metEngine);

function resetMarketCache() {
  polyRefreshGen++;
  resetCaches();
  resetSignalState();
  resetMarketUpHistory();
  resetHysteresis(); // Clear ML side hysteresis on market switch
  clearMetEngineCache(); // Clear smart money cache on market switch
  currentMarketEndMs = null;
  currentConditionId = null;
  priceToBeat = { slug: null, value: null, source: null, updatedAt: 0 };
  tokenIdsNotified = false;
  cachedPriceChart = null;
  cachedPriceChartAt = 0;
  cachedPriceChartSlug = null;
  cachedPriceChartPosKey = '';
}

function applyPolySnapshot(polyFetched: any, fetchedAt: number): void {
  if (!polyFetched) return;
  if (polyFetched.ok) {
    updatePolySnapshot(polyFetched, fetchedAt);
    if (polyFetched.market?.endDate) {
      const endMs = new Date(polyFetched.market.endDate).getTime();
      if (Number.isFinite(endMs)) {
        // Schedule PTB capture at endDate (= next market's eventStartTime)
        if (endMs !== currentMarketEndMs) schedulePtbCapture(endMs);
        currentMarketEndMs = endMs;
      }
    }
    const mktCondId = polyFetched.market?.conditionId ?? polyFetched.market?.condition_id;
    if (mktCondId) {
      currentConditionId = mktCondId;
      if (isClientReady()) void warmupMarketMetadata(mktCondId);
    }
  } else {
    log.debug(`Polymarket fetch failed: ${polyFetched.reason} — will retry next poll`);
  }
}

// ── Shared settlement actions (DRY — used by expiry, switch, stale) ──
function makeSettlementActions() {
  return {
    settleTrade,
    unwindPosition,
    invalidateUsdcSync: invalidateSync,
    clearEntrySnapshot: () => { clearEntrySnapshot(); clearPreMarketEntry(); },
    writeJournalEntry,
    recordLoss,
    settlePrediction,
    setLastSettled,
    getBankroll,
    notifyTrade: process.env.TELEGRAM_NOTIFY_TRADES === 'true'
      ? (msg) => notify('info', msg, { key: 'trade:settle' })
      : null,
    // price_fallback is provisional: re-check against Polymarket's resolution
    // once it lands and correct the journal (and dry-run bankroll) if it differs.
    onFallbackSettled: scheduleFallbackVerification,
  };
}

/**
 * Build the decision-time signal block recorded in the trade journal.
 *
 * The FOK path writes these fields inline in `entryData` (engines/tradePipeline.ts).
 * LIMIT and PREMARKET entries had none of them, leaving ~1/3 of the journal blind
 * for post-hoc analysis. Field names here mirror tradePipeline's `entryData` EXACTLY
 * so old (FOK) and new (LIMIT/PREMARKET) rows stay directly comparable.
 *
 * DECISION TIME, NOT FILL TIME: a LIMIT order fills on a later poll, so this block
 * is built when the entry decision is made (order placement) and carried through
 * limitOrderManager's state → fillData → captureEntrySnapshot. Re-sampling at fill
 * time would silently record numbers the bot never acted on. `signalAt` stamps when
 * the block was sampled so the placement→fill lag is visible downstream.
 *
 * Note: `spread` uses the UP orderbook regardless of side — matching tradePipeline's
 * existing `spread: orderbookUp?.spread` so the field means the same thing in both.
 */
function buildDecisionSignalBlock({
  mlResult, edge, ensembleUp, timeAware, mlAgreesWithRules,
  rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
  bb, atr, stochRsi, emaCross, volDelta, consec,
  delta1m, delta3m, regimeInfo, marketUp, marketDown,
  orderbookSignal, orderbookUp, smartFlowSignal,
  signalConfirmCount, recentFlips, expectedPrice,
}): Record<string, any> {
  return {
    edgeUp: edge?.edgeUp, edgeDown: edge?.edgeDown, bestEdge: edge?.bestEdge,
    ensembleUp, ruleUp: timeAware?.adjustedUp,
    mlProbUp: mlResult?.mlProbUp, mlConfidence: mlResult?.mlConfidence,
    mlSide: mlResult?.mlSide, mlAgreesWithRules,
    baseMlProbUp: mlResult?.baseMlProbUp ?? null,
    hybridDeltaProb: mlResult?.hybridDeltaProb ?? 0,
    hybridActive: Boolean(mlResult?.hybridActive),
    hybridId: mlResult?.hybridId ?? null,
    rsiNow, rsiSlope, macdHist: macd?.hist, macdLine: macd?.line,
    vwapDist, vwapSlope,
    bbPercentB: bb?.percentB, bbWidth: bb?.width, bbSqueeze: bb?.squeeze,
    atrPct: atr?.atrPct, atrRatio: atr?.atrRatio,
    stochK: stochRsi?.k, stochD: stochRsi?.d,
    emaCrossSignal: emaCross?.cross, emaDistPct: emaCross?.distancePct,
    volDeltaBuyRatio: volDelta?.buyRatio,
    haColor: consec?.color, haCount: consec?.count,
    delta1m, delta3m,
    regime: regimeInfo?.regime, regimeConfidence: regimeInfo?.confidence,
    marketUp, marketDown,
    orderbookImbalance: orderbookSignal?.imbalance, spread: orderbookUp?.spread,
    signalConfirmCount, recentFlips,
    smartFlowDirection: smartFlowSignal?.direction ?? null,
    smartFlowStrength: smartFlowSignal?.strength ?? null,
    smartFlowWindow: smartFlowSignal?.window ?? null,
    expectedPrice: expectedPrice ?? null,
    signalAt: Date.now(),
  };
}

/**
 * Coalesced event-driven poll trigger for Binance/CLOB WS updates.
 * Wakes up the loop within ~1ms of a quote arrival instead of waiting up to 50ms,
 * while clamping re-triggers to at least 10ms apart to prevent burst starvation.
 */
const MIN_EVENT_POLL_GAP_MS = 10;
let immediatePollQueued = false;
let immediatePollTimer: ReturnType<typeof setTimeout> | null = null;
let pendingUrgentPoll = false;
let lastPollCompletedMs = 0;

export function scheduleImmediatePoll(urgent = false): void {
  if (paused || modelSwitching) return;
  if (polling) {
    if (urgent) pendingUrgentPoll = true;
    return;
  }
  if (immediatePollQueued) return;
  if (urgent) {
    if (immediatePollTimer) {
      clearTimeout(immediatePollTimer);
      immediatePollTimer = null;
    }
    immediatePollQueued = true;
    setImmediate(() => {
      immediatePollQueued = false;
      void pollOnce();
    });
    return;
  }
  if (immediatePollTimer) return;
  const elapsed = Date.now() - lastPollCompletedMs;
  if (elapsed >= MIN_EVENT_POLL_GAP_MS) {
    immediatePollQueued = true;
    setImmediate(() => {
      immediatePollQueued = false;
      void pollOnce();
    });
  } else {
    immediatePollTimer = setTimeout(() => {
      immediatePollTimer = null;
      void pollOnce();
    }, MIN_EVENT_POLL_GAP_MS - elapsed);
  }
}

/**
 * Single poll iteration — full analysis + trading pipeline.
 */
export async function pollOnce() {
  if (polling || modelSwitching) return;
  if (paused) {
    broadcast({ paused: true, ts: Date.now(), bankroll: getBankroll(), stats: getStats() });
    // Same as the halted path: a paused bot is idle by choice, not blind. Without a heartbeat
    // the liveness watch exits the process, and since `paused` lives in memory the restart
    // comes back UNPAUSED and trades against the operator's pause. The external watchdog
    // reads ptb_health.jsonl instead, so that gets a heartbeat as well.
    beatLiveness();
    recordIdleHeartbeat('paused');
    return;
  }
  polling = true;
  const _pollStart = performance.now();

  try {
    // Audit fix (2026-05-14): forward-declare in OUTER try-block scope so limit-fill
    // async handlers (~lines 2063, 2097) and canonical assignment (~line 2189) all
    // share the same binding. Previously declared with `let` at canonical site → TDZ.
    let alreadyHasPosition = false;
    // Audit fix (2026-05-14 Tier-1): timeLeftMin forward-declare. Phantom-fill-on-market-
    // switch handler at line ~939 references timeLeftMin BEFORE canonical const at ~line 1146.
    // Same TDZ pattern. Default null; real value assigned downstream.
    let timeLeftMin = null;
    // H4 audit fix: applyPendingSync inside try block — if it throws, polling guard still releases in finally
    applyPendingSync(getBankroll, setBankroll);
    pollCounter++;

    // H7: Restore per-market trade counts + loss cooldown from persisted state on first poll
    if (!startupTradeCountsLoaded) {
      startupTradeCountsLoaded = true;
      importMarketTradeCounts(getMarketTradeCounts());
      importLastLossTimestamp(getLastLossTimestamp()); // FINTECH: restore cooldown across restart
      importTradeTimestamps(getTradeTimestamps()); // M2 audit fix: restore hourly trade limit across restart
    }
    // ── 1. Circuit Breaker ──
    // Roll the daily baseline FIRST: shouldHalt() reads getDailyPnLPct() against
    // startOfDayBankroll, and that baseline used to move only on process start.
    // A bot up for days was feeding the "max daily loss" gate a multi-day P&L.
    // Suppressed while a cooldown is running — see rolloverDayIfNeeded(): a
    // rebase mid-halt would read as "recovered" and resume trading early.
    if (rolloverDayIfNeeded({ haltActive: cbHaltStartMs > 0 })) savePositionState();
    // Audit v2 H4: Reset consecutiveLosses after 4hr inactivity — stale streak from different
    // regime is not informative. lastLossTimestamp tracks when the streak started.
    {
      const lastLoss = getLastLossTimestamp();
      const INACTIVITY_RESET_MS = 4 * 60 * 60 * 1000; // 4 hours
      if (lastLoss > 0 && getConsecutiveLosses() > 0 && (Date.now() - lastLoss) > INACTIVITY_RESET_MS) {
        log.info(`Audit v2 H4: Resetting consecutiveLosses (${getConsecutiveLosses()}) after ${((Date.now() - lastLoss) / 3600_000).toFixed(1)}hr inactivity`);
        resetConsecutiveLosses();
        setLastLossTimestamp(0);
      }
    }
    const haltCheck = shouldHalt({
      dailyPnLPct: getDailyPnLPct(),
      bankroll: getBankroll(),
      consecutiveLosses: getConsecutiveLosses(),
      drawdownPct: getDrawdownPct(),
    });
    if (haltCheck.halt) {
      const now = Date.now();
      // Track when halt first started
      if (cbHaltStartMs === 0) {
        cbHaltStartMs = now;
        cbLastLogMs = 0; // force first log immediately
      }

      const elapsed = now - cbHaltStartMs;
      const cooldownMs = BOT_CONFIG.circuitBreakerCooldownMs;

      // Auto-recover after cooldown period (0 = disabled, stay halted forever)
      if (cooldownMs > 0 && elapsed >= cooldownMs) {
        log.info(`Circuit breaker cooldown expired (${(elapsed / 60_000).toFixed(0)}min) — resetting baseline and resuming`);
        notify('info', `Circuit breaker cooldown expired — resuming trading | Bankroll: $${getBankroll().toFixed(2)}`);
        resetDailyBaseline();
        cbHaltStartMs = 0;
        cbLastLogMs = 0;
        // Fall through to continue trading
      } else {
        // Still in cooldown — throttle log to every 5 minutes
        const LOG_THROTTLE_MS = 5 * 60 * 1000;
        if (now - cbLastLogMs >= LOG_THROTTLE_MS) {
          const remainMin = Math.ceil((cooldownMs - elapsed) / 60_000);
          if (cbLastLogMs === 0) {
            // First time — log error + send notification
            log.error(`CIRCUIT BREAKER: ${haltCheck.reason} | Cooldown: ${remainMin}min | Bankroll: $${getBankroll().toFixed(2)}`);
            notify('critical', `CIRCUIT BREAKER: ${escapeHtml(haltCheck.reason)} | Cooldown: ${remainMin}min | Bankroll: $${getBankroll().toFixed(2)}`);
          } else {
            log.warn(`HALTED: ${haltCheck.reason} | Cooldown: ${remainMin}min remaining`);
          }
          cbLastLogMs = now;
        }
        broadcast({ halted: true, haltReason: haltCheck.reason, cooldownRemainMin: Math.ceil((cooldownMs - elapsed) / 60_000), ts: now, bankroll: getBankroll(), stats: getStats() });
        // A halted bot is paused by policy, not blind: keep the liveness heartbeat
        // going or the watch exits the process every 5 min, each restart resets the
        // in-memory cooldown, and after 10 restarts Railway stops the service
        // (measured 2026-09-08 02:13–03:09Z: crash loop, then down for 3+ hours).
        beatLiveness();
        recordIdleHeartbeat('halted');
        return;
      }
    } else {
      // Not halted — reset cooldown tracker
      if (cbHaltStartMs > 0) {
        cbHaltStartMs = 0;
        cbLastLogMs = 0;
      }
    }

    // ── 1b. Check pending order fills (non-blocking) ──
    syncClobHeartbeat(hasPendingOrder() || isLimitOrderActive() ? 1 : 0);
    const fillResults = await checkPendingFill();
    if (fillResults) {
      for (const fillResult of fillResults) {
        if (fillResult.rejected) {
          const rejectReason = fillResult.ghostFill
            ? `Ghost fill reverted on-chain (${fillResult.txHash ?? 'unknown tx'})`
            : 'FOK rejection — no matching trade in history';
          log.warn(`${fillResult.ghostFill ? 'GHOST FILL REVERTED' : 'FOK REJECTED'}: order ${fillResult.orderId} — unwinding phantom position`);
          const pos = getCurrentPosition();
          if (pos && !pos.settled) {
            unwindPosition();
            writeJournalEntry({ outcome: 'REJECTED', pnl: 0, exitData: { reason: rejectReason, ghostFill: Boolean(fillResult.ghostFill), txHash: fillResult.txHash ?? null } });
            clearEntrySnapshot();
          }
          notify('warn', `${fillResult.ghostFill ? 'Ghost fill reverted on-chain' : 'FOK order rejected'} — position unwound | Bankroll: $${getBankroll().toFixed(2)}`);
        } else if (fillResult.uncertain) {
          // Sell order couldn't be verified — release sell lock so cut-loss can retry
          log.warn(`UNCERTAIN FILL: sell order ${fillResult.orderId} unverified after ${(fillResult.timeToFill / 1000).toFixed(1)}s — releasing sell lock for retry`);
          releaseSellLock();
          notify('warn', `Uncertain sell fill: ${escapeHtml(fillResult.orderId)} — cut-loss can retry`);
        } else if (fillResult.filled) {
          confirmFill();
          log.info(`Fill ${fillResult.verified ? 'verified' : 'assumed'} (${(fillResult.timeToFill / 1000).toFixed(1)}s)${fillResult.adverseSelection ? ' [ADVERSE]' : ''}`);
        } else if (fillResult.cancelled) {
          log.warn('Stale order cancelled — fill timeout exceeded');
          const pos = getCurrentPosition();
          if (pos && pos.side === 'ARB') {
            log.warn('Stale cancel for ARB position — NOT unwinding (on-chain settlement handles it)');
          } else if (pos) {
            unwindPosition();
            writeJournalEntry({ outcome: 'UNWIND', pnl: 0, exitData: {} });
            clearEntrySnapshot();
            log.info('Position unwound after stale order cancel');
          }
        }
      }
    }

    // ── 1c. Startup USDC balance reconciliation (runs once) ──
    if (!startupUsdcChecked && isClientReady()) {
      startupUsdcChecked = true;
      try {
        const result = await getUsdcBalance();
        if (result) {
          const localBankroll = getBankroll();
          const onChain = result.balance;
          const drift = Math.abs(localBankroll - onChain);
          log.info(`Startup USDC check: on-chain=$${onChain.toFixed(2)} | local=$${localBankroll.toFixed(2)} | drift=$${drift.toFixed(2)}`);
          const pos = getCurrentPosition();
          const hasPos = pos && !pos.settled;
          // M17: Use 5% relative threshold instead of fixed $5 — $5 doesn't scale with bankroll
          const driftPct = localBankroll > 0 ? (drift / localBankroll) * 100 : 0;
          const driftSignificant = driftPct > 5;
          if (driftSignificant && !hasPos) {
            log.warn(`Startup USDC auto-sync: drift $${drift.toFixed(2)} (${driftPct.toFixed(1)}%) > 5% (no position) — syncing`);
            queueSync(onChain);
          } else if (driftSignificant && hasPos) {
            log.error(`Startup USDC DRIFT: $${drift.toFixed(2)} (${driftPct.toFixed(1)}%) with open position — manual intervention may be needed`);
            notify('warn', `Startup USDC drift: $${drift.toFixed(2)} (${driftPct.toFixed(1)}%) (local=$${localBankroll.toFixed(2)} vs on-chain=$${onChain.toFixed(2)}) with open position`);
          } else if (driftPct > 1) {
            log.warn(`Startup USDC drift: $${drift.toFixed(2)} (${driftPct.toFixed(1)}%, minor, will sync on next idle cycle)`);
          }
        }
      } catch (err) {
        log.debug(`Startup USDC check failed: ${err.message}`);
      }
    }

    // ── 1d. Startup open order reconciliation (runs once) ──
    if (!startupOrdersReconciled && isClientReady()) {
      startupOrdersReconciled = true;
      try {
        const openOrders = await getOpenOrders();
        const pos = getCurrentPosition();
        const hasPos = pos && !pos.settled;

        if (openOrders.length > 0 && !hasPos) {
          // Orphan orders on CLOB, no local position — cancel all
          log.warn(`Startup reconciliation: ${openOrders.length} orphan order(s) found with no local position — cancelling all`);
          try { await cancelAllOrders(); } catch (e) { log.warn(`Cancel orphans failed: ${e.message}`); }
          notify('warn', `Startup: cancelled ${openOrders.length} orphan order(s) (no local position)`);
        } else if (openOrders.length > 0 && hasPos) {
          // Orders exist + local position exists → register in fillTracker for monitoring
          log.info(`Startup reconciliation: ${openOrders.length} open order(s) found with local position — registering for fill tracking`);
          for (const order of openOrders) {
            const orderId = order.id ?? order.orderID ?? order.order_id;
            if (orderId) {
              registerPendingOrder(orderId, {
                tokenId: order.asset_id ?? order.tokenID ?? '',
                price: parseFloat(order.price) || 0,
                size: parseFloat(order.original_size ?? order.size) || 0,
                side: order.side ?? pos.side ?? 'UNKNOWN',
              });
            }
          }
        } else if (openOrders.length === 0 && hasPos && !pos.fillConfirmed) {
          // No orders + local position with unconfirmed fill → check trade history
          log.info('Startup reconciliation: no open orders, unconfirmed position — checking trade history');
          try {
            const trades = await getTradeHistory({ assetId: pos.tokenId, after: (pos.enteredAt ? pos.enteredAt - 60_000 : Date.now() - 30 * 60_000) });
            if (trades.length > 0) {
              // Trades found → order was filled, flag was lost
              confirmFill();
              log.info(`Startup reconciliation: trade history confirms fill — position marked as filled (${trades.length} trade(s))`);
            } else {
              // No trades → phantom position (order never filled)
              log.warn(`Startup reconciliation: no trades found for position ${pos.side} on ${pos.marketSlug} — unwinding phantom position (returning $${pos.cost.toFixed(2)})`);
              unwindPosition();
              writeJournalEntry({ outcome: 'UNWIND', pnl: 0, exitData: { startupReconciliation: true, reason: 'phantom_position' } });
              clearEntrySnapshot();
              notify('warn', `Startup: unwound phantom position ${pos.side} on ${escapeHtml(pos.marketSlug)} ($${pos.cost.toFixed(2)} returned)`);
            }
          } catch (histErr) {
            // Trade history check failed — don't unwind (conservative)
            log.warn(`Startup reconciliation: trade history check failed: ${histErr.message} — keeping position (conservative)`);
          }
        } else if (openOrders.length === 0 && !hasPos) {
          log.info('Startup order reconciliation: clean state (no orders, no position)');
        } else {
          log.info('Startup order reconciliation: position fill already confirmed');
        }
      } catch (err) {
        log.warn(`Startup order reconciliation failed: ${err.message} — will retry next poll`);
        startupOrdersReconciled = false; // Retry next poll
      }
    }

    const now = Date.now();
    const timing = getCandleWindowTiming(CONFIG.candleWindowMinutes);

    // ── 2. Market expiry detection ──
    const marketExpired = currentMarketEndMs !== null && now >= currentMarketEndMs;
    if (marketExpired) {
      log.info('Market expired! Forcing fresh discovery...');
      const pos = getCurrentPosition();
      if (pos && pos.marketSlug === currentMarketSlug && !settlementPending) {
        // Non-blocking: oracle can take up to 83s — don't freeze the poll loop.
        // settlementPending blocks new trade entry until oracle resolves.
        // AbortController: market switch aborts oracle retries → instant price_fallback.
        settlementPending = true;
        settlementAbort = new AbortController();
        const _saExpiry = makeSettlementActions();
        // Captured now: by the time the settlement finishes, currentConditionId has been
        // reset (or moved to the next market), and the redeem must target THIS position's market.
        const expiryCondId = pos.conditionId ?? currentConditionId;
        handleExpiry(
          { pos, currentMarketSlug, currentConditionId, priceToBeat, now },
          {
            getLastSettled, setLastSettled,
            getOraclePrice: () => getPolyLivePrice() || getChainlinkWssPrice(),
            getBinancePrice,
          },
          _saExpiry,
          { signal: settlementAbort.signal, getCloseTwap: () => closeTwapFor(pos.marketSlug) },
        ).finally(() => {
          settlementPending = false; settlementAbort = null;
          triggerRedeem(15_000, expiryCondId); // Auto-redeem after oracle settlement
          // RC5: If settlement used price_fallback, schedule fast reconcile to correct bankroll
          if (getLastSettlementSource() === 'price_fallback') {
            clearLastSettlementSource();
            setTimeout(() => reconcileNow().catch(e => log.debug(`Fast reconcile (expiry): ${e.message}`)), 60_000);
          }
        });
      }
      resetCutLossState();
      resetTakeProfitState();
      resetRecovery(); // Cancel any pending recovery on market expiry
      clearPendingOrders(); // H2 audit fix: stale orders from expired market
      resetMarketTradeCount(currentMarketSlug);
      verifyClosedMarketPtb(currentMarketSlug); // before the reset clears priceToBeat
      resetMarketCache();
      entryRegime = null;
    }

    // ── 3. Tiered data fetch (zero-await steady state via WS + single-flight bg refresh) ──
    const { needsFreshPoly, needsChainlink } = getRefreshNeeds(now, marketExpired);
    const cachedKlines1m = getBinanceKlines1m();
    const cachedPoly = getPolySnapshotCache();

    const fetches: Promise<any>[] = [];
    const fetchMap: FetchMap = {};

    // 1m klines: block only on cold startup; afterwards update live via WS kline_1m
    // and trigger non-blocking REST backfill only on reconnect/gap/stale stream.
    if (!cachedKlines1m) {
      fetchMap.klines1m = fetches.length;
      fetches.push(fetchKlines({ interval: '1m', limit: 240 }));
    } else if (
      needsBinanceKlinesResync(now) &&
      !klines1mRefreshInFlight &&
      now - lastKlines1mAttemptMs >= 5_000
    ) {
      klines1mRefreshInFlight = true;
      lastKlines1mAttemptMs = now;
      fetchKlines({ interval: '1m', limit: 240 })
        .then((bars) => {
          if (Array.isArray(bars) && bars.length > 0) seedBinanceKlines1m(bars, Date.now());
        })
        .catch((err) => log.warn(`Fetch klines1m (bg) failed: ${err?.message || err}`))
        .finally(() => { klines1mRefreshInFlight = false; });
    }

    // Audit fix H: Validate Binance WS price is fresh (< 5s old).
    // During WS outage (up to 20s before heartbeat fires), stale price could cause
    // bad trade decisions. BTC can move $50-200 in 20s during volatile markets.
    // M16: Matches WS_BINANCE.heartbeatCheckMs (5s) — both use 5s as staleness boundary.
    const BINANCE_STALE_MS = 5_000;
    const wsPrice = getBinancePrice();
    const wsFresh = Boolean(wsPrice != null && isBinanceConnected() && (Date.now() - getBinanceLastMsgTime() < BINANCE_STALE_MS));
    if (!wsFresh) {
      fetchMap.lastPrice = fetches.length;
      fetches.push(fetchLastPrice());
    }

    // Polymarket discovery: block only on cold boot or explicit market expiry;
    // periodic 30s refreshes run in background so the hot poll loop never freezes for ~700ms.
    if (needsFreshPoly && (!cachedPoly || marketExpired)) {
      fetchMap.poly = fetches.length;
      fetches.push(fetchPolymarketSnapshot());
    } else if (needsFreshPoly && !polyRefreshInFlight && now - lastPolyBgErrorMs >= 3_000) {
      const gen = polyRefreshGen;
      polyRefreshInFlight = true;
      fetchPolymarketSnapshot()
        .then((res) => {
          if (gen !== polyRefreshGen) return;
          if (res?.ok) {
            applyPolySnapshot(res, Date.now());
          } else {
            lastPolyBgErrorMs = Date.now();
            log.debug(`Polymarket bg fetch failed: ${res?.reason ?? 'unknown'} — will retry`);
          }
        })
        .catch((err) => {
          lastPolyBgErrorMs = Date.now();
          log.warn(`Fetch poly (bg) failed: ${err?.message || err}`);
        })
        .finally(() => { polyRefreshInFlight = false; });
    }

    // Chainlink RPC fallback cache: always non-blocking (polyLiveWs / chainlinkWss are primary).
    if (needsChainlink && !chainlinkRefreshInFlight && now - lastChainlinkAttemptMs >= 5_000) {
      chainlinkRefreshInFlight = true;
      lastChainlinkAttemptMs = now;
      fetchChainlinkBtcUsd()
        .then((res) => {
          if (res) updateChainlink(res, Date.now());
        })
        .catch((err) => log.debug(`Fetch chainlink (bg) failed: ${err?.message || err}`))
        .finally(() => { chainlinkRefreshInFlight = false; });
    }

    let results: any[] = [];
    if (fetches.length > 0) {
      const settled = await Promise.allSettled(fetches.map(p =>
        p instanceof Promise ? p : Promise.resolve(p)
      ));
      results = settled.map(r => r.status === 'fulfilled' ? r.value : null);

      for (const [key, idx] of Object.entries(fetchMap)) {
        if (idx !== undefined && settled[idx]?.status === 'rejected') {
          const rej = settled[idx] as PromiseRejectedResult;
          log.warn(`Fetch ${key} failed: ${rej.reason?.message || rej.reason}`);
        }
      }
    }

    // Unpack results
    const fetched1m = fetchMap.klines1m !== undefined ? results[fetchMap.klines1m] : null;
    if (Array.isArray(fetched1m) && fetched1m.length > 0) {
      seedBinanceKlines1m(fetched1m, now);
    }
    const klines1m = (Array.isArray(fetched1m) && fetched1m.length > 0) ? fetched1m : cachedKlines1m;
    if (!klines1m || !Array.isArray(klines1m) || klines1m.length === 0) {
      log.warn('1m klines fetch failed — skipping poll');
      return;
    }

    // Build 5m klines in RAM from the 240×1m buffer (cached on unchanged 1m candles)
    const last1mBar = klines1m[klines1m.length - 1];
    const klines1mKey = `${klines1m.length}:${klines1m[0]?.openTime ?? 0}:${last1mBar?.openTime ?? 0}:${last1mBar?.close ?? 0}:${last1mBar?.high ?? 0}:${last1mBar?.low ?? 0}:${last1mBar?.volume ?? 0}`;
    if (!cachedKlines5m || klines1mKey !== cachedKlines5mKey) {
      cachedKlines5mKey = klines1mKey;
      cachedKlines5m = aggregate5m(klines1m).slice(-CANDLES_5M);
    }
    const klines5m = cachedKlines5m;
    const lastPrice = (wsFresh ? wsPrice : null) || (fetchMap.lastPrice !== undefined ? results[fetchMap.lastPrice] : klines1m[klines1m.length - 1]?.close);

    if (lastPrice == null || !Number.isFinite(lastPrice)) {
      log.warn('No BTC price available from any source — skipping poll');
      return;
    }

    if (!klines5m || klines5m.length === 0) {
      log.warn('No 5m klines available yet');
      return;
    }

    const polyFetched = fetchMap.poly !== undefined ? results[fetchMap.poly] : null;
    if (polyFetched) applyPolySnapshot(polyFetched, now);
    const poly = polyFetched?.ok ? polyFetched : getPolySnapshotCache();

    // Funding rate — always null (blocked in user's region)
    const fundingRate = null;

    // ── 3a2. Sentiment signal (every 5 min, non-blocking) ──
    if (BOT_CONFIG.ai?.sentimentEnabled !== false && pollCounter % 100 === 0) {
      fetchSentiment().catch(() => {}); // fire-and-forget, cached
    }

    // ── 3b. USDC balance (every 30s — non-blocking) ──
    // Cooldown prevents stale on-chain USDC from overwriting internal bankroll after settlement.
    // Redeem takes ~60-90s (45s delay + tx), so 2 min is sufficient.
    // Previously 15min — way too long, bankroll stayed stale for 15 min after every settle.
    const SETTLEMENT_SYNC_COOLDOWN_MS = 2 * 60_000;
    const settlementCooldownActive = (now - getLastSettlementMs()) < SETTLEMENT_SYNC_COOLDOWN_MS;
    scheduleUsdcCheck({
      now, settlementCooldownActive, clientReady: isClientReady(),
      fetchBalance: getUsdcBalance, getBankroll, getCurrentPosition, getPendingCost,
    });

    // ── 3c. Auto force-sync every 10 min (bypasses cooldown, but guards open positions) ──
    // C1 FIX: Skip auto force-sync when a position is open to prevent overwriting bankroll
    // mid-trade. forceUsdcSync() calls setBankroll(onChain) without checking if a trade just
    // deducted from bankroll — this can restore the pre-trade amount and inflate the bankroll.
    const AUTO_FORCE_SYNC_INTERVAL_MS = 10 * 60_000;
    const _autoSyncPos = getCurrentPosition();
    const _autoSyncHasPos = _autoSyncPos != null && !_autoSyncPos.settled;
    if (isClientReady() && !_autoSyncHasPos && !isReconcileCooldownActive() && now - lastAutoForceSyncMs >= AUTO_FORCE_SYNC_INTERVAL_MS) {
      lastAutoForceSyncMs = now;
      forceUsdcSync(getUsdcBalance, getBankroll, setBankroll)
        .then(r => {
          if (r.ok && r.action === 'synced') {
            log.info(`Auto force-sync (10min): $${r.prev.toFixed(2)} → $${r.onChain.toFixed(2)} (drift $${r.drift.toFixed(2)})`);
          }
        })
        .catch(err => log.debug(`Auto force-sync error: ${err.message}`));
    }

    // ── 4. Market slug tracking + switch detection ──
    const marketSlug = poly?.ok ? String(poly.market?.slug ?? '') : '';
    const slugChanged =
      marketSlug !== '' &&
      currentMarketSlug !== null &&
      currentMarketSlug !== marketSlug;

    if (slugChanged) {
      const oldSlug = currentMarketSlug;
      log.info(`Market switched: "${oldSlug}" -> "${marketSlug}"`);
      marketTransitionMs = now;

      // Abort any pending settlement (e.g. handleExpiry oracle retries) → instant price_fallback.
      // Without this, oracle retries block trading for up to 83s on the new market.
      if (settlementPending && settlementAbort) {
        log.info('Aborting pending settlement — market switched, forcing price_fallback');
        settlementAbort.abort();
      }

      const pos = getCurrentPosition();
      if (pos && !settlementPending) {
        // Non-blocking: settlement runs in background while loop continues on new market.
        settlementPending = true;
        settlementAbort = new AbortController();
        const _saSwitch = makeSettlementActions();
        const switchCondId = pos.conditionId ?? currentConditionId; // this position's market, not the new one
        handleSwitch(
          { pos, oldSlug, currentConditionId, priceToBeat, now },
          {
            getLastSettled, setLastSettled,
            getOraclePrice: () => getPolyLivePrice() || getChainlinkWssPrice(),
            getBinancePrice,
          },
          _saSwitch,
          { signal: settlementAbort.signal, getCloseTwap: () => closeTwapFor(pos.marketSlug) },
        ).finally(() => {
          settlementPending = false; settlementAbort = null;
          triggerRedeem(15_000, switchCondId); // Auto-redeem after oracle settlement
          // RC5: If settlement used price_fallback, schedule fast reconcile to correct bankroll
          if (getLastSettlementSource() === 'price_fallback') {
            clearLastSettlementSource();
            setTimeout(() => reconcileNow().catch(e => log.debug(`Fast reconcile (switch): ${e.message}`)), 60_000);
          }
        });
      }

      verifyClosedMarketPtb(oldSlug); // no-op if the expiry path already scheduled it

      resetMarketCache();
      resetCutLossState();
      resetTakeProfitState();
      resetRecovery(); // Cancel any pending recovery on market switch
      clearPendingOrders(); // H2 audit fix: stale orders from previous market
      fokFallbackDeniedForSlug = null; // new market → fresh FOK/maker decision
      if (isLimitOrderActive()) {
        const limStatus = getLimitOrderStatus();
        try {
          const switchCancelResult = await cancelLimitOrder('market_switch', { cancelOrder, setPendingCost, getOrderById, getOrderStatus });
          if (switchCancelResult?.filledInstead && switchCancelResult.fillData) {
            const fd = switchCancelResult.fillData;
            log.warn(`PHANTOM FILL on market switch — recording position: ${fd.side} ${fd.size}@${(fd.price * 100).toFixed(1)}c`);
            recordTrade({
              side: fd.side, tokenId: fd.tokenId,
              conditionId: fd.conditionId,
              price: fd.price, size: fd.size,
              marketSlug: fd.marketSlug, orderId: fd.orderId,
              actualCost: fd.price * fd.size,
              isMaker: true,
            });
            recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug: fd.marketSlug, side: fd.side as 'UP' | 'DOWN' });
            confirmFill();
            captureEntrySnapshot({
              ...(fd.signalSnapshot ?? {}),   // decision-time block from placement
              side: fd.side, tokenPrice: fd.price, btcPrice: lastPrice,
              priceToBeat: priceToBeat?.value, marketSlug: fd.marketSlug,
              cost: fd.price * fd.size, size: fd.size,
              confidence: 'LIMIT_PHANTOM', phase: 'market_switch', reason: 'phantom_fill_market_switch',
              isMaker: true, fillModel: 'maker_join',
              estimatedMakerRebateUsd: estimatedMakerRebate(fd.size, fd.price),
              timeLeftMin, session: getSessionName(),
            });
            notify('warn',
              `🔴 PHANTOM FILL on market switch\n` +
              `Side: ${fd.side} | ${fd.size} shares @ ${(fd.price * 100).toFixed(1)}¢\n` +
              `Cost: $${(fd.price * fd.size).toFixed(2)}\n` +
              `Order was filled before cancel — position recorded`,
              { key: 'trade:limit:phantom' }).catch(e => log.debug(`Notify phantom: ${e.message}`));
          } else {
            // Notify user about market switch cancel (was silently dropped before)
            notify('info',
              `⏰ LIMIT ORDER EXPIRED (market switch)\n` +
              `Side: ${limStatus.side ?? '?'} | Was @ ${limStatus.targetPrice ? (limStatus.targetPrice * 100).toFixed(1) + '¢' : '?'}\n` +
              `Market ended — order cancelled\n` +
              `Bankroll: $${getBankroll().toFixed(2)}`,
              { key: 'trade:limit:cancel' }).catch(e => log.debug(`Notify limit switch cancel: ${e.message}`));
          }
        } catch (err) {
          log.warn(`Limit cancel on switch: ${err.message}`);
        }
      }
      resetLimitOrderState();
      resetLimitAttempts(); // New market = fresh limit order attempts
      resetDryRunMaker();
      resetFlow();
      resetSmartFlow();
      resetExecutionTiming();
      resetMarketTradeCount(oldSlug);
      onMarketSwitch(oldSlug, marketSlug);

      if (tiltMarketsLeft > 0) {
        tiltMarketsLeft--;
        log.info(`Tilt protection: ${tiltMarketsLeft} markets remaining (ML conf >= ${TILT_ML_CONF_MIN * 100}%)`);
      }
      entryRegime = null;

      // ── PTB resolution ──
      // Since 2026-08-07 the market settles on Chainlink's 60 s TWAP: the price to beat
      // is the TWAP tick stamped at the window start. The resolver waits for that tick
      // (~1 s), asks the socket for a replay if it is missing, and falls back to
      // Polymarket's TWAP openPrice. Everything else below is an approximation or a
      // late confirmation; offerPtb() keeps whichever ranks highest (ptbSources.ts).
      const eventSlug = poly.market?.slug ?? marketSlug;
      const eventStartTime = poly.market?.eventStartTime;
      ptbMarketSlug = marketSlug;
      startExactPtbResolution(marketSlug, marketStartMs(marketSlug, eventStartTime));

      // Gamma eventMetadata.priceToBeat — exact, but only filled after the window closes.
      const gammaPtb = Number(poly.eventMetadata?.priceToBeat);
      if (Number.isFinite(gammaPtb) && gammaPtb >= ACTIVE_ASSET_PROFILE.minReasonablePrice) offerPtb(marketSlug, gammaPtb, 'polymarket_gamma');

      // Chainlink Data Streams direct (dormant without credentials; its default feed is spot).
      if (eventStartTime && isDataStreamsConfigured()) {
        const targetSec = Math.floor(new Date(eventStartTime).getTime() / 1000);
        fetchDataStreamsReportAt(targetSec).then(result => {
          if (result?.price > 0) offerPtb(marketSlug, result.price, 'data_streams');
        }).catch(err => log.debug(`Data Streams PTB fetch failed: ${err.message}`));
      }

      // Event page scrape: the previous window's finalPrice is exact once published.
      fetchPolymarketPtb(eventSlug).then(result => {
        if (result?.priceToBeat > 0) offerPtb(marketSlug, result.priceToBeat, result.source);
      }).catch(err => log.debug(`Polymarket PTB scrape failed: ${err.message}`));

      // (The scheduled spot capture at the boundary is applied every poll, below.)

      // On-chain Data Feeds round — a coarse approximation, only if nothing better is held.
      if (eventStartTime) {
        const targetSec = Math.floor(new Date(eventStartTime).getTime() / 1000);
        fetchChainlinkAtTimestamp(targetSec).then(result => {
          if (result?.price > 0) offerPtb(marketSlug, result.price, 'chainlink_round', `${result.diff}s from start`);
        }).catch(err => log.debug(`Chainlink PTB fetch failed: ${err.message}`));
      }

      schedulePtbPageUpgrade(marketSlug);
    }

    // ── 4a2. Startup PTB resolution (first poll after restart) ──
    // slugChanged requires currentMarketSlug !== null — so it never fires on startup.
    // Without this, priceToBeat stays as 'oracle' (current live BTC price, not market-open price)
    // for the entire session after restart.
    if (!startupPtbFetched && marketSlug && currentMarketSlug === null) {
      startupPtbFetched = true;
      const startupEventSlug = poly.market?.slug ?? marketSlug;
      const startupEventStartTime = poly.market?.eventStartTime;
      log.info(`Startup PTB resolution for market: ${startupEventSlug}`);

      // Mid-window after a restart the TWAP tick is past the socket's replay, so the
      // resolver goes to Polymarket's TWAP openPrice straight away.
      ptbMarketSlug = marketSlug;
      startExactPtbResolution(marketSlug, marketStartMs(marketSlug, startupEventStartTime));

      if (startupEventStartTime && isDataStreamsConfigured()) {
        const targetSec = Math.floor(new Date(startupEventStartTime).getTime() / 1000);
        fetchDataStreamsReportAt(targetSec).then(result => {
          if (result?.price > 0) offerPtb(marketSlug, result.price, 'data_streams', 'startup');
        }).catch(err => log.debug(`Startup Data Streams PTB failed: ${err.message}`));
      }

      fetchPolymarketPtb(startupEventSlug).then(result => {
        if (result?.priceToBeat > 0) offerPtb(marketSlug, result.priceToBeat, result.source, 'startup');
      }).catch(err => log.debug(`Startup PTB scrape failed: ${err.message}`));

      if (startupEventStartTime) {
        const targetSec = Math.floor(new Date(startupEventStartTime).getTime() / 1000);
        fetchChainlinkAtTimestamp(targetSec).then(result => {
          if (result?.price > 0) offerPtb(marketSlug, result.price, 'chainlink_round', `startup, ${result.diff}s from start`);
        }).catch(err => log.debug(`Startup Chainlink PTB failed: ${err.message}`));
      }

      schedulePtbPageUpgrade(marketSlug);
    }

    if (marketSlug) currentMarketSlug = marketSlug;

    // ── 4b. Stale position recovery (bot restart with position from past market) ──
    const stalePos = getCurrentPosition();
    if (stalePos && !stalePos.settled && currentMarketSlug && stalePos.marketSlug !== currentMarketSlug && !settlementPending) {
      // Non-blocking: stale position recovery runs in background.
      settlementPending = true;
      settlementAbort = new AbortController();
      const _saStale = makeSettlementActions();
      handleStalePosition(
        { pos: stalePos, currentMarketSlug, now },
        {
          getLastSettled,
          getOraclePrice: () => getPolyLivePrice() || getChainlinkWssPrice(),
          getBinancePrice,
        },
        _saStale,
        { signal: settlementAbort.signal },
      ).finally(() => {
        settlementPending = false;
        settlementAbort = null;
        triggerRedeem(15_000, stalePos?.conditionId); // Auto-redeem after stale position settlement
        resetCutLossState();
        resetTakeProfitState();
        resetRecovery(); // Cancel any pending recovery on stale position recovery
        resetLimitOrderState();
      });
    }

    if (!poly?.ok) {
      log.warn(`Polymarket: ${poly?.reason ?? 'no snapshot'}`);
      return;
    }

    // The loop has a market snapshot and is running. Advance the same durable
    // heartbeat the watchdog reads before any hold/confirmation/expiry return,
    // so a normal 180-poll signal-confirmation hold is not a restart trigger.
    recordPollHeartbeat();

    // Notify CLOB WS of token IDs
    if (poly.tokens && !tokenIdsNotified) {
      setTokenIds(poly.tokens.upTokenId, poly.tokens.downTokenId);
      tokenIdsNotified = true;
    }
    // Market tape (own socket, never throws): a no-op unless the market changed.
    if (poly.tokens?.upTokenId && poly.tokens?.downTokenId && marketSlug) {
      const startMs = poly.market?.eventStartTime ? new Date(poly.market.eventStartTime).getTime() : NaN;
      const endMs = poly.market?.endDate ? new Date(poly.market.endDate).getTime() : NaN;
      setTapeMarket({
        slug: marketSlug,
        conditionId: poly.market?.conditionId ?? null,
        upTokenId: poly.tokens.upTokenId,
        downTokenId: poly.tokens.downTokenId,
        startMs: Number.isFinite(startMs) ? startMs : null,
        endMs: Number.isFinite(endMs) ? endMs : null,
      });
    }

    // ── 5. Compute all signals ──
    const feedbackStats = getAccuracyStats();
    const settlementMs = poly.market?.endDate ? new Date(poly.market.endDate).getTime() : null;
    const settlementLeftMin = settlementMs ? (settlementMs - Date.now()) / 60_000 : null;
    // timeLeftMin forward-declared at try-block start (audit fix Tier-1 2026-05-14).
    // Reassign here as the canonical value.
    timeLeftMin = settlementLeftMin ?? timing.remainingMinutes;

    // Market transition guard
    const inTransition = marketTransitionMs > 0 && (now - marketTransitionMs) < MARKET_TRANSITION_GRACE_MS;
    if (inTransition) {
      const elapsed = ((now - marketTransitionMs) / 1000).toFixed(1);
      log.info(`Market transition grace: ${elapsed}s / ${MARKET_TRANSITION_GRACE_MS / 1000}s — skipping prediction (WS syncing)`);
      broadcast({
        paused: false, ts: now, pollCounter, btcPrice: lastPrice, dryRun: BOT_CONFIG.dryRun,
        stats: getStats(), bankroll: getBankroll(), marketSlug, marketTransition: true,
        transitionElapsedMs: now - marketTransitionMs,
      });
      return;
    }

    // Is the CLOB book good enough to price off? A quiet book is NOT a stale
    // one — see clobFreshness.ts for why conflating the two was expensive.
    const clobFeed = evaluateClobFeed(getClobFeedHealth());

    // Feed-health guard (rate-limited, transition-based): PTB not exact, PolyBolt
    // disconnected/stale, CLOB book down. Never throws into the poll loop.
    const feedHealth = getTwapFeedHealth();
    checkFeedAlerts({
      now,
      slug: marketSlug,
      marketAgeSec: timeLeftMin != null ? Math.max(0, 900 - timeLeftMin * 60) : null,
      ptbExact: isExactPtbSource(priceToBeat.source),
      ptbSource: priceToBeat.source,
      twapMode: (feedHealth as { mode?: string } | null)?.mode ?? null,
      twapConnected: (feedHealth as { connected?: boolean } | null)?.connected === true,
      twapLastTickAgeMs: (() => {
        const ts = (feedHealth as { lastTick?: { ts?: number } } | null)?.lastTick?.ts;
        return ts ? Math.max(0, Date.now() - Number(ts)) : null;
      })(),
      twapEntitlementBlocked: (feedHealth as { entitlementBlocked?: boolean } | null)?.entitlementBlocked === true,
      clobStatus: clobFeed.status,
    });

    // Get smart flow signal from PREVIOUS poll cycle (point-in-time correct for ML features)
    const smartFlowSignalForML = getSmartFlowSignal();

    // Apply scheduled WS capture every poll (handles race condition: setTimeout fires after market switch check)
    // The scheduled price is FOR the new market (captured at endDate = next market's startTime).
    // Only apply when the NEW market is detected (priceToBeat.slug !== marketSlug) — i.e. on first polls of new market.
    if (ptbScheduledPrice?.price > 0 && marketSlug && priceToBeat.slug !== marketSlug) {
      const age = Date.now() - ptbScheduledPrice.capturedAt;
      if (age < 60_000) {
        // Spot at the boundary: a placeholder until the TWAP tick lands (~1 s), never exact.
        offerPtb(marketSlug, ptbScheduledPrice.price, 'scheduled_ws', `spot, captured ${(age / 1000).toFixed(1)}s ago`);
      }
      ptbScheduledPrice = null;
    }

    // What BTC is compared with the price to beat by: a Chainlink-based estimate of
    // the settlement TWAP (engines/settlePrice.ts). Binance ran ~$24 above Chainlink
    // on the 2026-09 tape, so Binance − PTB read every window as more bullish than it was.
    const polySpotIsPyth = getPolyBoltSpotHealth()?.provider === 'pyth';
    const twapOffsetMs = polySpotIsPyth ? PYTH_TWAP_OFFSET_MS : CHAINLINK_TWAP_OFFSET_MS;
    const getCompositeRawTicks = (fromMs: number, toMs: number) => {
      const pythTicks = getSpotTicksBetween(fromMs, toMs);
      if (!polySpotIsPyth) return pythTicks;
      const cbTicks = getCoinbaseTicksBetween(fromMs - 10_000, toMs);
      return blendSpotTicks(pythTicks, cbTicks, PYTH_COMPOSITE_WEIGHT);
    };
    if (
      polySpotIsPyth &&
      marketSlug &&
      priceToBeat.slug === marketSlug &&
      isExactPtbSource(priceToBeat.source) &&
      priceToBeat.value != null &&
      priceToBeat.value > 0 &&
      currentMarketEndMs != null
    ) {
      const windowStartMs = currentMarketEndMs - (CONFIG.candleWindowMinutes || 15) * 60_000;
      const ptbSettledForAnchor =
        priceToBeat.source !== 'polymarket_twap_api' ||
        now - windowStartMs >= PTB_RESOLVER_TIMING.RESYNC_AFTER_MS + 3_000;
      const cbWindowTicks = ptbSettledForAnchor
        ? getCoinbaseTicksBetween(windowStartMs - 76_000, windowStartMs + 2_000)
        : [];
      const obsOffset = ptbSettledForAnchor
        ? pythAnchorOffset.observeBoundary({
            slug: marketSlug,
            windowStartMs,
            exactPtb: priceToBeat.value,
            spotTicks: blendSpotTicks(
              getSpotTicksBetween(windowStartMs - 66_000, windowStartMs + 2_000),
              cbWindowTicks,
              PYTH_COMPOSITE_WEIGHT,
            ),
            windowOffsetMs: twapOffsetMs,
          })
        : null;
      if (obsOffset != null) {
        const blendTag = cbWindowTicks.length >= 25 ? 'Pyth70+CB30' : 'Pyth100';
        log.info(
          `[AnchorCalib] ${blendTag}→Chainlink offset on ${marketSlug}: ` +
          `${obsOffset >= 0 ? '+' : ''}${obsOffset.toFixed(4)} ` +
          `(median=${pythAnchorOffset.getOffset().toFixed(4)}, n=${pythAnchorOffset.getSamples()}, lag=${twapOffsetMs / 1000}s)`,
        );
      }
    }
    const pythOffset = polySpotIsPyth ? pythAnchorOffset.getOffset() : 0;
    const getCalibratedSpotTicks = (fromMs: number, toMs: number) =>
      shiftSpotTicks(getCompositeRawTicks(fromMs, toMs), pythOffset);

    const cbPrice = getCoinbasePrice();
    const cbFresh = Boolean(cbPrice != null && isCoinbaseConnected() && (Date.now() - getCoinbaseLastMsgTime() < 10_000));
    const polyLiveUpdateMs = getPolyLiveLastUpdate();
    const polyLiveRaw = polyLiveUpdateMs && Date.now() - polyLiveUpdateMs < 10_000
      ? getPolyLivePrice()
      : null;
    const polyLiveCompositeRaw = polySpotIsPyth && cbFresh
      ? blendSpotPrice(polyLiveRaw, cbPrice, PYTH_COMPOSITE_WEIGHT)
      : polyLiveRaw;
    const polyLiveFresh = polyLiveCompositeRaw != null ? (polyLiveCompositeRaw - pythOffset) : null;
    const clWssUpdateMs = getChainlinkWssLastUpdate();
    const clWssFresh = isChainlinkWssConnected() && clWssUpdateMs && Date.now() - clWssUpdateMs < 15_000
      ? getChainlinkWssPrice()
      : null;
    const clSpot = polyLiveFresh ?? clWssFresh;
    const clUpdateMs = polyLiveFresh != null ? (polyLiveUpdateMs ?? 0) : (clWssFresh != null ? (clWssUpdateMs ?? 0) : 0);
    const nowcastCl = chainlinkNowcastTracker.update(
      clSpot,
      clUpdateMs,
      wsFresh ? lastPrice : null,
      cbFresh ? cbPrice : null,
    );
    if (wsFresh && clSpot != null) basisTracker.update(lastPrice, clSpot);
    const kalmanSnapshot = kinematicKalman.update(
      clSpot ?? (wsFresh ? lastPrice : null),
      now,
      wsFresh ? lastPrice : null,
      clSpot,
    );
    const settle = estimateSettlePrice({
      nowMs: now, endMs: currentMarketEndMs, spot: clSpot,
      spotTicks: currentMarketEndMs ? getCalibratedSpotTicks(currentMarketEndMs - 65_000, now) : [],
      binance: lastPrice, basis: basisTracker.get(),
      windowOffsetMs: twapOffsetMs,
    });
    const settlePrice = settle.price ?? lastPrice;
    if (settle.price != null) settleHistory.add(now, settle.price);

    refreshDeribitIv(now);
    const deribitIv = getDeribitIvSnapshot(lastPrice, now);

    const sig = computeSignals({
      settlePrice,
      klines1m, klines5m, lastPrice, poly, priceToBeat, marketSlug, now,
      clobUsable: clobFeed.usable,
      clobQuietMs: Number.isFinite(clobFeed.quietMs) ? clobFeed.quietMs : null,
      getClobUpPrice, getClobDownPrice, getClobOrderbook, getClobRecentTrades,
      feedbackStats, timeLeftMin,
      candleWindowMinutes: CONFIG.candleWindowMinutes,
      getMLPrediction, fundingRate,
      smartFlowSignal: smartFlowSignalForML,
      oraclePrice: polyLiveFresh ?? getChainlinkWssPrice(),
      featurePipeline: getFeaturePipeline(),
      spotTicks: getCalibratedSpotTicks(now - 121_000, now),
      marketEndMs: currentMarketEndMs,
    });

    // Update priceToBeat from signal computation
    priceToBeat = sig.updatedPriceToBeat;

    const {
      ind: sigInd,
      vwapNow, vwapDist, vwapSlope, rsiNow, rsiSlope,
      macd, consec, vwapCrossCount,
      bb, atr, volDelta, emaCross, stochRsi,
      volumeRecent, volumeAvg, failedVwapReclaim,
      regimeInfo, lastClose, delta1m, delta3m,
      volProfile, realizedVol, multiTfConfirm,
      momentum5CandleSlope, volatilityChangeRatio, priceConsistency,
      useClobWs, marketUp, marketDown,
      orderbookUp, orderbookDown, orderbookSignal,
      arb, obFlow, marketPriceMomentum, leadLagImpulse,
      pathEfficiency, peakUpGapRatio, peakDownGapRatio,
      scored, timeAware, ruleEdge,
      mlResult, mlAgreesWithRules,
      session, crossFeed, v4Signals,
      mcResult: mcResultRaw,
    } = sig;
    let ensembleUp = sig.ensembleUp;
    let ensembleDown = sig.ensembleDown;
    let edge = sig.edge;

    // Null out MC when disabled — prevents noise from GBM random walk affecting sizing/gates
    const mcResult = BOT_CONFIG.monteCarlo.enabled ? mcResultRaw : null;

    // ── 5a0. LLM Regime snapshot feed (throttled — every ~50 polls, cheap storage) ──
    // The classifier reads this snapshot on its own 5-min cadence. Calling every ~50 polls
    // (~2.5s at 50ms POLL_MS) keeps it fresh without hot-path cost.
    if (BOT_CONFIG.llmRegime?.enabled && pollCounter % 50 === 0) {
      try {
        const etHourNow = parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }), 10);
        const etDow = new Date().toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short' });
        const delta1mPct = (lastPrice && delta1m != null) ? (delta1m / lastPrice) * 100 : null;
        const delta3mPct = (lastPrice && delta3m != null) ? (delta3m / lastPrice) * 100 : null;
        setLLMRegimeSnapshot({
          btcPrice: lastPrice,
          delta1mPct,
          delta3mPct,
          atrRatio: atr?.atrRatio ?? null,
          regime: regimeInfo?.regime ?? null,
          rsi: rsiNow,
          macdHist: macd?.hist ?? null,
          vwapDist,
          emaCross: emaCross?.cross ?? null,
          session: getSessionName(),
          etHour: etHourNow,
          dayOfWeek: etDow,
          consecutiveLosses: getConsecutiveLosses(),
          recentWr: null, // filled by journalAnalytics if available — optional
        });
      } catch { /* non-fatal */ }
    }

    // ── 5a. Smart money flow update (time-windowed CLOB flow) ──
    updateSmartFlow({
      marketSlug,
      timeLeftMin,
      imbalanceDelta: obFlow.imbalanceDelta ?? 0,
      flowSignal: obFlow.flowSignal ?? 'NEUTRAL',
      marketUpPrice: marketUp,
    });
    const smartFlowSignal = getSmartFlowSignal();
    const entryTimingScore = getEntryTimingScore(timeLeftMin);

    // ── 5a2. Execution timing tick recording ──
    if (orderbookUp?.spread != null) recordSpreadTick(orderbookUp.spread);
    if (volumeRecent != null) recordVolumeTick(volumeRecent);

    // ── 5b. Signal flip tracking (anti-whipsaw) ──
    const currentSide = ensembleUp >= 0.5 ? 'UP' : 'DOWN';
    const recentFlipCount = trackSignal(currentSide, now);

    if (arb.found) {
      log.info(
        `ARB DETECTED: buy UP@${arb.askUp.toFixed(3)} + DOWN@${arb.askDown.toFixed(3)} ` +
        `= $${arb.totalCost.toFixed(4)} -> profit $${arb.netProfit.toFixed(4)} (${arb.profitPct.toFixed(1)}%)` +
        (arb.spreadHealthy ? '' : ' [SPREAD UNHEALTHY]')
      );
    }

    // ── Log real Polymarket data for ML training ──
    if (shouldLogPoly() && lastPrice && marketSlug) {
      logPolySnapshot({
        btcPrice: lastPrice, priceToBeat: priceToBeat.value, marketSlug,
        marketUp, marketDown, marketPriceMomentum,
        orderbookImbalance: orderbookSignal?.imbalance,
        spreadPct: orderbookUp?.spread,
        rsi: rsiNow, rsiSlope, macdHist: macd?.hist, macdLine: macd?.line,
        vwapNow, vwapSlope, haColor: consec.color, haCount: consec.count,
        delta1m, delta3m, volumeRecent, volumeAvg,
        regime: regimeInfo.regime, regimeConfidence: regimeInfo.confidence,
        timeLeftMin,
        bbWidth: bb?.width, bbPercentB: bb?.percentB,
        bbSqueeze: bb?.squeeze, bbSqueezeIntensity: bb?.squeezeIntensity,
        atrPct: atr?.atrPct, atrRatio: atr?.atrRatio,
        volDeltaBuyRatio: volDelta?.buyRatio, volDeltaAccel: volDelta?.deltaAccel,
        emaDistPct: emaCross?.distancePct,
        emaCrossSignal: emaCross?.cross === 'BULL_CROSS' ? 1 : emaCross?.cross === 'BEAR_CROSS' ? -1 : 0,
        stochK: stochRsi?.k, stochKD: stochRsi ? (stochRsi.k - stochRsi.d) : null,
        vwapCrossCount, multiTfAgreement: multiTfConfirm?.agreement,
        failedVwapReclaim, fundingRate: null,
        momentum5CandleSlope, volatilityChangeRatio, priceConsistency,
        ruleEdge: Math.max(ruleEdge.edgeUp ?? 0, ruleEdge.edgeDown ?? 0),
        ensembleUp, mlProbUp: mlResult.mlProbUp, mlConfidence: mlResult.mlConfidence,
        smartFlowDirection: smartFlowSignal.direction,
        smartFlowStrength: smartFlowSignal.strength,
        smartFlowEarlyFlow: smartFlowSignal.earlyFlow,
        smartFlowWindow: smartFlowSignal.window,
      });
    }

    // ── 6. Emergency circuit breaker re-evaluation with open position ──
    // Audit fix M: Check if approaching circuit breaker thresholds while holding a position.
    // Triggers emergency cut-loss at 90% of thresholds to ensure we can actually exit before halt.
    const emergencyPos = getCurrentPosition();
    if (emergencyPos && !emergencyPos.settled && emergencyPos.side !== 'ARB') {
      const emergencyCheck = shouldEmergencyCut({
        dailyPnLPct: getDailyPnLPct(),
        drawdownPct: getDrawdownPct(),
      });
      if (emergencyCheck.shouldCut) {
        log.warn(`EMERGENCY CUT triggered: ${emergencyCheck.reason}`);
        const emTokenBook = emergencyPos.side === 'UP' ? orderbookUp : orderbookDown;
        const emBestBid = emTokenBook?.bids?.[0]?.price ?? null;
        if (emBestBid && acquireSellLock('emergency_cut')) {
          try {
            // Fix C1+C2: correct args — closePosition(tokenId, size, price) not (position, bid, slippage)
            // Apply 3% slippage to bestBid price for aggressive emergency fill
            const emSellPrice = Math.max(0.01, Math.round(emBestBid * 0.97 * 1000) / 1000);
            const result = await closePosition(emergencyPos.tokenId, emergencyPos.size, emSellPrice);
            // closePosition returns takingAmount (USDC received), not .success flag
            const emRecovery = parseClobAmount(result?.takingAmount, emSellPrice * emergencyPos.size);
            if (emRecovery !== null) {
              // Fee follows the match (takingAmount / makingAmount), not the minimum.
              const emFilled = parseClobAmount(result?.makingAmount, emergencyPos.size);
              const emExitFee = sellFillFee(emRecovery, emFilled, emSellPrice, emergencyPos.size);
              settleTradeEarlyExit(emRecovery, emExitFee);
              writeJournalEntry({ outcome: 'EMERGENCY_CUT', pnl: earlyExitPnl(emergencyPos, emRecovery, emExitFee), exitData: { reason: emergencyCheck.reason } });
              clearEntrySnapshot();
              resetCutLossState();
              resetTakeProfitState();
              resetRecovery(); // Emergency cut cancels any pending recovery
              resetLimitOrderState();
              notify('critical', `EMERGENCY CUT: ${escapeHtml(emergencyCheck.reason)} | Recovered $${emRecovery.toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(emergencyPos.marketSlug)}">View Market</a>`);
            }
          } finally { releaseSellLock(); }
        }
      }
    }

    // ── 6b. Smart money sell-first check ──
    // DISABLED by default — data 2026-02-24: -$2.68 loss from 3 trades.
    // Smart flow accuracy only 56% in late window. Settlement WR 71.1% beats early sell at loss.
    // Enable with SMART_SELL_FIRST_ENABLED=true in .env if flow model improves.
    let smartSellTriggered = false;
    const sfPos = getCurrentPosition();
    const smartSellFirstEnabled = process.env.SMART_SELL_FIRST_ENABLED === 'true';
    // Bug 1 fix: require fillConfirmed — don't try to sell tokens not yet confirmed on-chain
    if (smartSellFirstEnabled && sfPos && !sfPos.settled && sfPos.fillConfirmed && sfPos.side !== 'ARB') {
      const sfFlowAgrees = smartFlowSignal.agreesWithSide?.(sfPos.side) ?? true;
      const sfTokenPrice = sfPos.side === 'UP' ? marketUp : marketDown;
      const sfTokenBook = sfPos.side === 'UP' ? orderbookUp : orderbookDown;
      const sfBestBid = sfTokenBook?.bestBid ?? sfTokenPrice;
      const sfHoldSec = (Date.now() - (sfPos.enteredAt ?? 0)) / 1000;

      // Trigger conditions: strong early flow disagrees + held for at least 60s + token not deeply profitable
      const sfGainPct = sfPos.price > 0 && sfTokenPrice ? ((sfTokenPrice - sfPos.price) / sfPos.price) * 100 : 0;
      if (
        !sfFlowAgrees &&
        smartFlowSignal.window === 'EARLY' &&
        smartFlowSignal.confidence > 0.5 &&
        smartFlowSignal.strength > 0.4 &&
        sfHoldSec > 60 &&
        sfGainPct < 15 // Don't sell if already deep in profit (let take-profit handle)
      ) {
        if (!acquireSellLock('smart_sell_first')) {
          log.info('Smart sell-first skipped — sell already in progress');
        } else {
          try {
            // Bug 4 fix: guard null price before proceeding (CLOB WS may be disconnected)
            const sfRawPrice = sfBestBid ?? sfTokenPrice;
            if (!sfRawPrice || !Number.isFinite(sfRawPrice)) {
              log.info('Smart sell-first skipped — no valid token price available');
              // H1 FIX: Do NOT throw here — throwing aborts the entire poll (steps 7-13 skipped,
              // no broadcast). Use early return via else-block; finally still releases sell lock.
            } else {
            smartSellTriggered = true;
            // Bug 3 fix: apply 1% slippage (same as take-profit) to improve FOK fill rate
            const sfSellPrice = Math.max(0.01, Math.round(sfRawPrice * 0.99 * 1000) / 1000);
            const sfSellSize = sfPos.size;
            const sfRecovery = sfSellPrice * sfSellSize;
            log.warn(
              `SMART SELL-FIRST: ${sfPos.side} position vs early flow ${smartFlowSignal.direction} ` +
              `(str=${smartFlowSignal.strength} conf=${smartFlowSignal.confidence}) | ` +
              `sell ${sfSellSize} @$${sfSellPrice.toFixed(3)} → recover $${sfRecovery.toFixed(2)}`
            );
            const sfExitData = {
              btcPrice: lastPrice, settlePrice, priceToBeat: priceToBeat.value,
              marketUp, marketDown, tokenPrice: sfTokenPrice,
              regime: regimeInfo?.regime, timeLeftMin,
              smartFlowDirection: smartFlowSignal.direction,
              smartFlowStrength: smartFlowSignal.strength,
            };
            if (BOT_CONFIG.dryRun) {
              const sfExitFee = takerFee(sfSellSize, sfSellPrice);
              const sfPnl = earlyExitPnl(sfPos, sfRecovery, sfExitFee);
              settleTradeEarlyExit(sfRecovery, sfExitFee);
              invalidateSync();
              writeJournalEntry({ outcome: 'SMART_SELL_FIRST', pnl: sfPnl, exitData: sfExitData });
              clearEntrySnapshot();
              resetCutLossState();
              resetTakeProfitState();
              resetRecovery(); // Smart sell cancels any pending recovery
              resetLimitOrderState();
              if (sfPnl < 0) recordLoss();
              notify('info', `SMART SELL-FIRST: ${sfPos.side} vs flow ${escapeHtml(smartFlowSignal.direction)} | P&L $${sfPnl.toFixed(2)} | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(sfPos.marketSlug)}">View Market</a>`);
            } else {
              try {
                const sfResult = await closePosition(sfPos.tokenId, sfSellSize, sfSellPrice);
                const sfActualRecovery = parseClobAmount(sfResult?.takingAmount, sfRecovery);
                const sfFilled = parseClobAmount(sfResult?.makingAmount, sfSellSize);
                const sfExitFee = sellFillFee(sfActualRecovery, sfFilled, sfSellPrice, sfSellSize);
                const sfPnl = earlyExitPnl(sfPos, sfActualRecovery, sfExitFee);
                settleTradeEarlyExit(sfActualRecovery, sfExitFee);
                invalidateSync();
                writeJournalEntry({ outcome: 'SMART_SELL_FIRST', pnl: sfPnl, exitData: { ...sfExitData, recovered: sfActualRecovery } });
                clearEntrySnapshot();
                resetCutLossState();
                resetTakeProfitState();
                resetRecovery(); // Smart sell cancels any pending recovery
                resetLimitOrderState();
                if (sfPnl < 0) recordLoss();
                notify('info', `SMART SELL-FIRST: ${sfPos.side} vs flow ${escapeHtml(smartFlowSignal.direction)} | P&L $${sfPnl.toFixed(2)} | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(sfPos.marketSlug)}">View Market</a>`);
              } catch (err) {
                log.warn(`Smart sell-first FAILED: ${err.stack || err.message}`);
                smartSellTriggered = false;
              }
            }
            } // close else { smartSellTriggered = true; ... } (H1 FIX)
          } finally { releaseSellLock(); }
        }
      }
    }

    // ── Fix C1: Auto-confirm fill if position held >= 90s — now with on-chain verification ──
    // Covers: fill tracker timeout, bot restart with unconfirmed position, CLOB API errors.
    // 90s < minHoldSec (240s) so cut-loss can evaluate immediately after auto-confirmation.
    // C1 FIX: Verify tokens exist on-chain before confirming — prevents phantom positions.
    {
      const autoPos = getCurrentPosition();
      if (autoPos && !autoPos.settled && !autoPos.fillConfirmed && autoPos.side !== 'ARB') {
        const holdSec = (Date.now() - (autoPos.enteredAt ?? 0)) / 1000;
        if (holdSec >= 90) {
          let onChainVerified = false;
          if (isClientReady() && autoPos.tokenId) {
            try {
              const balInfo = await getConditionalTokenBalance(autoPos.tokenId);
              if (balInfo && balInfo.balance > 0) {
                onChainVerified = true;
                log.info(`Auto-confirm: on-chain balance verified (${balInfo.balance.toFixed(4)} tokens)`);
              } else {
                log.warn(`Auto-confirm BLOCKED: no tokens on-chain for ${autoPos.tokenId.slice(0, 12)}... — phantom position, unwinding`);
                unwindPosition();
                writeJournalEntry({ outcome: 'UNWIND', pnl: 0, exitData: { reason: 'auto_confirm_no_tokens' } });
                clearEntrySnapshot();
              }
            } catch (err) {
              onChainVerified = true; // Balance check failed — confirm conservatively
              log.warn(`Auto-confirm: on-chain check failed (${err.message}) — confirming conservatively`);
            }
          } else {
            onChainVerified = true; // Client not ready — confirm conservatively
          }
          if (onChainVerified) {
            log.warn(`Auto-confirm fill: ${autoPos.side} held ${holdSec.toFixed(0)}s without CLOB verification — confirmed${isClientReady() ? ' (on-chain verified)' : ' (conservative)'}`);
            confirmFill();
          }
        }
      }
    }

    // ── 6c. Cut-loss check (skip ARB — guaranteed profit, never cut) ──
    const pos = getCurrentPosition();
    const isPreMarketPos = pos && isPreMarketPosition(marketSlug);
    if (pos && !pos.settled) {
      const tokenPrice = pos.side === 'UP' ? marketUp : marketDown;
      updatePositionMarketPrice(tokenPrice); // Fix M: keep mark-to-market drawdown current
      if (pos.side === 'UP' || pos.side === 'DOWN') {
        sampleMarkout({ marketSlug: pos.marketSlug, side: pos.side, currentTokenPrice: tokenPrice, now });
      }
    }
    if (pos && !pos.settled && pos.side !== 'ARB' && !smartSellTriggered && !isPreMarketPos) {
      const tokenPrice = pos.side === 'UP' ? marketUp : marketDown;
      const tokenBook = pos.side === 'UP' ? orderbookUp : orderbookDown;

      const cutResult = evaluateCutLoss({
        position: pos, currentTokenPrice: tokenPrice,
        orderbook: tokenBook, timeLeftMin,
        btcPrice: settlePrice,
        priceToBeat: priceToBeat.value,
        modelProbability: pos.side === 'UP' ? ensembleUp : ensembleDown,
        mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
        mlSide: mlResult.available ? mlResult.mlSide : null,
        regime: regimeInfo?.regime ?? 'moderate',
        entryRegime,
        btcDelta1m: delta1m,
        atrRatio: atr?.atrRatio ?? null,
      });

      // Log active cut-loss diagnostics at most every 10s (skip when cut-loss is disabled).
      if (cutResult.reason !== 'disabled' && Date.now() - lastCutLossLogMs >= 10_000) {
        lastCutLossLogMs = Date.now();
        const ep = pos.price;
        const dropPct = ep > 0 && tokenPrice != null
          ? (((ep - tokenPrice) / ep) * 100).toFixed(1) : '?';
        const btcDist = settlePrice && priceToBeat.value
          ? (Math.abs((settlePrice - priceToBeat.value) / priceToBeat.value) * 100).toFixed(3) : '?';
        const btcSide = settlePrice && priceToBeat.value
          ? (pos.side === 'UP' ? settlePrice >= priceToBeat.value : settlePrice < priceToBeat.value) ? 'WIN' : 'LOSE'
          : '?';
        log.info(
          `CutLoss: ${cutResult.reason} | ${pos.side} drop=${dropPct}% | ` +
          `BTC ${btcSide} dist=${btcDist}% | d1m=$${(delta1m ?? 0).toFixed(1)} | ` +
          `ATR=${(atr?.atrRatio ?? 0).toFixed(2)} | ${regimeInfo?.regime ?? '?'}${entryRegime && entryRegime !== regimeInfo?.regime ? `(was ${entryRegime})` : ''} | ` +
          `EV(hold)=${((pos.side === 'UP' ? ensembleUp : ensembleDown) * 100).toFixed(0)}% vs token=${(tokenPrice * 100).toFixed(0)}¢`
        );
      }

      if (cutResult.shouldCut) {
        if (!acquireSellLock('cut_loss')) {
          log.info('Cut-loss skipped — sell already in progress (dashboard?)');
        } else {
          try {
            const sellSize = pos.size;
            log.warn(
              `CUT-LOSS v4: ${pos.side} drop ${cutResult.dropPct.toFixed(1)}% | ` +
              `sell ${sellSize} shares @$${cutResult.sellPrice.toFixed(3)} | ` +
              `recover $${cutResult.recoveryAmount.toFixed(2)} of $${pos.cost.toFixed(2)}` +
              `${cutResult.urgency === 'crash' ? ` [${cutResult.reason}]` : ''}`
            );
            const exitData = {
              btcPrice: lastPrice, settlePrice, priceToBeat: priceToBeat.value,
              marketUp, marketDown, tokenPrice,
              regime: regimeInfo?.regime, regimeConfidence: regimeInfo?.confidence,
              entryRegime,
              rsiNow, vwapDist, timeLeftMin,
              cutLossDropPct: cutResult.dropPct,
              diagnostics: cutResult.diagnostics,
            };

            if (BOT_CONFIG.dryRun) {
              const recovery = cutResult.sellPrice * sellSize;
              const cutExitFee = takerFee(sellSize, cutResult.sellPrice);
              const cutPnl = earlyExitPnl(pos, recovery, cutExitFee);
              settleTradeEarlyExit(recovery, cutExitFee);
              invalidateSync();
              writeJournalEntry({ outcome: 'CUT_LOSS', pnl: cutPnl, exitData: { ...exitData, cutLossRecovered: recovery } });
              clearEntrySnapshot();
              resetCutLossState();
              resetTakeProfitState();
              resetLimitOrderState();
              // Trigger recovery buy sampling (captures side/token before pos is cleared)
              recoveryOnCutLoss({ side: pos.side, tokenId: pos.tokenId, conditionId: pos.conditionId, marketSlug: pos.marketSlug });
              if (cutPnl < 0) {
                recordLoss();
                tiltMarketsLeft = TILT_MARKETS + 1;
                log.info(`Tilt protection activated: ML conf >= ${TILT_ML_CONF_MIN * 100}% for next ${TILT_MARKETS} markets`);
                notify('warn', `CUT-LOSS: ${pos.side} P&L $${cutPnl.toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(pos.marketSlug)}">View Market</a>`);
              }
            } else {
              recordSellAttempt();
              try {
                const sellResult = await closePosition(pos.tokenId, sellSize, cutResult.sellPrice);
                const actualRecovery = parseClobAmount(sellResult?.takingAmount, cutResult.sellPrice * sellSize);
                const cutFilled = parseClobAmount(sellResult?.makingAmount, sellSize);
                const cutExitFee = sellFillFee(actualRecovery, cutFilled, cutResult.sellPrice, sellSize);
                const cutPnl = earlyExitPnl(pos, actualRecovery, cutExitFee);
                settleTradeEarlyExit(actualRecovery, cutExitFee);
                invalidateSync();
                writeJournalEntry({ outcome: 'CUT_LOSS', pnl: cutPnl, exitData: { ...exitData, cutLossRecovered: actualRecovery } });
                clearEntrySnapshot();
                resetCutLossState();
                resetTakeProfitState();
                resetLimitOrderState();
                // Trigger recovery buy sampling (captures side/token before pos is cleared)
                recoveryOnCutLoss({ side: pos.side, tokenId: pos.tokenId, conditionId: pos.conditionId, marketSlug: pos.marketSlug });
                if (cutPnl < 0) {
                  recordLoss();
                  tiltMarketsLeft = TILT_MARKETS + 1;
                  log.info(`Tilt protection activated: ML conf >= ${TILT_ML_CONF_MIN * 100}% for next ${TILT_MARKETS} markets`);
                  notify('warn', `CUT-LOSS: ${pos.side} P&L $${cutPnl.toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(pos.marketSlug)}">View Market</a>`);
                }
              } catch (err) {
                if (err.message === 'no_tokens_on_chain') {
                  // Phantom position: tokens never received or already redeemed on-chain.
                  // Unwind state to prevent infinite cut-loss retry loops.
                  log.error(`CUT-LOSS: Phantom position — no tokens found on-chain. Unwinding position state (loss=$${pos.cost.toFixed(2)})`);
                  settleTradeEarlyExit(0); // 0 recovery
                  invalidateSync();
                  writeJournalEntry({ outcome: 'PHANTOM_LOSS', pnl: earlyExitPnl(pos, 0), exitData: { ...exitData, reason: 'no_tokens_on_chain' } });
                  clearEntrySnapshot();
                  resetCutLossState();
                  resetTakeProfitState();
                  resetLimitOrderState();
                  recordLoss();
                  tiltMarketsLeft = TILT_MARKETS + 1;
                  notify('critical', `PHANTOM POSITION: tokens not found on-chain. State unwound. Loss -$${pos.cost.toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(pos.marketSlug)}">View Market</a>`);
                } else {
                  log.warn(`Cut-loss sell FAILED: ${err.stack || err.message}`);
                  resetCutConfirm();
                }
              }
            }
          } finally { releaseSellLock(); }
        }
      }
    }

    // ── 6d. Take-profit check (C5 fix: uses same sell lock as cut-loss/dashboard) ──
    // evaluateTakeProfit() returns no('disabled') immediately when takeProfit.enabled=false.
    // Wired here so if ever enabled, race safety is already guaranteed via acquireSellLock.
    const tpPos = getCurrentPosition();
    if (tpPos && !tpPos.settled && tpPos.side !== 'ARB' && !smartSellTriggered) {
      const tpTokenPrice = tpPos.side === 'UP' ? marketUp : marketDown;
      const tpTokenBook = tpPos.side === 'UP' ? orderbookUp : orderbookDown;
      // v2: Pass entry snapshot data for entry-relative comparison
      const tpSnap = getEntrySnapshot();
      const tpEntryProb = tpSnap
        ? (tpPos.side === 'UP' ? tpSnap.ensembleUp : (1 - (tpSnap.ensembleUp ?? 0.5)))
        : null;
      const tpBestEdge = tpPos.side === 'UP' ? (edge.edgeUp ?? null) : (edge.edgeDown ?? null);
      const tpResult = evaluateTakeProfit({
        position: tpPos, currentTokenPrice: tpTokenPrice,
        orderbook: tpTokenBook, timeLeftMin,
        modelProbability: tpPos.side === 'UP' ? ensembleUp : ensembleDown,
        mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
        mlSide: mlResult.available ? mlResult.mlSide : null,
        regime: regimeInfo?.regime ?? 'moderate',
        entryRegime,
        btcDelta1m: delta1m,
        entryEnsembleProb: tpEntryProb,
        bestEdge: tpBestEdge,
      });

      if (tpResult.shouldTakeProfit) {
        if (!acquireSellLock('take_profit')) {
          log.info('Take-profit skipped — sell already in progress');
        } else {
          try {
            const tpSellSize = tpPos.size;
            log.info(
              `TAKE-PROFIT: ${tpPos.side} gain ${tpResult.gainPct.toFixed(1)}% | ` +
              `sell ${tpSellSize} shares @$${tpResult.sellPrice.toFixed(3)} | ` +
              `recover $${tpResult.recoveryAmount.toFixed(2)} | ${tpResult.reason}`
            );
            const tpExitData = { gainPct: tpResult.gainPct, weakeners: tpResult.weakeners, timeLeftMin };

            if (BOT_CONFIG.dryRun) {
              const tpExitFee = takerFee(tpSellSize, tpResult.sellPrice);
              const tpPnl = earlyExitPnl(tpPos, tpResult.recoveryAmount, tpExitFee);
              settleTradeEarlyExit(tpResult.recoveryAmount, tpExitFee);
              invalidateSync();
              writeJournalEntry({ outcome: 'TAKE_PROFIT', pnl: tpPnl, exitData: tpExitData });
              clearEntrySnapshot();
              resetCutLossState();
              resetTakeProfitState();
              resetRecovery(); // Take-profit cancels any pending recovery
              resetLimitOrderState();
              notify('info', `TAKE-PROFIT (dry): ${tpPos.side} +${tpResult.gainPct.toFixed(1)}% | P&L $${tpPnl.toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(tpPos.marketSlug)}">View Market</a>`);
            } else {
              try {
                const tpSellResult = await closePosition(tpPos.tokenId, tpSellSize, tpResult.sellPrice);
                const tpActualRecovery = parseClobAmount(tpSellResult?.takingAmount, tpResult.sellPrice * tpSellSize);
                const tpFilled = parseClobAmount(tpSellResult?.makingAmount, tpSellSize);
                const tpExitFee = sellFillFee(tpActualRecovery, tpFilled, tpResult.sellPrice, tpSellSize);
                const tpPnl = earlyExitPnl(tpPos, tpActualRecovery, tpExitFee);
                settleTradeEarlyExit(tpActualRecovery, tpExitFee);
                invalidateSync();
                writeJournalEntry({ outcome: 'TAKE_PROFIT', pnl: tpPnl, exitData: { ...tpExitData, recovered: tpActualRecovery } });
                clearEntrySnapshot();
                resetCutLossState();
                resetTakeProfitState();
                resetRecovery(); // Take-profit cancels any pending recovery
                resetLimitOrderState();
                notify('info', `TAKE-PROFIT: ${tpPos.side} +${tpResult.gainPct.toFixed(1)}% | P&L $${tpPnl.toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(tpPos.marketSlug)}">View Market</a>`);
              } catch (err) {
                log.warn(`Take-profit sell FAILED: ${err.stack || err.message}`);
                resetTakeProfitState();
              }
            }
          } finally { releaseSellLock(); }
        }
      }
    }

    // Pre-market TP & SL REMOVED — full hold to settlement (settlement WR 87.5% beats early exit)

    // ── 6e. Recovery buy tick (after cut-loss, re-enter if signal stabilizes) ──
    if (isRecoveryActive()) {
      const recoveryPos = getCurrentPosition();
      const haltCheck2 = shouldHalt({
        dailyPnLPct: getDailyPnLPct(),
        bankroll: getBankroll(),
        consecutiveLosses: getConsecutiveLosses(),
        drawdownPct: getDrawdownPct(),
      });
      const recoveryResult = recoveryTick({
        tokenPrice: isRecoveryActive() ? (getRecoveryStatus().side === 'UP' ? marketUp : marketDown) : null,
        timeLeftMin,
        mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
        mlSide: mlResult.available ? mlResult.mlSide : null,
        ensembleProb: isRecoveryActive()
          ? (getRecoveryStatus().side === 'UP' ? ensembleUp : ensembleDown) : null,
        hasPosition: recoveryPos != null && !recoveryPos.settled,
        isHalted: haltCheck2.halt,
        bankroll: getAvailableBankroll(),
        marketSlug,
        smartFlowSignal: smartFlowSignal ?? null, // C3 audit fix: block recovery against smart money
        edge,
      });

      if (recoveryResult.shouldBuy && !settlementPending) {
        const rcvSide = recoveryResult.side;
        const rcvTokenId = recoveryResult.tokenId;
        const rcvPrice = rcvSide === 'UP' ? marketUp : marketDown;
        // Recovery sizing: maxRecoveryPct of normal bet, capped by maxBetAmountUsd
        const rcvBankroll = getAvailableBankroll();
        const rcvMaxBet = getEffectiveMaxBetAmountUsd() ?? 2.50;
        const rcvBet = Math.min(rcvBankroll * (recoveryResult.sizePct ?? 0.50), rcvMaxBet);
        const rcvSize = rcvPrice > 0 ? Math.floor(rcvBet / rcvPrice) : 0;

        if (rcvSize >= 1 && rcvPrice > 0 && rcvPrice < 0.99) {
          log.info(`RECOVERY BUY: ${rcvSide} ${rcvSize} shares @ $${rcvPrice.toFixed(3)} ($${(rcvSize * rcvPrice).toFixed(2)})`);
          try {
            // Audit fix Tier-1 HIGH (2026-05-14): add orderId + actualCost to all recordTrade calls.
            const rcvCost = Math.round(rcvSize * rcvPrice * 100) / 100;
            // loadEntrySnapshotFromDisk() requires side + marketSlug to restore a
            // position after a restart. The recovery path recorded neither, so a
            // recovery position whose bot restarted before settlement lost its
            // snapshot entirely and was never journalled. Latent until now (no
            // such rows exist), but it would have silently eaten a real trade.
            const rcvSignalBlock = buildDecisionSignalBlock({
              mlResult, edge, ensembleUp, timeAware, mlAgreesWithRules,
              rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
              bb, atr, stochRsi, emaCross, volDelta, consec,
              delta1m, delta3m, regimeInfo, marketUp, marketDown,
              orderbookSignal, orderbookUp, smartFlowSignal,
              signalConfirmCount: getConfirmCount(), recentFlips: recentFlipCount,
              expectedPrice: rcvPrice,
            });
            // Same thresholds as the shadow-capture phase at the top of the poll.
            const rcvPhase = (timeLeftMin == null) ? 'UNKNOWN'
              : timeLeftMin > 10 ? 'EARLY'
              : timeLeftMin > 5 ? 'MID'
              : timeLeftMin > 2 ? 'LATE' : 'VERY_LATE';
            if (BOT_CONFIG.dryRun) {
              recordTrade({ side: rcvSide, tokenId: rcvTokenId, conditionId: recoveryResult.conditionId, price: rcvPrice, size: rcvSize, marketSlug, orderId: null, actualCost: rcvCost });
              confirmFill();
              captureEntrySnapshot({ ...rcvSignalBlock, side: rcvSide, tokenPrice: rcvPrice, btcPrice: lastPrice, priceToBeat: priceToBeat.value, marketSlug, cost: rcvCost, size: rcvSize, confidence: 'RECOVERY', phase: rcvPhase, reason: 'recovery_buy', timeLeftMin, session: getSessionName() });
              entryRegime = regimeInfo?.regime ?? null;
              notify('info', `RECOVERY BUY (dry): ${rcvSide} ${rcvSize}@${rcvPrice.toFixed(3)} | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(marketSlug)}">View Market</a>`);
            } else {
              const rcvResult = await placeBuyOrder({ tokenId: rcvTokenId, price: rcvPrice, size: rcvSize });
              const rcvOrderId = rcvResult?.orderId ?? null;
              recordTrade({ side: rcvSide, tokenId: rcvTokenId, conditionId: recoveryResult.conditionId, price: rcvPrice, size: rcvSize, marketSlug, orderId: rcvOrderId, actualCost: rcvCost });
              // Audit fix Tier-1 HIGH (2026-05-14): trackOrderPlacement requires 2 args (orderId + metadata).
              if (rcvOrderId) trackOrderPlacement(rcvOrderId, { tokenId: rcvTokenId, price: rcvPrice, size: rcvSize, side: rcvSide, confirmed: false });
              captureEntrySnapshot({ ...rcvSignalBlock, side: rcvSide, tokenPrice: rcvPrice, btcPrice: lastPrice, priceToBeat: priceToBeat.value, marketSlug, cost: rcvCost, size: rcvSize, confidence: 'RECOVERY', phase: rcvPhase, reason: 'recovery_buy', timeLeftMin, session: getSessionName() });
              entryRegime = regimeInfo?.regime ?? null;
              if (!BOT_CONFIG.dryRun && rcvTokenId) {
                updateConditionalApproval(rcvTokenId).catch(e => log.warn(`Recovery approval skip: ${e.message}`));
              }
              notify('info', `RECOVERY BUY: ${rcvSide} ${rcvSize}@${rcvPrice.toFixed(3)} | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(marketSlug)}">View Market</a>`);
            }
          } catch (err) {
            log.warn(`Recovery buy FAILED: ${err.stack || err.message}`);
          }
        } else {
          log.info(`Recovery buy skipped: size=${rcvSize} price=${rcvPrice?.toFixed(3)} — insufficient`);
        }
      } else if (pollCounter % 10 === 0 && isRecoveryActive()) {
        log.debug(`Recovery: ${recoveryResult.reason}`);
      }
    }

    // ── 6b. TWAP Physics nowcast + optional Dalen (arXiv:2510.15205) late-3m logit blend ──
    let phys = null;
    let physNowcast = null;
    const isExactPtbNow = Boolean(marketSlug && priceToBeat.slug === marketSlug && isExactPtbSource(priceToBeat.source));
    try {
      if (isExactPtbNow) {
        const nowP = Date.now();
        const ticksShort = getCalibratedSpotTicks(nowP - 121_000, nowP);
        const ticksLong = getCalibratedSpotTicks(nowP - 900_000, nowP);
        const settle30 = settleHistory.at(nowP - 30_000);
        phys = twapPhysics({
          settle: settle.price, settle30sAgo: settle30,
          ptb: priceToBeat.value, spotTicks: ticksShort, spotTicksLong: ticksLong,
          nowMs: nowP, endMs: currentMarketEndMs,
          ivSigmaPerSec: deribitIv.sigmaPerSec,
          dvolPct: deribitIv.dvolPct,
        });
        physNowcast = (settle.source === 'chainlink' && nowcastCl != null && nowcastCl !== settle.price)
          ? twapPhysics({
            settle: nowcastCl, settle30sAgo: settle30,
            ptb: priceToBeat.value, spotTicks: ticksShort, spotTicksLong: ticksLong,
            nowMs: nowP, endMs: currentMarketEndMs,
            ivSigmaPerSec: deribitIv.sigmaPerSec,
            dvolPct: deribitIv.dvolPct,
          })
          : phys;
      }
    } catch { phys = null; physNowcast = null; }

    if (process.env.LATE_TWAP_LOGIT_BLEND === 'true') {
      const blended = lateTwapLogitBlend({
        probUp: ensembleUp,
        twapProbUp: physNowcast?.p ?? phys?.p ?? null,
        secsLeft: timeLeftMin != null ? timeLeftMin * 60 : null,
        ptbExact: isExactPtbNow,
      });
      if (blended.blended) {
        ensembleUp = blended.probUp;
        ensembleDown = 1 - blended.probUp;
        edge = computeEdge({
          modelUp: ensembleUp,
          modelDown: ensembleDown,
          marketYes: marketUp,
          marketNo: marketDown,
          orderbookUp,
          orderbookDown,
        });
      }
    }

    // ── 6c. Opt-in Stationary 1 Hz D1 Model & Sub-Second Shock Taker Evaluator ──
    let d1Pred: D1Prediction | null = null;
    let d1Shock: ShockTriggerDecision | null = null;
    if (process.env.D1_MODEL_ENABLED === 'true' && isD1ModelLoaded()) {
      try {
        const secsInto = timeLeftMin != null ? Math.max(0, 900 - timeLeftMin * 60) : 0;
        const bookQuoteMs = getLastBookQuoteMs();
        const bookAgeMs = bookQuoteMs > 0 ? Math.max(0, now - bookQuoteMs) : null;
        d1Pred = predictD1Live({
          nowMs: now,
          slug: marketSlug || '',
          secsInto,
          btcPrice: lastPrice,
          oraclePrice: polyLiveFresh ?? getChainlinkWssPrice(),
          exactPtb: isExactPtbNow ? priceToBeat.value : null,
          orderbookUp,
          orderbookDown,
          bookAgeMs,
          recentTrades: getClobRecentTrades(),
        });
        if (d1Pred != null) {
          ensembleUp = d1Pred.probUp;
          ensembleDown = 1 - d1Pred.probUp;
          edge = computeEdge({
            modelUp: ensembleUp,
            modelDown: ensembleDown,
            marketYes: marketUp,
            marketNo: marketDown,
            orderbookUp,
            orderbookDown,
          });
          if (process.env.D1_SHOCK_TAKER_ENABLED === 'true') {
            d1Shock = evaluateShockTrigger({
              probUp: d1Pred.probUp,
              upAsk: orderbookUp?.bestAsk ?? marketUp ?? null,
              dnAsk: orderbookDown?.bestAsk ?? marketDown ?? null,
              upAskSize: orderbookUp?.askSize ?? null,
              dnAskSize: orderbookDown?.askSize ?? null,
              btcRet3sBps: d1Pred.btcRet3sBps ?? 0,
              takerFeeRate: ACTIVE_ASSET_PROFILE.code === 'BTC' ? 0.05 : 0.01,
              priceMin: envNum(process.env.D1_SHOCK_PRICE_MIN, 0.30, 0.05, 0.55),
              priceMax: envNum(process.env.D1_SHOCK_PRICE_MAX, 0.60, 0.30, 0.95),
              minEdge: envNum(process.env.D1_SHOCK_MIN_EDGE, 0.03, 0.01, 0.25),
              favoriteMinEdge: envNum(process.env.D1_SHOCK_FAV_MIN_EDGE, 0.05, 0.01, 0.25),
            });
          }
        }
      } catch {
        d1Pred = null;
        d1Shock = null;
      }
    }

    // ── 7. Decision ──
    const rec: ReturnType<typeof decide> & { strength?: string; edge?: number } = decide({
      remainingMinutes: timeLeftMin,
      edgeUp: edge.edgeUp, edgeDown: edge.edgeDown,
      modelUp: ensembleUp, modelDown: ensembleDown,
      effectiveUp: edge.effectiveUp, effectiveDown: edge.effectiveDown,
      breakdown: scored.breakdown,
      multiTfConfirmed: multiTfConfirm?.agreement ?? false,
      mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
      mlAgreesWithRules,
      regimeInfo,
      session: getSessionName(),
      calibratedThresholds: getEffectivePhaseThresholds(getCalibratedPhaseThresholds()),
      smartFlowSignal,
    });
    rec.strength = rec.confidence;
    rec.edge = edge.bestEdge;

    // Fast-path FOK promotion for D1_SHOCK_TAKER_ENABLED:
    // When D1 detects a >=4bp 3s impulse with >=3c net edge & full L1 ask depth,
    // promote directly to ENTER (1 trade/market, exact PTB, not halted, 0.5-10.0m left;
    // skipping the noisy first 5m boosted 75d SELECT ROI +2.73%->+16.14% & VALIDATE +22.47%->+32.02%).
    const d1ShockMaxTimeLeft = envNum(process.env.D1_SHOCK_MAX_TIME_LEFT_MIN, 10.0, 1.0, 14.5);
    let d1ShockActive = false;
    if (
      d1Shock?.fire &&
      d1Shock.side &&
      d1Shock.ask != null &&
      isExactPtbNow &&
      timeLeftMin != null &&
      timeLeftMin >= 0.5 &&
      timeLeftMin <= d1ShockMaxTimeLeft &&
      (marketSlug ? (exportMarketTradeCounts()[marketSlug] ?? 0) === 0 : false)
    ) {
      const shockHalt = shouldHalt({
        dailyPnLPct: getDailyPnLPct(),
        bankroll: getBankroll(),
        consecutiveLosses: getConsecutiveLosses(),
        drawdownPct: getDrawdownPct(),
      });
      if (!shockHalt.halt) {
        d1ShockActive = true;
        rec.action = 'ENTER';
        rec.side = d1Shock.side;
        rec.confidence = 'SHOCK_FOK' as typeof rec.confidence;
        rec.strength = 'SHOCK_FOK';
        rec.edge = d1Shock.edge;
        rec.reason = `D1 shock FOK (${d1Shock.isUnderdog ? 'underdog' : 'favorite'}): edge ${(d1Shock.edge * 100).toFixed(1)}% @ ${(d1Shock.ask * 100).toFixed(1)}c, 3s ${(d1Pred?.btcRet3sBps ?? 0).toFixed(1)}bp`;
      }
    }

    // Market tape decision trail (record only, never throws): what this poll decided.
    const jevLatestRaw = getJevLatestForTape();
    // Tape context: only when the cached decision belongs to this market.
    const jevLatest = jevLatestRaw && jevLatestRaw.slug === (marketSlug || null) ? jevLatestRaw : null;
    noteTapeDecision({
      t: Date.now(), slug: marketSlug || null,
      twapP: phys?.p ?? null, twapZ: phys?.z ?? null, drift30: phys?.drift30 ?? null,
      action: rec.action, side: rec.side, phase: rec.phase, reason: rec.reason,
      mlUp: mlResult.available ? mlResult.mlProbUp : null,
      mlConf: mlResult.available ? mlResult.mlConfidence : null,
      ensembleUp, edgeUp: edge.edgeUp, edgeDown: edge.edgeDown,
      marketUp, marketDown, timeLeftMin,
      regime: regimeInfo?.regime ?? null, session: getSessionName(),
      jevDirection: jevLatest?.direction ?? null,
      jevConfidence: jevLatest?.directionConfidence ?? null,
      jevSettleUp: jevLatest?.settleUpProbability ?? null,
      jevRegime: jevLatest?.regime ?? null,
    });

    // ── 8. Bet sizing ──
    // JEV advisor (TypeSafe System One) - record-only in shadow mode. Fire-and-forget:
    // one call per market by default; never blocks or mutates the decision path.
    const jevSnapshot = {
        t: Date.now(), slug: marketSlug || null, pollCounter,
        action: rec.action, side: rec.side, confidence: rec.confidence, reason: rec.reason, phase: rec.phase,
        timeLeftMin, session: getSessionName(),
        btcPrice: lastPrice, priceToBeat: priceToBeat.value, ptbSource: priceToBeat.source,
        ptbExact: isExactPtbSource(priceToBeat.source), settlePrice: settle.price,
        basisUsd: basisTracker.get(), twapPhysicsZ: phys?.z ?? null, twapProbUp: phys?.p ?? null,
        delta1m, delta3m, atrPct: atr?.atrPct ?? null, atrRatio: atr?.atrRatio ?? null,
        rsi: rsiNow, rsiSlope, macdHist: macd?.hist ?? null, vwapDist, vwapSlope,
        bbPercentB: bb?.percentB ?? null, bbWidth: bb?.width ?? null,
        stochK: stochRsi?.k ?? null, stochD: stochRsi?.d ?? null,
        emaCrossSignal: emaCross?.cross ?? null, emaDistPct: emaCross?.distancePct ?? null,
        volDeltaBuyRatio: volDelta?.buyRatio ?? null,
        marketUp, marketDown,
        spread: orderbookUp?.spread ?? null,
        bidLiquidity: orderbookUp?.bidLiquidity ?? null,
        askLiquidity: orderbookUp?.askLiquidity ?? null,
        mlProbUp: mlResult.available ? mlResult.mlProbUp : null,
        mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
        mlSide: mlResult.available ? mlResult.mlSide : null,
        mlAgreesWithRules,
        baseMlProbUp: mlResult.available ? (mlResult.baseMlProbUp ?? null) : null,
        hybridDeltaProb: mlResult.available ? (mlResult.hybridDeltaProb ?? null) : null,
        hybridActive: mlResult.available ? Boolean(mlResult.hybridActive) : false,
        ensembleUp,
        edgeUp: edge.edgeUp, edgeDown: edge.edgeDown, bestEdge: edge.bestEdge,
        regime: regimeInfo?.regime ?? null, regimeConfidence: regimeInfo?.confidence ?? null,
        hmm: regimeInfo?.hmm ?? null,
        smartFlowSignal: smartFlowSignal?.direction ?? null, signalConfirmCount: getConfirmCount(),
        recentFlips: recentFlipCount, consecutiveLosses: getConsecutiveLosses(),
        bankroll: getBankroll(),
        orderFlow: getOrderFlowFeatures(),
    };
    try { maybeJevAnalyze(jevSnapshot); } catch { /* record-only - never disturb the poll */ }
    try { if (mlResult.available) noteMlWindowPrediction(marketSlug, mlResult.mlProbUp, marketUp); } catch { /* record-only */ }
    // Dedicated 15s order-flow history, independent of JEV call cadence.
    try {
      maybeRecordOrderFlow({
        slug: marketSlug || null,
        orderFlow: getOrderFlowFeatures(),
        market: { marketUp, marketDown, btcPrice: lastPrice, priceToBeat: priceToBeat.value, timeLeftMin, phase: rec.phase, session: getSessionName() },
        ml: mlResult.available ? { probUp: mlResult.mlProbUp, confidence: mlResult.mlConfidence, side: mlResult.mlSide } : null,
        jev: jevLatest ? { direction: jevLatest.direction, directionConfidence: jevLatest.directionConfidence, settleUpProbability: jevLatest.settleUpProbability, settleUpCalibrated: jevLatest.settleUpCalibrated, regime: jevLatest.regime } : null,
      });
    } catch { /* record-only */ }
    if (rec.action === 'ENTER') {
      try { maybeJevDecisionShadow(jevSnapshot); } catch { /* record-only - never disturb the poll */ }
      try {
        if (marketSlug && marketSlug !== lastMetaShadowSlug && (rec.side === 'UP' || rec.side === 'DOWN')) {
          const mPrice = rec.side === 'UP' ? marketUp : marketDown;
          if (mPrice != null && mPrice > 0.01 && mPrice < 0.99) {
            lastMetaShadowSlug = marketSlug;
            const mlSideProb = mlResult.available ? (rec.side === 'UP' ? mlResult.mlProbUp : 1 - mlResult.mlProbUp) : null;
            const rawMlEdge = mlSideProb != null ? mlSideProb - mPrice : 0;
            const jevAligned = (rec.side === 'UP' || rec.side === 'DOWN')
              ? computeJevAlignedSignal(rec.side, jevLatest ? {
                netConviction: jevLatest.netConviction,
                direction: jevLatest.direction,
                confidence: jevLatest.directionConfidence,
              } : null)
              : 0;
            const ms = scoreMetaLabeler({
              entryPrice: mPrice,
              mlConfidence: mlResult.available ? mlResult.mlConfidence : 0,
              rawMlEdge,
              timeLeftMin: timeLeftMin ?? 7.5,
              regime: regimeInfo?.regime ?? null,
              jevNetConvAligned: jevAligned,
            }, { slug: marketSlug });
            if (ms.winProb != null) {
              const hmmTag = regimeInfo?.hmm
                ? `, HMM=${regimeInfo.hmm.dominantState}(T:${Math.round(regimeInfo.hmm.pTrending * 100)}%/C:${Math.round(regimeInfo.hmm.pChoppy * 100)}%/H:${regimeInfo.hmm.entropy.toFixed(2)})`
                : '';
              log.info(`[MetaLabeler] shadow ${marketSlug} ${rec.side} @ ${(mPrice * 100).toFixed(1)}c: P(WIN)=${(ms.winProb * 100).toFixed(1)}% (AUC=${ms.holdoutAuc ?? 'n/a'}, n=${ms.samples}${hmmTag})`);
            }
          }
        }
      } catch { /* record-only */ }
    }
    // ── 8. Bet sizing ──
    const betSide = rec.side;
    const betEnsembleProb = betSide === 'UP' ? ensembleUp
      : betSide === 'DOWN' ? ensembleDown : null;
    const betMarketPrice = d1ShockActive && d1Shock?.ask != null
      ? d1Shock.ask
      : (betSide === 'UP' ? marketUp : betSide === 'DOWN' ? marketDown : null);
    const bankroll = getBankroll();

    const betOrderbook = betSide === 'UP' ? orderbookUp : betSide === 'DOWN' ? orderbookDown : null;
    const executionContext = betOrderbook ? {
      spread: betOrderbook.spread ?? 0,
      askLiquidity: betOrderbook.askLiquidity ?? 0,
      fillRate: getFillRate(),
    } : null;

    let betSizing = computeBetSizing({
      action: rec.action, side: betSide,
      ensembleProb: betEnsembleProb, marketPrice: betMarketPrice,
      edge: d1ShockActive && d1Shock ? d1Shock.edge : edge.bestEdge,
      confidence: rec.confidence,
      regimeInfo, feedbackStats,
      ml: mlResult.available ? { status: 'ready', side: mlResult.mlSide, confidence: mlResult.mlConfidence } : null,
      bankroll,
      executionContext,
      smartFlowSignal,
      entryTimingScore,
      mcResult,
      probShrinkToMarket: d1ShockActive ? 1.0 : getEffectiveKellyProbShrink(),
    });
    if (d1ShockActive && !betSizing.shouldBet && betMarketPrice != null && betMarketPrice > 0.05 && bankroll >= 1) {
      const shockUsd = Math.round(Math.min(bankroll * 0.035, Math.max(1.0, 5 * betMarketPrice)) * 100) / 100;
      betSizing = {
        ...betSizing,
        shouldBet: true,
        betAmount: Math.min(shockUsd, bankroll),
        rationale: `D1 shock FOK sizing ($${shockUsd.toFixed(2)}, edge ${((d1Shock?.edge ?? 0) * 100).toFixed(1)}%)`,
      };
    }

    // ── 9. Feedback tracking (stale cleanup) ──
    try {
      autoSettle(marketSlug, settlePrice, priceToBeat.value, timeLeftMin);
    } catch (feedbackErr) { log.debug(`Feedback error: ${feedbackErr.message}`); }

    // ── 9b. Limit Order Strategy (passive entry at optimal prices) ──
    // Places GTD limit orders at 55-62¢ during first 0:30-3:00 of market.
    // Monitors fill status; cancels on signal flip or 10 min timeout → FOK fallback.
    let limitOrderBlocksFOK = false;
    let smartRouteFOK = Boolean(d1Shock?.fire);
    const directionalMakerDisabled = process.env.DISABLE_DIRECTIONAL_MAKER === 'true' || Boolean(d1Shock?.fire);
    const effLimitCfg = getEffectiveLimitOrderConfig();
    const effRouterCfg = getEffectiveOrderRouterConfig();
    if (effLimitCfg.enabled && !directionalMakerDisabled && !BOT_CONFIG.dryRun && !settlementPending) {
      const limitActive = isLimitOrderActive();
      // Compute elapsed minutes since market opened (15 min markets)
      const elapsedMin = timeLeftMin != null ? Math.max(0, 15 - timeLeftMin) : null;
      const limAlreadyHasPos = hasOpenPosition(marketSlug);
      const limHasPending = hasPendingOrder();

      if (!limitActive && !limAlreadyHasPos && !limHasPending && elapsedMin != null) {
        // ── Smart Order Router ──
        const limMlConf = mlResult.available ? mlResult.mlConfidence : null;
        const limMlSide = mlResult.available ? mlResult.mlSide : null;
        const bestAskForSide = limMlSide === 'UP'
          ? (orderbookUp?.bestAsk ?? marketUp ?? null)
          : (orderbookDown?.bestAsk ?? marketDown ?? null);

        const spreadForSide = limMlSide === 'UP'
          ? (orderbookUp?.spread ?? null)
          : (orderbookDown?.spread ?? null);
        const netEdgeForSide = limMlSide === 'UP'
          ? (edge?.edgeUp ?? null)
          : limMlSide === 'DOWN'
            ? (edge?.edgeDown ?? null)
            : (edge?.bestEdge ?? null);

        const routeDecision = routeOrder({
          bestAsk: bestAskForSide,
          mlConf: limMlConf,
          elapsedMin,
          delta1m,
          mlSide: limMlSide,
          regime: regimeInfo?.regime ?? 'moderate',
          spread: spreadForSide,
          btcPrice: lastPrice ?? 0,
          atrPct: atr?.atrPct ?? null,
          atrRatio: atr?.atrRatio ?? null,
          netEdge: netEdgeForSide,
        });

        if (routeDecision.route === 'FOK') {
          smartRouteFOK = true;
          log.info(`SMART_ROUTE→FOK: ${routeDecision.reason}`);
          // Skip limit order evaluation, let step 10b handle FOK entry
        } else if (routeDecision.route === 'LIMIT') {
        // ── Apply trade filters to limit orders (relaxed vs FOK) ──
        // Limit orders enter at 55-62¢ (vs FOK 65-75¢) during first 0:30-3:00 of market.
        // evaluateLimitEntry() has its own gates: ML ≥ 60%, edge ≥ 5%, BTC-PTB consensus.
        // Skip FOK-specific filters that don't apply to early-market limit context:
        //   mlConfidence=null  → skip ML conf gate (#1), dead zone (#1b), trending ML (#11c)
        //                        (limitOrderManager has own 60% gate — cheaper price compensates)
        //   marketPrice=null   → skip price floor/ceiling (limit targets 50-62¢)
        //   timeLeftMin=null   → skip time gates (limit has own window: 0:30-3:00)
        //   bestEdge=null      → skip edge ceiling (#8) — early tokens are cheap, edge naturally high
        //                        (limitOrderManager has own 5% edge gate)
        //   spread=null        → skip wide spread (#12) + spread widening (#15)
        //                        (spreads naturally wider in first 3 min as orderbook forms)
        //   priceToBeat=null   → skip BTC distance from PTB (#4c) — BTC naturally near PTB early
        //                        (limitOrderManager has own BTC-PTB consensus gate)
        // Kept safety filters: blackout (#10), loss cooldown (#5), max trades (#6),
        //   counter-trend (#9, uses btcPrice+delta1m), low vol (#3), ML degradation (#13), VPIN (#14)
        const limEtHour = parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }), 10);

        const limFilterResult = applyTradeFilters({
          mlConfidence: null,                        // Skip — limitOrderManager has own 60% ML gate
          mlAvailable: mlResult.available,
          marketPrice: null,                         // Skip price floor/ceiling (limit orders target 50-62¢)
          atrRatio: atr?.atrRatio ?? null,
          timeLeftMin: null,                         // Skip time gates (limit has own window: 0:30-3:00)
          marketSlug,
          consecutiveLosses: getConsecutiveLosses(),
          session: getSessionName(),
          btcPrice: lastPrice,
          priceToBeat: null,                         // Skip BTC distance — own BTC-PTB consensus gate
          tiltMlConfMin: null,                       // Skip — limit has own gates
          bestEdge: null,                            // Skip edge ceiling — own 5% edge gate
          delta1m,
          signalSide: limMlSide,
          regime: regimeInfo?.regime ?? 'moderate',
          etHour: limEtHour,
          spread: null,                              // Skip — spreads naturally wider early
          mlAccuracy: getMLAccuracy?.() ?? null,
          buyRatio: volDelta?.buyRatio ?? null,
          ptbSource: priceToBeat?.source ?? null,
          binanceDistPct: crossFeed?.binanceDistPct ?? null,
          oracleDistPct: crossFeed?.oracleDistPct ?? null,
          baseMlProbUp: mlResult.available ? (mlResult.baseMlProbUp ?? null) : null,
          hybridDeltaProb: mlResult.available ? (mlResult.hybridDeltaProb ?? null) : null,
          realizedVolPct: realizedVol?.realizedVolPct ?? null,
          sideBook: (() => {
            const sb = limMlSide === 'UP' ? orderbookUp : orderbookDown;
            return sb ? {
              bestBid: sb.bestBid ?? null,
              bestAsk: sb.bestAsk ?? null,
              bidSize: sb.bidSize ?? null,
              askSize: sb.askSize ?? null,
            } : null;
          })(),
        });

        if (!limFilterResult.pass) {
          // Log filter rejection (throttled to avoid spam — every 30s)
          if (!limitOrderFilterLogAt || Date.now() - limitOrderFilterLogAt > 30_000) {
            log.info(`LIMIT_FILTERED: ${limFilterResult.reasons.join(' | ')}`);
            limitOrderFilterLogAt = Date.now();
          }
        }

        // ── Signal stability gate for limit orders ──
        // Relaxed: half of FOK required polls (discount price compensates for less confirmation).
        // Prevents placing limit orders on flip-flopping signals that haven't stabilized.
        const limStabPolls = Math.max(2, Math.ceil(SIGNAL_CONFIRM_POLLS / 2));
        const limSignalStable = isSignalStable(limStabPolls);
        if (!limSignalStable && limFilterResult.pass) {
          const stabReasons = getInstabilityReasons(limStabPolls);
          if (!limitOrderFilterLogAt || Date.now() - limitOrderFilterLogAt > 30_000) {
            log.info(`LIMIT_STAB_WAIT: ${stabReasons.join(' | ')}`);
            limitOrderFilterLogAt = Date.now();
          }
        }

        // Evaluate whether to place a limit order (during 0:30-3:00 window)
        const haltForLimit = shouldHalt({
          dailyPnLPct: getDailyPnLPct(),
          bankroll: getBankroll(),
          consecutiveLosses: getConsecutiveLosses(),
          drawdownPct: getDrawdownPct(),
        });
        const limitEval = (limFilterResult.pass && limSignalStable) ? evaluateLimitEntry({
          mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
          mlSide: mlResult.available ? mlResult.mlSide : null,
          btcPrice: settlePrice,
          priceToBeat: priceToBeat.value,
          bestBidUp: orderbookUp?.bestBid ?? null,
          bestBidDown: orderbookDown?.bestBid ?? null,
          bestAskUp: orderbookUp?.bestAsk ?? null,
          bestAskDown: orderbookDown?.bestAsk ?? null,
          hasPosition: limAlreadyHasPos,
          isHalted: haltForLimit.halt,
          marketSlug,
          elapsedMin,
          btcDelta1m: delta1m,
          spread: spreadForSide,
        }) : { shouldPlace: false, side: null, targetPrice: null, reason: !limFilterResult.pass ? `filtered: ${limFilterResult.reasons[0] ?? 'unknown'}` : `unstable: ${getInstabilityReasons(limStabPolls).join(', ')}` };

        if (limitEval.shouldPlace && poly.tokens) {
          const limitTokenId = limitEval.side === 'UP' ? poly.tokens.upTokenId : poly.tokens.downTokenId;
          if (limitTokenId && settlementMs) {
            try {
              const placeResult = await placeLimitOrder({
                side: limitEval.side,
                targetPrice: limitEval.targetPrice,
                tokenId: limitTokenId,
                marketSlug,
                conditionId: currentConditionId ?? poly?.market?.conditionId ?? poly?.market?.condition_id ?? null,
                marketEndMs: settlementMs,
                bankroll: getAvailableBankroll(),
                mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
                sessionQuality: limFilterResult.sessionQuality ?? 1.0, // Fix #7: session quality scaling
                // Journal fix: freeze the signal block AT THE ENTRY DECISION.
                // The fill lands on a later poll — carried through fillData so the
                // journal records what we acted on, not a re-sample at fill time.
                signalSnapshot: buildDecisionSignalBlock({
                  mlResult, edge, ensembleUp, timeAware, mlAgreesWithRules,
                  rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
                  bb, atr, stochRsi, emaCross, volDelta, consec,
                  delta1m, delta3m, regimeInfo, marketUp, marketDown,
                  orderbookSignal, orderbookUp, smartFlowSignal,
                  signalConfirmCount: getConfirmCount(), recentFlips: recentFlipCount,
                  expectedPrice: limitEval.targetPrice,
                }),
              }, { placeLimitBuyOrder, setPendingCost });

              if (placeResult.placed) {
                limitOrderBlocksFOK = true;
                // Fix #8: Use actual placed data from getLimitOrderStatus() instead of recalculating
                const limSt = getLimitOrderStatus();
                notify('info',
                  `📋 LIMIT ORDER PLACED\n` +
                  `Side: ${limitEval.side} | Price: ${(limitEval.targetPrice * 100).toFixed(1)}¢\n` +
                  `Size: ${limSt.size ?? '?'} shares ($${limSt.size && limSt.targetPrice ? (limSt.size * limSt.targetPrice).toFixed(2) : '?'})\n` +
                  `ML: ${mlResult.available ? (mlResult.mlConfidence * 100).toFixed(0) + '%' : 'off'} | Bankroll: $${getBankroll().toFixed(2)}\n` +
                  `Waiting for fill (max ${effLimitCfg.cancelAfterElapsedMin}min)...\n` +
                  `<a href="https://polymarket.com/event/${encodeURIComponent(marketSlug)}">View Market</a>`,
                  { key: 'trade:limit' }).catch(e => log.debug(`Notify limit placed: ${e.message}`));
              }
            } catch (err) {
              log.error(`Limit order placement failed (bot kept alive): ${err.message}`);
              notify('warn',
                `⚠️ LIMIT ORDER FAILED\n` +
                `Side: ${limitEval.side} | Price: ${(limitEval.targetPrice * 100).toFixed(1)}¢\n` +
                `Error: ${escapeHtml(err.message.slice(0, 100))}\n` +
                `FOK fallback active`,
                { key: 'trade:limit:fail' }).catch(e => log.debug(`Notify limit fail: ${e.message}`));
            }
          }
        }
        } else if (routeDecision.route === 'WAIT') {
          // WAIT → neither limit nor FOK fires this poll
          limitOrderBlocksFOK = true;
        }
      } else if (limitActive) {
        // Monitor active limit order
        limitOrderBlocksFOK = true;

        // ── Dynamic ML Upgrade: cancel limit → FOK when ML rises significantly ──
        const upgradeMlConf = mlResult.available ? mlResult.mlConfidence : null;
        if (upgradeMlConf != null && upgradeMlConf >= effRouterCfg.upgradeMLThreshold) {
          const limStatus = getLimitOrderStatus();
          const holdingSec = limStatus.placedAt ? (Date.now() - limStatus.placedAt) / 1000 : 0;
          if (holdingSec > (effRouterCfg.upgradeHoldSec ?? 60)) {
            log.info(`SMART_ROUTE→UPGRADE: ML ${(upgradeMlConf * 100).toFixed(0)}% ≥ ${(effRouterCfg.upgradeMLThreshold * 100).toFixed(0)}% — cancel limit → FOK`);
            try {
              const upgradeResult = await cancelLimitOrder('smart_upgrade_fok', { cancelOrder, setPendingCost, getOrderById, getOrderStatus });
              if (upgradeResult?.filledInstead && upgradeResult.fillData) {
                // Limit order was already filled — record position, skip FOK
                const fd = upgradeResult.fillData;
                log.warn(`PHANTOM FILL during upgrade — limit was already filled: ${fd.side} ${fd.size}@${(fd.price * 100).toFixed(1)}c`);
                recordTrade({
                  side: fd.side, tokenId: fd.tokenId,
                  conditionId: fd.conditionId,
                  price: fd.price, size: fd.size,
                  marketSlug: fd.marketSlug, orderId: fd.orderId,
                  actualCost: fd.price * fd.size,
                  isMaker: true,
                });
                confirmFill();
                entryRegime = regimeInfo?.regime ?? 'moderate';
                recordTradeForMarket(fd.marketSlug);
                captureEntrySnapshot({
                  ...(fd.signalSnapshot ?? {}),   // decision-time block from placement
                  side: fd.side, tokenPrice: fd.price, btcPrice: lastPrice,
                  priceToBeat: priceToBeat.value, marketSlug: fd.marketSlug,
                  cost: fd.price * fd.size, size: fd.size,
                  confidence: 'LIMIT_PHANTOM', phase: rec?.phase, reason: 'phantom_fill_upgrade',
                  isMaker: true, fillModel: 'maker_join',
                  estimatedMakerRebateUsd: estimatedMakerRebate(fd.size, fd.price),
                  timeLeftMin, session: getSessionName(),
                });
                const btcLine = formatEntryBtcLine(settlePrice ?? lastPrice, priceToBeat.value);
                notify('warn',
                  `🔴 PHANTOM FILL during upgrade\n` +
                  `Limit was already filled: ${fd.side} ${fd.size}@${(fd.price * 100).toFixed(1)}¢\n` +
                  (btcLine ? `${btcLine}\n` : '') +
                  `Position recorded — skipping FOK`,
                  { key: 'trade:limit:phantom' }).catch(e => log.debug(`Notify phantom: ${e.message}`));
                // DON'T set smartRouteFOK — limit already filled, don't double-buy
              } else {
                limitOrderBlocksFOK = false;
                smartRouteFOK = true;
              }
            } catch (upgradeErr) {
              log.error(`Smart upgrade cancel failed: ${upgradeErr.message}`);
            }
          }
        }

        // Skip monitoring if upgrade cancelled the limit order
        if (!smartRouteFOK) {
        const elapsedMinForMonitor = timeLeftMin != null ? Math.max(0, 15 - timeLeftMin) : null;
        try {
          const limSideForMon = getLimitOrderStatus().side;
          const limSideProb = limSideForMon === 'UP' ? ensembleUp
            : limSideForMon === 'DOWN' ? ensembleDown : null;
          const flowForMon = getOrderFlowFeatures();
          const hftAlphaForMon = computeHftOrderFlowAlpha(
            volDelta?.buyRatio60s ?? volDelta?.buyRatio ?? null,
            volDelta?.buyRatio300s ?? volDelta?.buyRatio ?? null,
          );
          const monResult = await monitorLimitOrder({
            mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
            mlSide: mlResult.available ? mlResult.mlSide : null,
            ensembleProb: limSideProb,
            sideProb: limSideProb,
            twapProbUp: physNowcast?.pFatTail ?? physNowcast?.p ?? null,
            secsLeft: timeLeftMin != null ? timeLeftMin * 60 : null,
            leadLagDirection: leadLagImpulse?.active ? leadLagImpulse.direction : null,
            kalmanVelocityUsdPerSec: kalmanSnapshot?.velocityUsdPerSec ?? null,
            kalmanVelocityBpsPerSec: kalmanSnapshot?.velocityBpsPerSec ?? null,
            vpin: flowForMon.vpin,
            kylesLambda: flowForMon.kylesLambda,
            kylesLambdaR2: flowForMon.kylesLambdaR2,
            tradeImbalance: flowForMon.tradeImbalance,
            hftOrderFlowAlpha: hftAlphaForMon,
            clobDown: !clobFeed.usable,
            btcPrice: settlePrice,
            priceToBeat: priceToBeat.value,
            elapsedMin: elapsedMinForMonitor,
            marketSlug,
          }, { getOrderById, getOrderStatus, getUserOrderEvent, cancelOrder, setPendingCost });

          if (monResult.action === 'FILLED' && monResult.fillData) {
            // Order filled — record position
            const fd = monResult.fillData;
            setPendingCost(0);
            recordTrade({
              side: fd.side, tokenId: fd.tokenId,
              conditionId: fd.conditionId,
              price: fd.price, size: fd.size,
              marketSlug: fd.marketSlug, orderId: fd.orderId,
              actualCost: fd.price * fd.size,
              isMaker: true,
            });
            recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug: fd.marketSlug, side: fd.side as 'UP' | 'DOWN' });
            confirmFill(); // Fix #1: limit order fills are confirmed (order gone from book = filled)
            entryRegime = regimeInfo?.regime ?? 'moderate';
            recordTradeForMarket(fd.marketSlug);
            captureEntrySnapshot({
              // Decision-time signal block captured at placement (spread first so
              // the fill-time facts below always win on any shared key).
              ...(fd.signalSnapshot ?? {}),
              side: fd.side, tokenPrice: fd.price, btcPrice: lastPrice,
              priceToBeat: priceToBeat.value, marketSlug: fd.marketSlug,
              cost: fd.price * fd.size, size: fd.size,
              confidence: 'LIMIT', phase: rec?.phase, reason: 'limit_order_filled',
              isMaker: true, fillModel: 'maker_join',
              estimatedMakerRebateUsd: estimatedMakerRebate(fd.size, fd.price),
              timeLeftMin, session: getSessionName(),
            });
            if (updateConditionalApproval && !BOT_CONFIG.dryRun) {
              updateConditionalApproval(fd.tokenId).catch(e => log.debug(`Limit fill approval: ${e.message}`));
            }
            const btcLine = formatEntryBtcLine(settlePrice ?? lastPrice, priceToBeat.value);
            notify('info',
              `✅ LIMIT ORDER FILLED\n` +
              `Side: ${fd.side} | ${fd.size} shares @ ${(fd.price * 100).toFixed(1)}¢\n` +
              (btcLine ? `${btcLine}\n` : '') +
              `Cost: $${(fd.price * fd.size).toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n` +
              `Now holding → settlement\n` +
              `<a href="https://polymarket.com/event/${encodeURIComponent(fd.marketSlug)}">View Market</a>`,
              { key: 'trade:limit:fill' }).catch(e => log.debug(`Notify limit fill: ${e.message}`));
            recordFillEvent(fd);  // Persist fill event for frontend transition display
            resetLimitOrderState();
            limitOrderBlocksFOK = false;
            alreadyHasPosition = true;  // Fix: prevent FOK double-buy in same poll after limit fill
          } else if (monResult.action === 'PARTIAL_ACCEPT' && monResult.fillData) {
            // Partial fill accepted — cancel remainder, record position
            const fd = monResult.fillData;
            recordFillEvent(fd);  // Persist fill event for frontend transition display
            await cancelLimitOrder('partial_accept_remainder', { cancelOrder, setPendingCost, getOrderById, getOrderStatus });
            recordTrade({
              side: fd.side, tokenId: fd.tokenId,
              conditionId: fd.conditionId,
              price: fd.price, size: fd.size,
              marketSlug: fd.marketSlug, orderId: fd.orderId,
              actualCost: fd.price * fd.size,
              isMaker: true,
            });
            recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug: fd.marketSlug, side: fd.side as 'UP' | 'DOWN' });
            confirmFill(); // Fix #1: partial fill confirmed (tokens on-chain from matched portion)
            entryRegime = regimeInfo?.regime ?? 'moderate';
            recordTradeForMarket(fd.marketSlug);
            captureEntrySnapshot({
              ...(fd.signalSnapshot ?? {}),   // decision-time block from placement
              side: fd.side, tokenPrice: fd.price, btcPrice: lastPrice,
              priceToBeat: priceToBeat.value, marketSlug: fd.marketSlug,
              cost: fd.price * fd.size, size: fd.size,
              confidence: 'LIMIT_PARTIAL', phase: rec?.phase, reason: 'limit_order_partial',
              isMaker: true, fillModel: 'maker_join',
              estimatedMakerRebateUsd: estimatedMakerRebate(fd.size, fd.price),
              timeLeftMin, session: getSessionName(),
            });
            if (updateConditionalApproval && !BOT_CONFIG.dryRun) {
              updateConditionalApproval(fd.tokenId).catch(e => log.debug(`Limit partial approval: ${e.message}`));
            }
            const btcLine = formatEntryBtcLine(settlePrice ?? lastPrice, priceToBeat.value);
            notify('info',
              `⚡ LIMIT PARTIAL FILL\n` +
              `Side: ${fd.side} | ${fd.size} shares @ ${(fd.price * 100).toFixed(1)}¢\n` +
              (btcLine ? `${btcLine}\n` : '') +
              `Cost: $${(fd.price * fd.size).toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n` +
              `Remainder cancelled — holding partial position\n` +
              `<a href="https://polymarket.com/event/${encodeURIComponent(fd.marketSlug)}">View Market</a>`,
              { key: 'trade:limit:partial' }).catch(e => log.debug(`Notify limit partial: ${e.message}`));
            limitOrderBlocksFOK = false;
            alreadyHasPosition = true;  // Fix: prevent FOK double-buy in same poll after partial fill
          } else if (monResult.action === 'CANCEL_EXPIRED') {
            // GTD expired on-chain — state already reset in monitorLimitOrder
            log.info(`LIMIT ORDER expired (GTD) — not filled`);
            notify('info',
              `⏰ LIMIT ORDER EXPIRED\n` +
              `Order expired on CLOB (GTD timeout)\n` +
              `→ May retry limit order (cooldown 1min)\n` +
              `Bankroll: $${getBankroll().toFixed(2)}`,
              { key: 'trade:limit:cancel' }).catch(e => log.debug(`Notify limit expired: ${e.message}`));
            limitOrderBlocksFOK = false;
          } else if (monResult.action.startsWith('CANCEL_') || monResult.action === 'PARTIAL_REJECT') {
            // Signal flip, time cutoff, unfilled timeout, edge erosion, market switch, or partial reject — cancel
            const cancelReason = monResult.action === 'PARTIAL_REJECT' ? 'partial_reject' : monResult.detail;
            const limStatus = getLimitOrderStatus();
            const cancelResult = await cancelLimitOrder(cancelReason, { cancelOrder, setPendingCost, getOrderById, getOrderStatus });

            // Maker fill gate: FOK fallback only when cancel was unfilled/time and fee-adjusted edge remains.
            const askForFok = limStatus.side === 'UP'
              ? (orderbookUp?.bestAsk ?? marketUp ?? null)
              : (orderbookDown?.bestAsk ?? marketDown ?? null);
            const pForFok = limStatus.side === 'UP' ? ensembleUp
              : limStatus.side === 'DOWN' ? ensembleDown : null;
            const fokGate = shouldAllowFokFallback({
              cancelReason: classifyCancelReason(monResult.action + ' ' + String(cancelReason)),
              sideProb: pForFok,
              ask: askForFok,
              minEdge: effLimitCfg.fokFallbackMinEdge ?? 0.05,
              mlConfidence: upgradeMlConf,
              minMlConfidence: effLimitCfg.fokFallbackMinMlConf ?? 0.32,
            });

            // Notify: cancelled — with human-readable reason
            if (cancelResult && !cancelResult.filledInstead) {
              const isTimeCutoff = monResult.action === 'CANCEL_TIME_CUTOFF'
                || monResult.action === 'CANCEL_UNFILLED_TIMEOUT';
              const cancelEmoji = isTimeCutoff ? '⏰' : '❌';
              const readableReason = cancelReason.replace(/_/g, ' ').replace(/\b\w/g, c => c);
              const fallbackLine = fokGate.allow
                ? `→ FOK fallback allowed (${escapeHtml(fokGate.reason)})\n`
                : `→ FOK fallback blocked (${escapeHtml(fokGate.reason)})\n`;
              notify('info',
                `${cancelEmoji} LIMIT ORDER CANCELLED\n` +
                `Side: ${limStatus.side ?? '?'} | Was @ ${limStatus.targetPrice ? (limStatus.targetPrice * 100).toFixed(1) + '¢' : '?'}\n` +
                `Reason: ${escapeHtml(readableReason)}\n` +
                fallbackLine +
                `Bankroll: $${getBankroll().toFixed(2)}`,
                { key: 'trade:limit:cancel' }).catch(e => log.debug(`Notify limit cancel: ${e.message}`));
            }

            // Phantom fill detection: if cancel failed because order was already filled
            if (cancelResult?.filledInstead && cancelResult.fillData) {
              const fd = cancelResult.fillData;
              log.warn(`PHANTOM FILL detected during cancel (${cancelReason}) — recording position`);
              recordTrade({
                side: fd.side, tokenId: fd.tokenId,
                conditionId: fd.conditionId,
                price: fd.price, size: fd.size,
                marketSlug: fd.marketSlug, orderId: fd.orderId,
                actualCost: fd.price * fd.size,
                isMaker: true,
              });
              recordCorrelatedEntry({ asset: process.env.ASSET || 'BTC', marketSlug: fd.marketSlug, side: fd.side as 'UP' | 'DOWN' });
              confirmFill(); // Fix #1: phantom fill = tokens already on-chain (order was filled before cancel)
              entryRegime = regimeInfo?.regime ?? 'moderate';
              recordTradeForMarket(fd.marketSlug);
              captureEntrySnapshot({
                ...(fd.signalSnapshot ?? {}),   // decision-time block from placement
                side: fd.side, tokenPrice: fd.price, btcPrice: lastPrice,
                priceToBeat: priceToBeat.value, marketSlug: fd.marketSlug,
                cost: fd.price * fd.size, size: fd.size,
                confidence: 'LIMIT_PHANTOM', phase: rec?.phase, reason: `phantom_fill_${cancelReason}`,
                isMaker: true, fillModel: 'maker_join',
                estimatedMakerRebateUsd: estimatedMakerRebate(fd.size, fd.price),
                timeLeftMin, session: getSessionName(),
              });
              if (updateConditionalApproval && !BOT_CONFIG.dryRun) {
                updateConditionalApproval(fd.tokenId).catch(e => log.debug(`Phantom fill approval: ${e.message}`));
              }
              const btcLine = formatEntryBtcLine(settlePrice ?? lastPrice, priceToBeat.value);
              notify('warn',
                `🔴 PHANTOM FILL DETECTED\n` +
                `Side: ${fd.side} | ${fd.size} shares @ ${(fd.price * 100).toFixed(1)}¢\n` +
                (btcLine ? `${btcLine}\n` : '') +
                `Cost: $${(fd.price * fd.size).toFixed(2)} | Bankroll: $${getBankroll().toFixed(2)}\n` +
                `Cancel failed — order was filled on-book\n` +
                `Position auto-recorded → holding to settlement\n` +
                `<a href="https://polymarket.com/event/${encodeURIComponent(fd.marketSlug)}">View Market</a>`,
                { key: 'trade:limit:phantom' }).catch(e => log.debug(`Notify limit phantom: ${e.message}`));
              limitOrderBlocksFOK = false;
            } else if (fokGate.allow) {
              fokFallbackDeniedForSlug = null;
              limitOrderBlocksFOK = false;
              log.info(`MAKER_GATE: FOK fallback allowed — ${fokGate.reason}`);
            } else {
              fokFallbackDeniedForSlug = marketSlug;
              limitOrderBlocksFOK = true;
              log.info(`MAKER_GATE: FOK fallback denied for ${marketSlug} — ${fokGate.reason}`);
            }
          }
          // HOLD — keep waiting
        } catch (err) {
          log.error(`Limit order monitor failed (bot kept alive): ${err.message}`);
        }
        } // end !smartRouteFOK guard
      }
    }

    if (BOT_CONFIG.dryRun && process.env.DRY_RUN_QUEUE_SIM === 'true' && !settlementPending && hasActiveDryRunMaker()) {
      const flowForMaker = getOrderFlowFeatures();
      const hftAlphaForMaker = computeHftOrderFlowAlpha(
        volDelta?.buyRatio60s ?? volDelta?.buyRatio ?? null,
        volDelta?.buyRatio300s ?? volDelta?.buyRatio ?? null,
      );
      const qStep = stepDryRunMaker({
        marketSlug,
        timeLeftMin,
        lastPrice,
        settlePrice,
        priceToBeat,
        orderbookUp,
        orderbookDown,
        marketUp,
        marketDown,
        ensembleUp,
        ensembleDown,
        mlResult,
        regimeInfo,
        twapProbUp: physNowcast?.pFatTail ?? physNowcast?.p ?? null,
        leadLagDirection: leadLagImpulse?.active ? leadLagImpulse.direction : null,
        kalmanVelocityUsdPerSec: kalmanSnapshot?.velocityUsdPerSec ?? null,
        kalmanVelocityBpsPerSec: kalmanSnapshot?.velocityBpsPerSec ?? null,
        vpin: flowForMaker.vpin,
        kylesLambda: flowForMaker.kylesLambda,
        kylesLambdaR2: flowForMaker.kylesLambdaR2,
        tradeImbalance: flowForMaker.tradeImbalance,
        hftOrderFlowAlpha: hftAlphaForMaker,
        recentTrades: getClobRecentTrades(),
        lastBookQuoteMs: getLastBookQuoteMs(),
      });
      if (qStep.active) {
        limitOrderBlocksFOK = true;
      } else {
        limitOrderBlocksFOK = false;
        if (qStep.deniedFokForSlug === marketSlug) fokFallbackDeniedForSlug = marketSlug;
        if (qStep.entered) {
          alreadyHasPosition = true;
          noteTapeEntered();
          try {
            maybeJevAnalyze({
              ...jevSnapshot,
              t: Date.now(), action: 'ENTER', side: qStep.filledSide ?? betSide,
              confidence: rec.confidence, phase: rec.phase, timeLeftMin,
              entryRefresh: true,
            }, { force: true });
          } catch { /* record-only */ }
        }
      }
    }

    // ── 10. Trade execution ──
    // H8: settlementPending only blocks trade entry (steps 10a/10b), not signal computation or broadcast.
    // Previously returned early here, which skipped status log + dashboard broadcast for up to 83s.
    if (settlementPending) {
      log.debug('Settlement in progress — skipping trade entry this poll (signal/broadcast still active)');
    }
    // alreadyHasPosition forward-declared at try-block start (audit fix 2026-05-14, TDZ).
    // OR-merge: preserve true from limit-fill paths above; otherwise check current state.
    alreadyHasPosition = alreadyHasPosition || hasOpenPosition(marketSlug);
    const hasPending = hasPendingOrder();

    const notifyTradeFn = process.env.TELEGRAM_NOTIFY_TRADES === 'true'
      ? (msg) => notify('info', msg, { key: 'trade:entry' })
      : null;

    // Signal staleness check — if too much time passed between signal computation and now,
    // the signal is stale (market may have moved). Skip the trade.
    const SIGNAL_STALE_MS = 2000; // 2 seconds
    const signalAge = sig.computedAt ? Date.now() - sig.computedAt : 0;
    const signalStale = signalAge > SIGNAL_STALE_MS;
    if (signalStale) {
      log.warn(`Signal stale: computed ${signalAge}ms ago (threshold: ${SIGNAL_STALE_MS}ms) — skipping trade execution this poll`);
    }

    // C5 FIX: Guard against trading too close to or after market expiry.
    // timeLeftMin can be null if timing data unavailable — treat as unsafe.
    const MIN_TIME_LEFT_FOR_ENTRY = 0.5; // 30 seconds minimum
    const tooCloseToExpiry = timeLeftMin == null || timeLeftMin < MIN_TIME_LEFT_FOR_ENTRY;
    if (tooCloseToExpiry && !signalStale) {
      log.debug(`Trade entry blocked: timeLeftMin=${timeLeftMin ?? 'null'} < ${MIN_TIME_LEFT_FOR_ENTRY}min — too close to expiry`);
    }

    // ── 10pre. Pre-market LONG strategy (priority over normal signals) ──
    // Bypasses ML, edge, signal stability gates — pure time-window momentum play.
    let preMarketEnteredThisPoll = false;
    // Check if we're inside pre-market window and already traded — blocks regular entries after pre-market TP
    const preMarketEnabled = process.env.PREMARKET_LONG_ENABLED === 'true';
    const pmStatus = preMarketEnabled ? getPreMarketStatus(BOT_CONFIG.preMarketLong) : null;
    const preMarketWindowActive = pmStatus?.inWindow && pmStatus?.tradedToday;
    if (preMarketEnabled && !alreadyHasPosition && !hasPending && !settlementPending && !signalStale) {
      const pmCheck = checkPreMarketEntry({
        hasPosition: alreadyHasPosition,
        bankroll,
        settlementPending,
        marketUpPrice: marketUp,
        timeLeftMin,             // refuses the market that just closed at the 09:00 boundary
        config: BOT_CONFIG.preMarketLong,
      });

      if (pmCheck.shouldEnter && poly.tokens?.upTokenId && marketUp > 0.01 && marketUp < 0.99) {
        const pmSizing = getPreMarketSizing(bankroll, marketUp, BOT_CONFIG.preMarketLong);
        if (pmSizing.valid) {
          const pmTokenId = poly.tokens.upTokenId;
          const pmShares = pmSizing.shares;
          const pmPrice = marketUp;
          const pmOrderCost = Math.round(pmShares * pmPrice * 100) / 100;

          // Polymarket minimum order $1.00
          if (pmOrderCost >= 1.00) {
            log.info(
              `PRE-MARKET LONG: GTD BUY UP ~${pmShares} shares @ ~$${pmPrice.toFixed(3)} ($${pmOrderCost.toFixed(2)}) | ` +
              `Risk: ${(BOT_CONFIG.preMarketLong.riskPct * 100).toFixed(0)}% of $${bankroll.toFixed(2)} | ` +
              `Strategy: BEST ENTRY (limit @ bestBid) → HOLD to settlement`
            );

            // Journal fix: pre-market entries bypass the ML/edge gates but the signals
            // ARE computed this poll — record them so post-hoc analysis isn't blind.
            // Built here (decision time); both branches below reuse it unchanged.
            const pmSignalBlock = buildDecisionSignalBlock({
              mlResult, edge, ensembleUp, timeAware, mlAgreesWithRules,
              rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
              bb, atr, stochRsi, emaCross, volDelta, consec,
              delta1m, delta3m, regimeInfo, marketUp, marketDown,
              orderbookSignal, orderbookUp, smartFlowSignal,
              signalConfirmCount: getConfirmCount(), recentFlips: recentFlipCount,
              expectedPrice: pmPrice,
            });

            if (BOT_CONFIG.dryRun) {
              // Audit fix Tier-1 HIGH (2026-05-14): add orderId + actualCost.
              recordTrade({ side: 'UP', tokenId: pmTokenId, conditionId: currentConditionId, price: pmPrice, size: pmShares, marketSlug, orderId: null, actualCost: pmOrderCost });
              confirmFill();
              captureEntrySnapshot({ ...pmSignalBlock, side: 'UP', tokenPrice: pmPrice, btcPrice: lastPrice, priceToBeat: priceToBeat.value, marketSlug, cost: pmOrderCost, size: pmShares, confidence: 'PREMARKET', phase: rec?.phase, reason: 'premarket_long', timeLeftMin, session: getSessionName() });
              entryRegime = regimeInfo?.regime ?? null;
              onPreMarketEntry(pmPrice, marketSlug);
              preMarketEnteredThisPoll = true;
              notify('info', `PRE-MARKET LONG (dry): UP ${pmShares}@$${pmPrice.toFixed(3)} ($${pmOrderCost.toFixed(2)}) | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(marketSlug)}">View Market</a>`);
            } else {
              try {
                setPendingCost(pmOrderCost);

                // Best entry: use orderbook bestBid for cheapest passive fill
                const bestBid = orderbookUp?.bestBid ?? null;
                // Entry price priority: bestBid (cheapest) → 2% discount from market → market
                const limitPrice = bestBid != null && bestBid > 0.01 && bestBid < pmPrice
                  ? Math.round(bestBid * 1000) / 1000
                  : Math.round(Math.max(0.01, pmPrice - 0.02) * 1000) / 1000;

                // GTD expiration: remaining time until pre-market window end
                // Use Intl to get current ET time reliably, then compute remaining seconds
                const _etParts = new Intl.DateTimeFormat('en-US', {
                  timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hour12: false,
                }).formatToParts(new Date());
                const _etH = parseInt(_etParts.find(p => p.type === 'hour').value, 10);
                const _etM = parseInt(_etParts.find(p => p.type === 'minute').value, 10);
                const _windowEndMin = BOT_CONFIG.preMarketLong.windowEndH * 60 + BOT_CONFIG.preMarketLong.windowEndM;
                const _remainingSec = Math.max(60, (_windowEndMin - (_etH * 60 + _etM)) * 60);
                const pmExpirySec = Math.floor(Date.now() / 1000) + _remainingSec;

                // Recalculate shares at the limit price (lower price = more shares for same cost)
                const pmLimitShares = Math.floor(pmOrderCost / limitPrice);
                const pmLimitCost = Math.round(pmLimitShares * limitPrice * 100) / 100;

                log.info(`PRE-MARKET GTD: bestBid=${bestBid?.toFixed(3) ?? 'N/A'} market=${pmPrice.toFixed(3)} → limit=${limitPrice.toFixed(3)} | ${pmLimitShares} shares ($${pmLimitCost.toFixed(2)}) | exp=${new Date(pmExpirySec * 1000).toISOString()} (${Math.round(_remainingSec / 60)}min)`);

                const pmResult = await placeLimitBuyOrder({ tokenId: pmTokenId, price: limitPrice, size: pmLimitShares, expiration: pmExpirySec });
                const pmOrderId = pmResult?.orderId ?? null;

                setPendingCost(0);
                if (pmOrderId) trackOrderPlacement(pmOrderId, { tokenId: pmTokenId, price: limitPrice, size: pmLimitShares, side: 'UP', confirmed: false, gtd: true });
                // Audit fix Tier-1 HIGH (2026-05-14): add actualCost.
                recordTrade({ side: 'UP', tokenId: pmTokenId, conditionId: currentConditionId, price: limitPrice, size: pmLimitShares, marketSlug, orderId: pmOrderId, actualCost: pmLimitCost, isMaker: true });
                entryRegime = regimeInfo?.regime ?? null;
                captureEntrySnapshot({ ...pmSignalBlock, side: 'UP', tokenPrice: limitPrice, btcPrice: lastPrice, priceToBeat: priceToBeat.value, marketSlug, cost: pmLimitCost, size: pmLimitShares, confidence: 'PREMARKET', phase: rec?.phase, reason: 'premarket_long_gtd', isMaker: true, fillModel: 'maker_join', estimatedMakerRebateUsd: estimatedMakerRebate(pmLimitShares, limitPrice), timeLeftMin, session: getSessionName() });
                onPreMarketEntry(limitPrice, marketSlug);
                preMarketEnteredThisPoll = true;
                // ERC-1155 approval for subsequent sells
                updateConditionalApproval(pmTokenId).catch(e => log.debug(`PreMarket approval: ${e.message}`));
                notify('info', `PRE-MARKET GTD: UP ${pmLimitShares}@${(limitPrice * 100).toFixed(1)}c ($${pmLimitCost.toFixed(2)}) | bestBid=${bestBid?.toFixed(3) ?? 'N/A'} | HOLD→settlement | $${getBankroll().toFixed(2)}\n<a href="https://polymarket.com/event/${encodeURIComponent(marketSlug)}">View Market</a>`);
              } catch (err) {
                setPendingCost(0);
                log.error(`Pre-market LONG GTD order FAILED: ${err.message}`);
              }
            }
          }
        }
      } else if (pmCheck.shouldEnter === false && pollCounter % 200 === 0 && BOT_CONFIG.preMarketLong.enabled) {
        // Periodic log (every ~200 polls) for pre-market status
        const pmStatus = getPreMarketStatus(BOT_CONFIG.preMarketLong);
        if (pmStatus.isWeekday) {
          log.debug(`PreMarket: ${pmCheck.reason} | ${pmStatus.etTime} | traded=${pmStatus.tradedToday}`);
        }
      }
    }

    // Market tape: an ENTER held back by a loop precondition (the gates below).
    if (rec.action === 'ENTER') {
      const tapePre = [
        preMarketEnteredThisPoll && 'premarket_entered', preMarketWindowActive && 'premarket_window',
        settlementPending && 'settlement_pending',
        signalStale && 'signal_stale', tooCloseToExpiry && 'too_close_to_expiry',
        hasPending && 'pending_order', smartSellTriggered && 'smart_sell', alreadyHasPosition && 'has_position',
        (limitOrderBlocksFOK && !smartRouteFOK) && 'limit_order_active',
        fokFallbackDeniedForSlug === marketSlug && 'maker_fok_denied',
      ].filter(Boolean);
      if (tapePre.length > 0) noteTapeStage('pre', tapePre);
    }

    // 10a. Arbitrage execution (priority over directional)
    if (!preMarketEnteredThisPoll && !preMarketWindowActive && !settlementPending && !signalStale && !tooCloseToExpiry && arb.found && arb.spreadHealthy && !alreadyHasPosition && !hasPending &&
        poly.tokens?.upTokenId && poly.tokens?.downTokenId) {
      // try/catch required: unhandled throw from executeArbitrage crashes the entire bot process
      try {
        noteTapeStage('arb');
        await executeArbitrage({
          arb, poly, marketSlug, currentConditionId, regimeInfo, rec, priceToBeat, lastPrice,
          orderbookUp, orderbookDown,
          dryRun: BOT_CONFIG.dryRun,
        }, {
          getAvailableBankroll, setPendingCost, placeBuyOrder,
          // M11 FIX: Pass placeSellOrder so one-legged ARB can unwind leg 1.
          // Without this, deps.placeSellOrder?.() always returns undefined and
          // unwindSucceeded stays false → one-legged ARB silently falls back to directional.
          placeSellOrder: ({ tokenId, price, size }) => closePosition(tokenId, size, price),
          recordArbTrade,
          recordTradeForMarket: (slug) => { recordTradeForMarket(slug); setMarketTradeCounts(exportMarketTradeCounts()); },
          recordTrade,
          trackOrderPlacement,
          captureEntrySnapshot,
          recordTradeTimestamp: () => { recordTradeTimestamp(() => setTradeTimestamps(exportTradeTimestamps())); },
          setEntryRegime: (r) => { entryRegime = r; },
          // RC3 Fix (ARB): ERC-1155 approval after BUY legs for subsequent SELL
          updateConditionalApproval: BOT_CONFIG.dryRun ? null : updateConditionalApproval,
        });
      } catch (arbErr) {
        log.error(`executeArbitrage failed (bot kept alive): ${arbErr.stack || arbErr.message}`);
      }
    }
    // 10b. Directional trade
    // Bug 2 fix: !smartSellTriggered — prevent immediate rebuy after smart sell in same poll.
    // After smart sell, position is cleared but signal may still say ENTER → circular buy-sell loop.
    else if (!preMarketEnteredThisPoll && !preMarketWindowActive && !settlementPending && !signalStale && !tooCloseToExpiry && rec.action === 'ENTER' && !hasPending && !smartSellTriggered && !alreadyHasPosition && (!limitOrderBlocksFOK || smartRouteFOK) && fokFallbackDeniedForSlug !== marketSlug) {
      // try/catch required: unhandled throw from executeDirectionalTrade crashes the entire bot process
      try {
        const tapeEntered = await executeDirectionalTrade({
          rec, betSide, betMarketPrice, betEnsembleProb, betSizing, edge,
          ensembleUp, timeAware, mlResult, mlAgreesWithRules,
          regimeInfo, poly, marketSlug, currentConditionId, priceToBeat,
          lastPrice, settlePrice, timeLeftMin, dryRun: BOT_CONFIG.dryRun,
          signalConfirmCount: getConfirmCount(), recentFlipCount,
          tiltMarketsLeft, tiltMlConfMin: TILT_ML_CONF_MIN,
          rsiNow, rsiSlope, macd, vwapDist, vwapSlope,
          bb, atr, stochRsi, emaCross, volDelta,
          consec, delta1m, delta3m, orderbookSignal, orderbookUp, orderbookDown,
          marketUp, marketDown, obFlow,
          smartFlowSignal,
          mcResult,
          pathEfficiency, peakUpGapRatio, peakDownGapRatio,
          realizedVolPct: realizedVol?.realizedVolPct ?? null,
          leadLagImpulse, crossFeed,
          twapPhysicsZ: phys?.z ?? sig?.v4Signals?.twapPhysicsZ ?? null,
          d1Shock: d1ShockActive ? d1Shock : null,
        }, {
          updateConfirmation,
          isSignalStable,
          getInstabilityReasons,
          applyTradeFilters,
          checkFlowAlignment,
          validatePrice,
          validateTrade,
          getBankroll,
          getPeakBankroll: () => getStats().peakBankroll,
          getAvailableBankroll,
          getConsecutiveLosses,
          hasOpenPosition,
          setPendingCost,
          placeBuyOrder,
          recordTrade,
          confirmFill,             // dry-run simulated fills; live fills are confirmed by the fill tracker
          trackOrderPlacement,
          recordTradeForMarket: (slug) => { recordTradeForMarket(slug); setMarketTradeCounts(exportMarketTradeCounts()); },
          captureEntrySnapshot,
          recordPrediction,
          recordTradeTimestamp: () => { recordTradeTimestamp(() => setTradeTimestamps(exportTradeTimestamps())); },
          setEntryRegime: (r) => { entryRegime = r; },
          notifyTrade: notifyTradeFn,
          // RC3 Fix: ERC-1155 approval immediately after BUY fill
          updateConditionalApproval: BOT_CONFIG.dryRun ? null : updateConditionalApproval,
          // MetEngine smart money gate (Feature 1+2) — null if disabled
          querySmartMoney: BOT_CONFIG.metEngine?.enabled ? querySmartMoney : null,
          getLastBookQuoteMs,
        });
        if (tapeEntered === true) {
          noteTapeEntered();
          // Refresh JEV once against the FINAL side that was actually filled. The
          // candidate call above can be on a different side by the time the
          // execution gates finish; this record is the one that matches the journal.
          try {
            maybeJevAnalyze({
              ...jevSnapshot,
              t: Date.now(), action: 'ENTER', side: betSide, confidence: rec.confidence, phase: rec.phase, timeLeftMin,
              entryRefresh: true,
            }, { force: true });
          } catch { /* record-only */ }
        }
      } catch (tradeErr) {
        log.error(`executeDirectionalTrade failed (bot kept alive): ${tradeErr.stack || tradeErr.message}`);
      }
    }

    // Reset confirmation when signal drops to WAIT
    if (rec.action !== 'ENTER') {
      decayConfirmation();
    }

    // ── 11. Resolve Chainlink price ──
    const polyLivePrice = getPolyLivePrice();
    const polyLiveConnected = isPolyLiveConnected();
    const polyLiveStale = getPolyLiveLastUpdate() ? (now - getPolyLiveLastUpdate() > 30_000) : true;
    const chainlinkWssPrice = getChainlinkWssPrice();
    const chainlinkWssConnected = isChainlinkWssConnected();
    const chainlinkWssStale = getChainlinkWssLastUpdate() ? (now - getChainlinkWssLastUpdate() > 60_000) : true;

    let chainlinkResolved;
    if (polyLiveConnected && polyLivePrice && !polyLiveStale) {
      chainlinkResolved = { price: polyLivePrice, updatedAt: getPolyLiveLastUpdate(), source: 'polymarket_ws' };
    } else if (chainlinkWssConnected && chainlinkWssPrice && !chainlinkWssStale) {
      chainlinkResolved = { price: chainlinkWssPrice, updatedAt: getChainlinkWssLastUpdate(), source: 'chainlink_wss' };
    } else {
      chainlinkResolved = getChainlinkCache();
    }

    // ── 12. Status log ──
    const mlTag = mlResult.available
      ? `ML:${(mlResult.mlProbUp * 100).toFixed(0)}%/${(mlResult.mlConfidence * 100).toFixed(0)}%`
      : 'ML:off';
    const edgeTag = edge.bestEdge !== null ? `${(edge.bestEdge * 100).toFixed(1)}%` : 'N/A';
    const arbTag = arb.found ? `ARB:${arb.profitPct.toFixed(1)}%` : 'ARB:no';
    const fillTag = `Fill:${(getFillRate() * 100).toFixed(0)}%`;
    const flowTag = obFlow.sampleCount >= 5 ? `Flow:${obFlow.flowSignal}` : '';
    const sfTag = smartFlowSignal.sampleCount >= 3 ? `SF:${smartFlowSignal.direction}(${smartFlowSignal.strength})` : '';
    const mcTag = mcResult ? `MC:${(mcResult.pUp * 100).toFixed(0)}%` : '';
    const clSrc = chainlinkResolved.source === 'polymarket_ws' ? 'PolyWS'
      : chainlinkResolved.source === 'chainlink_wss' ? 'CLWSS' : 'RPC';
    // WSq = usable but quiet: the link is proven alive, no quote has moved.
    const clobTag = clobFeed.status === 'live' ? 'WS' : clobFeed.status === 'quiet' ? 'WSq' : 'REST';
    const srcTag = `${isBinanceConnected() ? 'WS' : 'REST'}+${clobTag}+CL:${clSrc}`;

    const _pollMs = (performance.now() - _pollStart).toFixed(0);
    const stabTag = `Stab:${getConfirmCount()}/${SIGNAL_CONFIRM_POLLS}${recentFlipCount > 0 ? ` F${recentFlipCount}` : ''}`;
    const recTag = rec.action === 'WAIT' && rec.reason
      ? `${rec.action} [${rec.confidence}] ${rec.phase} (${rec.reason})`
      : `${rec.action}${rec.side ? ' ' + rec.side : ''} [${rec.confidence}] ${rec.phase}`;
    // Per-poll summaries are useful for debugging but at 50ms they generate
    // ~1.7M lines/day and filled /var/log/syslog (1.4GB in 4 days). Keep a
    // 10-second INFO summary; debug mode still gets every poll.
    if (pollCounter % 200 === 0 || BOT_CONFIG.logLevel === 'debug') {
      const pxDec = ACTIVE_ASSET_PROFILE.code === 'BTC' ? 0 : 2;
      log.info(
        `#${pollCounter} [${_pollMs}ms] | ${ACTIVE_ASSET_PROFILE.code} ${lastPrice.toFixed(pxDec)} | PTB ${(priceToBeat.value ?? 0).toFixed(pxDec)} | ` +
        `P:${(ensembleUp * 100).toFixed(0)}% E:${edgeTag} ${mlTag} | ` +
        `${recTag} | ` +
        `T:${timeLeftMin?.toFixed(1) ?? '?'}m | ${bankroll.toFixed(0)} | ` +
        `${regimeInfo.regime} | ${stabTag} ${arbTag} ${fillTag} ${flowTag} ${sfTag} ${mcTag} | ${srcTag}`
      );
    }
    // A poll that reached its summary line saw prices, the market and the model:
    // that is the heartbeat the in-process liveness watch (index.ts) waits for.
    beatLiveness();

    // ── 13. Lazy dashboard broadcast (skipped completely when idle or throttled) ──
    broadcastLazy(() => {
      const macdLabel = macd === null ? '-' : macd.hist < 0
        ? (macd.histDelta != null && macd.histDelta < 0 ? 'Bearish (expanding)' : 'Bearish')
        : (macd.histDelta != null && macd.histDelta > 0 ? 'Bullish (expanding)' : 'Bullish');
      const haNarrative = (consec.color ?? '').toLowerCase() === 'green' ? 'LONG'
        : (consec.color ?? '').toLowerCase() === 'red' ? 'SHORT' : 'NEUTRAL';
      const rsiNarrative = narrativeFromSlope(rsiSlope);
      const macdNarrative = narrativeFromSign(macd?.hist ?? null);
      const vwapNarrative = narrativeFromSign(vwapDist);
      const vwapSlopeLabel = vwapSlope == null ? '-' : vwapSlope > 0 ? 'UP' : vwapSlope < 0 ? 'DOWN' : 'FLAT';

      const marketQuestion = poly.ok ? (poly.market?.question ?? poly.market?.title ?? '') : '';
      const liquidity = poly.ok
        ? Number(poly.market?.liquidityNum) || Number(poly.market?.liquidity) || null
        : null;
      const detailedFeedback = getDetailedStats();

      const positionsSummary = _getPositionsSummary
        ? _getPositionsSummary(getCurrentPosition())
        : { list: [], lastUpdate: null, botPosition: null };

      const usdcBalData = getUsdcBalanceData();

      const nativeTwapNow = getLatestTwap()?.value ?? null;
      const chartNowMs = Date.now();
      const twapNowValue = nativeTwapNow ?? computeWindowTwap60(getCalibratedSpotTicks(chartNowMs - 65_000, chartNowMs), chartNowMs, 0, 10);
      const openChartPos = getCurrentPosition();
      const chartPosKey = openChartPos && !openChartPos.settled
        ? `${openChartPos.marketSlug ?? ''}:${openChartPos.enteredAt ?? ''}`
        : '';
      const chartEndMs = settlementMs ?? currentMarketEndMs;
      const chartWindowMs = (CONFIG.candleWindowMinutes || 15) * 60_000;
      const chartStartMs = chartEndMs != null ? chartEndMs - chartWindowMs : null;
      if (
        !cachedPriceChart ||
        marketSlug !== cachedPriceChartSlug ||
        chartPosKey !== cachedPriceChartPosKey ||
        chartNowMs - cachedPriceChartAt >= 1_000
      ) {
        cachedPriceChartSlug = marketSlug;
        cachedPriceChartPosKey = chartPosKey;
        cachedPriceChartAt = chartNowMs;
        const chartSpotTicks = chartStartMs != null ? getCalibratedSpotTicks(chartStartMs, chartNowMs) : [];
        const nativeTwapTicks = chartStartMs != null ? getTwapTicksBetween(chartStartMs, chartNowMs) : [];
        const chartTwapTicks = nativeTwapTicks.length > 0
          ? nativeTwapTicks
          : (chartStartMs != null
            ? computeRollingSyntheticTwapTicks(getCalibratedSpotTicks(chartStartMs - 65_000, chartNowMs), chartStartMs, chartNowMs)
            : []);
        cachedPriceChart = buildPriceChartSnapshot({
          slug: marketSlug,
          startMs: chartStartMs,
          endMs: chartEndMs,
          nowMs: chartNowMs,
          ptb: priceToBeat.value,
          ptbExact: isExactPtbSource(priceToBeat.source),
          ptbSource: priceToBeat.source,
          spotTicks: chartSpotTicks,
          twapTicks: chartTwapTicks,
          liveSpot: clSpot ?? chainlinkResolved.price ?? settlePrice ?? null,
          liveTwap: twapNowValue,
          position: openChartPos,
        });
      }

      return {
        paused: false, ts: Date.now(), pollCounter,
        asset: ACTIVE_ASSET_PROFILE.code, assetSymbol: CONFIG.symbol,
        btcPrice: lastPrice, dryRun: BOT_CONFIG.dryRun,
        stats: getStats(), positions: positionsSummary,
        indicators: {
          rsi: rsiNow, macd: macd?.hist, vwapDist, delta1m,
          consec: consec.count, consecColor: consec.color,
        },
        sources: { binanceWs: isBinanceConnected(), clobWs: useClobWs },
        regime: regimeInfo.regime, regimeConfidence: regimeInfo.confidence,
        bankroll, ensembleUp, ensembleDown,

        // useMarketData-compatible fields
        lastPrice, chainlinkRpc: chainlinkResolved, poly,
        marketUp, marketDown, marketSlug, liquidity,
        settlementMs, settlementLeftMin,
        orderbookUp, orderbookDown,
        clobSource: useClobWs ? 'WebSocket' : 'REST',
        clobStatus: clobFeed.status,
        clobQuietMs: Number.isFinite(clobFeed.quietMs) ? clobFeed.quietMs : null,
        clobDownReason: clobFeed.reason,
        clobWsConnected: isClobConnected(),
        priceToBeat: priceToBeat.value, marketQuestion,
        ptbSource: priceToBeat.source, ptbExact: isExactPtbSource(priceToBeat.source),
        // Chainlink-based settlement estimate the bot measures PTB distance from, and the live 60 s TWAP.
        settlePrice, settlePriceSource: settle.source, crossFeed, v4Signals,
        kalman: kalmanSnapshot,
        garchVol: getCachedGarch11Vol(klines1mKey, sigInd?.closes),
        onlineCalibration: getMlOnlineCalibrationStatus(),
        metaLabeler: getMetaLabelerStatus(),
        twapNow: twapNowValue,
        twapFeed: getTwapFeedHealth(),
        priceChart: cachedPriceChart,
        deribitIv,
        leadLagImpulse,
        jev: getJevStatus(),

        // Indicators (full objects)
        vwapNow, vwapDist, vwapSlope, vwapSlopeLabel,
        rsiNow, rsiSlope, macd, macdLabel, consec,
        delta1m, delta3m, lastClose,
        bb, atr, volDelta, emaCross, stochRsi, fundingRate,

        // Narratives
        haNarrative, rsiNarrative, macdNarrative, vwapNarrative,

        // Probability
        pLong: ensembleUp, pShort: ensembleDown,
        ruleUp: timeAware.adjustedUp, ruleDown: timeAware.adjustedDown,
        rawUp: scored.rawUp, rawDown: scored.rawDown,
        scoreBreakdown: scored.breakdown,
        timeDecay: timeAware.timeDecay,

        // Regime + Edge + Decision
        regimeInfo, edge, rec, timeLeftMin, timing, orderbookSignal,

        // Arbitrage + Execution + Flow
        arbitrage: arb,
        fillTracker: getFillTrackerStatus(),
        orderbookFlow: obFlow,
        smartFlow: smartFlowSignal,
        entryTiming: entryTimingScore,
        monteCarlo: mcResult ? {
          pUp: mcResult.pUp, pDown: mcResult.pDown,
          mcConfidence: mcResult.mcConfidence,
          tailRisk: mcResult.tailRisk,
          priceEfficiency: mcResult.priceEfficiency,
          sigma: mcResult.totalSigma,
        } : null,
        tradeFilters: getFilterStatus(),
        tiltProtection: tiltMarketsLeft > 0 ? { active: true, marketsLeft: tiltMarketsLeft, minMlConf: TILT_ML_CONF_MIN } : { active: false },

        // Cut-loss status
        cutLoss: (() => {
          const clPos = getCurrentPosition();
          const clPrice = clPos && !clPos.settled ? (clPos.side === 'UP' ? marketUp : marketDown) : null;
          return getCutLossStatus(clPos, clPrice, {
            btcPrice: settlePrice, priceToBeat: priceToBeat.value,
            modelProbability: clPos ? (clPos.side === 'UP' ? ensembleUp : ensembleDown) : null,
            mlConfidence: mlResult.available ? mlResult.mlConfidence : null,
            mlSide: mlResult.available ? mlResult.mlSide : null,
            regime: regimeInfo?.regime ?? 'moderate',
            atrRatio: atr?.atrRatio ?? null, timeLeftMin,
          });
        })(),

        // Signal stability (anti-whipsaw)
        signalStability: getSignalStabilityStatus(),

        // Volatility + Multi-TF
        volProfile, realizedVol, multiTfConfirm,

        // Feedback
        feedbackStats, detailedFeedback,

        // Trade journal
        recentJournal: getRecentJournal(5),

        // Journal time-series analytics (cached, recomputes on new trade)
        journalAnalytics: getJournalAnalytics(getStats().totalTrades),

        // AI Agent status
        aiAnalysis: getLastAnalysis(),
        aiOptimizer: getOptimizerStatus(),
        aiStats: getOpenRouterStats(),
        sentiment: getSentimentStats(),
        orderFlow: getOrderFlowFeatures(),
        globalRisk: getGlobalRisk(),
        executionTiming: getExecutionTimingStatus(),

        // Volume features
        volumeRecent, volumeAvg,
        volumeRatio: volumeAvg > 0 ? volumeRecent / volumeAvg : 1,
        vwapCrossCount, failedVwapReclaim,

        // Pre-market LONG strategy
        preMarketLong: BOT_CONFIG.preMarketLong.enabled ? getPreMarketStatus(BOT_CONFIG.preMarketLong) : { enabled: false },

        // Bet sizing
        betSizing,

        // ML (full object matching useMarketData shape)
        ml: mlResult.available ? {
          probUp: mlResult.mlProbUp, confidence: mlResult.mlConfidence,
          side: mlResult.mlSide, ensembleProbUp: mlResult.ensembleProbUp,
          alpha: mlResult.alpha, source: mlResult.source,
          baseProbUp: mlResult.baseMlProbUp ?? null,
          hybridDeltaProb: mlResult.hybridDeltaProb ?? 0,
          hybridActive: Boolean(mlResult.hybridActive),
          hybridId: mlResult.hybridId ?? null,
          modelId: getModelId(),
          status: 'ready', available: true,
        } : {
          probUp: null, confidence: null, side: null,
          ensembleProbUp: null, alpha: 0,
          baseProbUp: null, hybridDeltaProb: 0, hybridActive: false, hybridId: null,
          source: 'Rule-only', status: isMLReady() ? 'ready' : 'not_loaded',
          modelId: getModelId(),
          available: false,
        },

        // Connection statuses
        binanceConnected: isBinanceConnected(),
        binancePrice: lastPrice,
        coinbaseConnected: isCoinbaseConnected(),
        coinbasePrice: getCoinbasePrice(),
        polyLiveConnected, chainlinkWssConnected,
        chainlinkSource: chainlinkResolved.source,
        markout: getMarkoutStats(),

        // Real USDC balance
        usdcBalance: usdcBalData ? {
          balance: usdcBalData.balance, allowance: usdcBalData.allowance,
          fetchedAt: usdcBalData.fetchedAt,
          drift: Math.abs(getBankroll() - usdcBalData.balance),
        } : null,

        // MetEngine smart money gate status (for BotPanel display)
        metEngine: getMetEngineStats(),

        // Recovery buy status
        recoveryBuy: getRecoveryStatus(),

        // Limit order status
        limitOrder: getEffectiveLimitOrderConfig().enabled ? getLimitOrderStatus() : { enabled: false },

        // Market tape recorder health (record-only; the file count is refreshed every 10s)
        tape: getTapeDashboardStatus(10_000),

        // ML model switcher & per-model profile state
        mlControl: getModelControlState(),
      };
    });

    // Periodic save
    if (pollCounter % 120 === 0) {
      setMarketTradeCounts(exportMarketTradeCounts()); // H7: persist trade counts
      setLastLossTimestamp(getFilterLastLoss());         // FINTECH: persist loss cooldown
      saveFeedbackToDisk();
      saveSignalPerfToDisk();
      savePositionState();
    }

  } catch (err) {
    log.error(`Poll error: ${err.stack || err.message}`);
  } finally {
    polling = false;
    lastPollCompletedMs = Date.now();
    if (pendingUrgentPoll && !paused && !modelSwitching && !immediatePollQueued) {
      pendingUrgentPoll = false;
      if (immediatePollTimer) {
        clearTimeout(immediatePollTimer);
        immediatePollTimer = null;
      }
      immediatePollQueued = true;
      setImmediate(() => {
        immediatePollQueued = false;
        void pollOnce();
      });
    }
  }
}
