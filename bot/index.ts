/**
 * Polymarket BTC 15-Minute Auto-Trading Bot — MAXIMUM SPEED
 *
 * Architecture:
 *   4 WebSocket streams (Binance price + CLOB orderbook + Polymarket LiveData + Chainlink WSS)
 *   + Tiered REST polling (1m klines every 2s, 5m every 10s, market discovery every 30s)
 *   + XGBoost ML inference + 10 TA indicators + Kelly bet sizing
 *
 * Entry point: polyfills → init services → start WS streams → start poll loop → handle shutdown.
 */

import { config as dotenvConfig } from 'dotenv';
import { setDefaultResultOrder } from 'node:dns';
import { dirname as _dotenvDirname, resolve as _dotenvResolve } from 'path';
import { fileURLToPath as _dotenvFtu } from 'url';
// Force IPv4-first DNS resolution: avoids hanging/failing on hosts with dead IPv6 routes (e.g. Telegram API on VPS).
setDefaultResultOrder('ipv4first');
// ENV LOADING NOTE:
// Primary: --env-file=./bot/.env in ecosystem.config.cts (Node.js native, loads before TS)
// Backup: dotenvConfig() below (for manual `node bot/index.ts` without --env-file flag)
// ES module imports are hoisted above this call, so BOT_CONFIG reads process.env during import.
// With --env-file, env is already set → BOT_CONFIG correct. Without it, some === 'true' checks
// default to false (safe). Critical paths (Telegram, pre-market) read process.env directly.
dotenvConfig({ path: _dotenvResolve(_dotenvDirname(_dotenvFtu(import.meta.url)), '.env') });

// ── Node.js polyfills for browser APIs used by shared modules ──
if (typeof globalThis.localStorage === 'undefined') {
  const storage = new Map<string, string>();
  globalThis.localStorage = {
    get length() { return storage.size; },
    clear() { storage.clear(); },
    getItem(key: string) { return storage.get(key) ?? null; },
    key(index: number) { return Array.from(storage.keys())[index] ?? null; },
    removeItem(key: string) { storage.delete(key); },
    setItem(key: string, val: string) { storage.set(key, String(val)); },
  };
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
}

import { BOT_CONFIG, CONFIG, ACTIVE_ASSET_PROFILE } from './src/config.ts';
import { setLogLevel, log } from './src/logger.ts';
import { getModelId, loadMLModelFromDisk, reloadMLModelFromDisk } from './src/adapters/mlLoader.ts';
import { loadFeedbackFromDisk, saveFeedbackToDisk } from './src/adapters/feedbackStore.ts';
import { loadSignalPerfFromDisk, saveSignalPerfToDisk } from './src/adapters/signalPerfStore.ts';
import { loadState, saveState as savePositionState, getStats, getCurrentPosition, getBankroll, setBankroll, resetDailyBaseline } from './src/trading/positionTracker.ts';
import { forceDryRunEnv } from './src/trading/tradingMode.ts';
import { initClobClient, verifyClobV2Readiness, cancelAllOrders, getOpenOrders, getUsdcBalance, updateConditionalApproval, stopClobHeartbeat } from './src/trading/clobClient.ts';
import { GTD_MIN_LEAD_SEC, worstCaseLimitLeadSec } from './src/trading/orderConstraints.ts';
import { initDataStreams, shutdownDataStreams, isDataStreamsConfigured } from './src/adapters/chainlinkDataStreams.ts';
import { connect as connectBinanceWs, disconnect as disconnectBinanceWs, getPrice as getBinanceWsPrice, getRecentPriceWindow as getBinanceRecentPriceWindow, setOnBinanceTick } from './src/streams/binanceWs.ts';
import { connect as connectBinancePerpWs, disconnect as disconnectBinancePerpWs, getPerpSnapshot as getBinancePerpSnapshot } from './src/streams/binancePerpWs.ts';
import { connect as connectCoinbaseWs, disconnect as disconnectCoinbaseWs, getPrice as getCoinbaseWsPrice } from './src/streams/coinbaseWs.ts';
import { getDeribitIvSnapshot } from './src/adapters/deribitIv.ts';
import { loadD1StationaryModel } from './src/ml/d1StationaryModel.ts';
import { connectClobUserWs, disconnectClobUserWs } from './src/streams/clobUserWs.ts';
import { connect as connectClobWs, disconnect as disconnectClobWs, setOnClobTick } from './src/streams/clobWs.ts';
import { connect as connectPolyLiveWs, disconnect as disconnectPolyLiveWs, getPrice as getPolyLiveWsPrice } from './src/streams/polymarketLiveWs.ts';
import { startTwapFeed, stopTwapFeed, getLatestTwap, getTwapFeedHealth } from './src/streams/chainlinkTwap.ts';
import { connect as connectChainlinkWss, disconnect as disconnectChainlinkWss, getPrice as getChainlinkWssPrice } from './src/streams/chainlinkWss.ts';
import { startMarketTape, stopMarketTape } from './src/tape/marketTape.ts';
import { pollOnce, scheduleImmediatePoll, pauseBot, resumeBot, registerPositionCallback, resetEntryRegime, getPriceToBeatForTape, runWithModelSwitchLock, resetAfterModelSwitch } from './src/loop.ts';
import { startStatusServer, stopStatusServer, registerBotControl, registerPositionManager, registerTraderDiscovery, registerUsdcSync, registerModelControl } from './src/statusServer.ts';
import { hasPendingOrder } from './src/trading/fillTracker.ts';
import { isLimitOrderActive } from './src/engines/limitOrderManager.ts';
import { initModelProfiles, listStoredModels, switchActiveModel, saveModelProfile, resetModelProfile, getActiveModelProfile } from './src/ml/modelProfiles.ts';
import { maybeAutoArchiveOnStrategyChange } from './src/trading/strategyEpoch.ts';
import { initRuntimeIntegrations, recordRuntimeEvent, shutdownRuntimeIntegrations } from './src/services/runtimeIntegrations.ts';
import { flush as flushPtbHealth } from './src/monitoring/ptbHealth.ts';
import { startLivenessWatch, stopLivenessWatch } from './src/monitoring/processLiveness.ts';
import { startReportServer, stopReportServer } from './src/services/reportServer.ts';
import { loadPositions, startPolling as startPositionPolling, stopPolling as stopPositionPolling, getMergedPositions, closePosition } from './src/trading/positionManager.ts';
import { loadTrackedTraders, fullScan, getTrackedTraders, getDiscoveredTraders, addTrackedTrader, removeTrackedTrader, simulateTrader } from './src/discovery/traderDiscovery.ts';
import { startReconciler, stopReconciler } from './src/trading/journalReconciler.ts';
import { startRedeemer, stopRedeemer } from './src/trading/redeemer.ts';
import { startMonitor, stopMonitor } from './src/monitoring/perfMonitor.ts';
import { scheduleDailySummary, stopDailySummary, loadEntrySnapshotFromDisk } from './src/trading/tradeJournal.ts';
import { scheduleEvaluationReport, stopEvaluationReport, setTripwirePauseHandler } from './src/monitoring/evaluationReport.ts';
import { verifyPendingFallbacks } from './src/trading/fallbackVerifier.ts';

// AI Agent modules
import { initOpenRouter } from './src/ai/openrouterClient.ts';
import { loadAnalysisFromDisk, maybeAnalyze, getLastAnalysis } from './src/ai/postTradeAnalyst.ts';
import { maybeOptimize } from './src/ai/selfOptimizer.ts';
import { initLLMRegime, maybeClassify as maybeClassifyRegime } from './src/ai/regimeClassifier.ts';
import { initJevAdvisor } from './src/ai/jevAdvisor.ts';
import { initMlOnlineCalibration } from './src/ml/onlineCalibration.ts';
import { initMetaLabeler } from './src/ml/metaLabeler.ts';
import { notify } from './src/monitoring/notifier.ts';
import { startupAlert } from './src/monitoring/alertTemplates.ts';

// Monitoring / guards
import { initMacroCalendar, fetchMacroEvents } from './src/monitoring/macroCalendar.ts';
import { startGlobalRiskMonitor, stopGlobalRiskMonitor } from './src/monitoring/globalRisk.ts';

import { envInt } from './src/utils/env.ts';

// Poll interval: 500ms — actual execution ~150ms, well within Binance rate limits
// Bounded: an unparsable value used to reach setInterval as NaN (= 1 ms) and a 0 as a busy loop.
const POLL_MS = envInt(process.env.POLL_INTERVAL_MS, 500, 50, 60_000);

// ── Configure logging ──
setLogLevel(BOT_CONFIG.logLevel);

log.info('='.repeat(60));
log.info(`  Polymarket ${ACTIVE_ASSET_PROFILE.code} 15m Auto-Trading Bot (MAX SPEED)`);
log.info('='.repeat(60));
log.info(`Mode: ${BOT_CONFIG.dryRun ? 'DRY RUN (no real orders)' : 'LIVE TRADING'}`);
log.info(`Configured bankroll: ${BOT_CONFIG.bankroll} (state.json may override after load)`);
log.info(`Poll interval: ${POLL_MS}ms (+ real-time WS streams)`);
log.info(`Max daily loss: ${BOT_CONFIG.maxDailyLossPct}%`);
log.info(`Max consecutive losses: ${BOT_CONFIG.maxConsecutiveLosses}`);

async function failLiveStartup(reason: string, err?: unknown): Promise<void> {
  const detail = String((err as any)?.message ?? err ?? '').replace(/\s+/g, ' ').slice(0, 240);
  log.error('LIVE startup failed: ' + reason + (detail ? ' — ' + detail : ''));
  log.error('Reverting to DRY_RUN and restarting; no live orders were placed.');
  forceDryRunEnv();
  try {
    await notify('critical', '🚨 LIVE startup failed: ' + reason + (detail ? ' — ' + detail : '') + '. Reverted to DRY RUN.', { key: 'trading_mode' });
  } catch { /* best effort */ }
  process.exit(1);
}

async function main() {
  startReportServer();

  // 1. Init CLOB client (only if live trading)
  if (!BOT_CONFIG.dryRun) {
    try {
      await initClobClient();
    } catch (err) {
      await failLiveStartup('CLOB client init failed', err);
      return;
    }

    // 1a. Cancel orphan orders from previous session BEFORE first poll.
    // Stale orders may execute during the ~700ms startup window, causing
    // phantom positions (tokens received but no position state tracked).
    try {
      const openOrders = await getOpenOrders();
      if (openOrders.length > 0) {
        log.warn(`Startup cleanup: ${openOrders.length} orphan order(s) found — cancelling`);
        await cancelAllOrders();
        log.info('Startup cleanup: orphan orders cancelled');
      } else {
        log.info('Startup cleanup: no orphan orders');
      }
    } catch (err) {
      log.warn(`Startup cleanup failed (non-fatal): ${err.message}`);
    }

    // 1b. Auto-activate deposits — wrap proxy USDC.e into pUSD if any.
    // Gated by AUTO_ACTIVATE_DEPOSITS env var; respects DRY_RUN. Non-fatal.
    // Runs on STARTUP + periodically every AUTO_ACTIVATE_INTERVAL_MIN minutes
    // (default 60 min). Prevents ghost-drawdown from settlement-returned USDC.e.
    if (process.env.AUTO_ACTIVATE_DEPOSITS === 'true') {
      const { autoActivateOnStartup } = await import('./src/trading/depositActivator.ts');

      const runActivate = async (label) => {
        try {
          const r = await autoActivateOnStartup();
          if (r.executed) {
            log.info(`Auto-activate (${label}): ${r.pusdAdded.toFixed(4)} pUSD added (${r.txs.length} txs)`);
          } else if (r.reason && r.reason !== 'disabled') {
            log.debug(`Auto-activate (${label}) skipped: ${r.reason}`);
          }
        } catch (err) {
          log.warn(`Auto-activate (${label}) failed (non-fatal): ${err.message}`);
        }
      };

      // Startup run
      await runActivate('startup');

      // Periodic run — default 60 min, configurable via AUTO_ACTIVATE_INTERVAL_MIN.
      // Set to 0 to disable periodic (startup-only).
      const intervalMin = Math.max(0, parseInt(process.env.AUTO_ACTIVATE_INTERVAL_MIN ?? '60', 10));
      if (intervalMin > 0) {
        const intervalMs = intervalMin * 60 * 1000;
        log.info(`Auto-activate periodic enabled: every ${intervalMin} minutes`);
        setInterval(() => runActivate('periodic').catch(() => {}), intervalMs);
      }
    }

    // 1c'. CLOB V2 readiness — fail closed. The funder must hold pUSD and have
    // approved CTF Exchange V2 for pUSD (BUY) and its outcome tokens (SELL).
    // View calls only: nothing is approved or wrapped here. Runs after the
    // opt-in auto-activate above so a wrap it just did is counted.
    try {
      await verifyClobV2Readiness();
    } catch (err) {
      await failLiveStartup('CLOB V2 readiness check failed', err);
      return;
    }
    // GTD orders need >= 180 s of lead on CLOB V2. Warn (do not change config)
    // when the limit window can place later than that allows.
    if (BOT_CONFIG.limitOrder?.enabled) {
      const lead = worstCaseLimitLeadSec(BOT_CONFIG.limitOrder.maxElapsedMin, BOT_CONFIG.limitOrder.expirationBufferSec);
      if (lead < GTD_MIN_LEAD_SEC) {
        log.warn(
          `LIMIT config: a placement at LIMIT_MAX_ELAPSED_MIN=${BOT_CONFIG.limitOrder.maxElapsedMin} with ` +
          `LIMIT_EXPIRATION_BUFFER_SEC=${BOT_CONFIG.limitOrder.expirationBufferSec} leaves ${lead}s of GTD lead; ` +
          `CLOB V2 needs ${GTD_MIN_LEAD_SEC}s, so late limit orders will be refused (FOK fallback applies)`,
        );
      }
    }

    // Start verified journal reconciler (on-chain trade history)
    startReconciler();

    // Start auto-redeemer for resolved positions
    if (BOT_CONFIG.redeemEnabled) startRedeemer();
  } else {
    log.info('DRY RUN mode — CLOB client not initialized');
  }

  // 1c. Postgres/Redis mirrors — AFTER orphan-order cleanup (connect retries can
  // take ~40s and must not widen the window where a stale resting order fills
  // untracked). Non-blocking: mirror functions no-op until connections are ready.
  void initRuntimeIntegrations()
    .then(() => recordRuntimeEvent('bot_startup', {
      dryRun: BOT_CONFIG.dryRun,
      pollMs: POLL_MS,
      statusPort: process.env.STATUS_PORT || '3099',
      reportPort: process.env.REPORT_PORT || '3101',
    }))
    .catch(err => log.warn(`Runtime integrations init failed (non-fatal): ${err.message}`));

  // 1b. Init Chainlink Data Streams WS (dormant if API key not configured)
  if (isDataStreamsConfigured()) {
    try {
      const connected = await initDataStreams();
      if (connected) log.info('Chainlink Data Streams: WS stream connected');
    } catch (err) {
      log.warn(`Chainlink Data Streams init failed (non-fatal): ${err.message}`);
    }
  } else {
    log.info('Chainlink Data Streams: dormant (CHAINLINK_DS_API_KEY not set — PTB falls back to polymarket_page/chainlink_round)');
  }

  // 2. Load ML model from disk & apply per-model profile overrides
  const mlOk = loadMLModelFromDisk();
  if (!mlOk) {
    log.warn('ML model not loaded — running rule-based only');
  }
  initModelProfiles(mlOk ? getModelId() : null);

  // 2a. Load stationary 1 Hz D1 model artifact (fail-open if absent; opt-in via D1_MODEL_ENABLED=true).
  const d1Ok = loadD1StationaryModel();
  if (d1Ok) {
    log.info('D1 stationary 1 Hz model loaded (opt-in via D1_MODEL_ENABLED=true)');
  } else {
    log.debug('D1 stationary 1 Hz model artifact not found — fail-open');
  }

  // 2b. Auto-archive previous strategy & reset paper bankroll to starting bankroll ($100)
  // whenever strategy-defining config/env/profile/model changed (opt-in via AUTO_ARCHIVE_ON_CONFIG_CHANGE=true).
  const startupEpoch = maybeAutoArchiveOnStrategyChange({
    trigger: 'startup',
    modelId: mlOk ? getModelId() : null,
    profile: getActiveModelProfile(),
  });
  if (startupEpoch.archived) {
    log.info(`Startup auto-archive complete: ${startupEpoch.archiveId} → fresh bankroll $${startupEpoch.newBankroll?.toFixed(2)}`);
  }

  // 3. Load feedback history + signal performance
  loadFeedbackFromDisk();
  loadSignalPerfFromDisk();

  // 4. Load position state
  loadState();

  // RC1 Fix: restore entry snapshot from disk (survives restarts)
  loadEntrySnapshotFromDisk();

  const stats = getStats();
  log.info(`Position state: bankroll=${stats.bankroll.toFixed(2)}, trades=${stats.totalTrades}, W/L=${stats.wins}/${stats.losses}`);

  // Live accounting must start from the real pUSD collateral, never the paper
  // bankroll. Live state/journal use separate files (state.live.json /
  // trade_journal.live.jsonl), so this is also the first live-mode seed.
  if (!BOT_CONFIG.dryRun) {
    try {
      const balance = await getUsdcBalance();
      const onChain = Number(balance?.balance);
      if (!Number.isFinite(onChain) || onChain <= 0) {
        throw new Error('pUSD balance is zero or unreadable');
      }
      setBankroll(onChain);
      resetDailyBaseline();
      log.info(`Live bankroll seeded from pUSD: ${onChain.toFixed(2)}`);
    } catch (err) {
      await failLiveStartup('pUSD bankroll sync failed', err);
      return;
    }
  }

  // 4b. Re-check settlements that were booked from price_fallback (the market
  // switch aborts the oracle retries at expiry) against Polymarket's real
  // resolution, and correct the journal + dry-run bankroll where they differ.
  // Runs in both modes; state must be loaded first (it may adjust the bankroll).
  void verifyPendingFallbacks()
    .then(s => { if (s.corrected > 0) log.warn(`Fallback sweep corrected ${s.corrected} settlement(s) — see journal exit.correctedFrom`); })
    .catch(err => log.warn(`Fallback sweep failed (non-fatal): ${err.message}`));

  // 4a. If there's an existing open position, pre-approve its conditional token.
  // This ensures ERC1155 setApprovalForAll is set so cut-loss sells don't fail.
  if (!BOT_CONFIG.dryRun) {
    const openPos = getCurrentPosition();
    if (openPos && !openPos.settled && openPos.tokenId) {
      log.info(`Open position found at startup — ensuring conditional token approval for ${openPos.tokenId.slice(0, 12)}...`);
      updateConditionalApproval(openPos.tokenId).catch(err =>
        log.warn(`Startup conditional approval skipped: ${err.message}`)
      );
    }
  }

  // 4b. Start performance monitor (read-only — safe in both live + dry-run)
  // Must come AFTER loadState() so getStats() reads initialized bankroll/trades
  startMonitor();

  // 4c. Schedule daily trade summary (Telegram alert at midnight ET)
  scheduleDailySummary();
  // Daily evaluation-window report (win rate vs breakeven since EVAL_WINDOW_START).
  setTripwirePauseHandler((reason) => pauseBot(reason));
  scheduleEvaluationReport();

  // 4d. Initialize AI agent (OpenRouter + post-trade analysis)
  if (BOT_CONFIG.ai.enabled) {
    initOpenRouter(BOT_CONFIG.ai);
    loadAnalysisFromDisk();
    log.info(`AI Agent: model=${BOT_CONFIG.ai.model}, interval=${Math.round(BOT_CONFIG.ai.analyzeIntervalMs / 60_000)}min, autoOptimize=${BOT_CONFIG.ai.autoOptimize}`);
  } else {
    log.info('AI Agent: disabled (set AI_AGENT_ENABLED=true to enable)');
  }

  // 4d2. Initialize Macro Event Guard (free FF calendar, runs regardless of AI agent).
  initMacroCalendar();

  // 4d2b. Global-risk pilot: record-only macro/geopolitical/news context.
  startGlobalRiskMonitor();

  // 4d3. Initialize LLM Regime Classifier (requires AI agent + OpenRouter).
  if (BOT_CONFIG.ai.enabled) {
    initLLMRegime();
  } else if (BOT_CONFIG.llmRegime?.enabled) {
    log.warn('LLM Regime enabled but AI_AGENT_ENABLED=false — classifier will not run');
  }

  // 4d4. Initialize JEV / TypeSafe System One decision advisor (independent of OpenRouter).
  initJevAdvisor();
  initMlOnlineCalibration();
  initMetaLabeler(BOT_CONFIG.journalFile);

  // 5. Start WebSocket streams (real-time data)
  log.info('Connecting WebSocket streams...');
  connectBinanceWs();
  connectBinancePerpWs();
  connectCoinbaseWs();
  connectClobWs();
  connectClobUserWs();
  connectPolyLiveWs();
  // Chainlink 60 s TWAP — what the markets settle on; source of the exact price to beat.
  startTwapFeed();
  connectChainlinkWss();

  // 5b. Position manager + trader discovery (load BEFORE server starts)
  loadPositions();
  loadTrackedTraders();
  startPositionPolling();
  registerPositionCallback(getMergedPositions);

  // W2: Register ALL callbacks BEFORE starting server — prevents race where
  // dashboard connects and sends commands before callbacks are set
  registerBotControl(pauseBot, resumeBot, resetEntryRegime, resetDailyBaseline);
  registerPositionManager({ getPositions: () => getMergedPositions(getCurrentPosition()), closePosition });
  registerTraderDiscovery({
    scan: fullScan,
    getTracked: getTrackedTraders,
    getDiscovered: getDiscoveredTraders,
    addTracker: addTrackedTrader,
    removeTracker: removeTrackedTrader,
    simulate: simulateTrader,
  });
  registerUsdcSync(getUsdcBalance);
  const reloadFreshSessionAfterArchive = () => {
    loadFeedbackFromDisk();
    loadSignalPerfFromDisk();
    loadState();
  };
  const checkLiveStrategyRollover = (trigger: string) => maybeAutoArchiveOnStrategyChange({
    trigger,
    modelId: getModelId(),
    profile: getActiveModelProfile(),
    hasOpenPosition: Boolean(getCurrentPosition()),
    hasActiveLimitOrder: isLimitOrderActive(),
    onArchived: reloadFreshSessionAfterArchive,
  });

  registerModelControl({
    list: () => listStoredModels(),
    switchModel: async (targetModelId: string) => {
      const res = await switchActiveModel(targetModelId, {
        reloadModel: reloadMLModelFromDisk,
        hasPendingOrder,
        isLimitOrderActive,
        getOpenPosition: getCurrentPosition,
        runExclusive: runWithModelSwitchLock,
        resetPostSwitch: resetAfterModelSwitch,
      });
      if (res?.ok) {
        const autoArchive = checkLiveStrategyRollover('switchMlModel');
        return { ...res, autoArchive };
      }
      return res;
    },
    saveProfile: (modelId: string, profile: unknown) => {
      const res = saveModelProfile(modelId, profile) as Record<string, unknown>;
      if (res?.ok) {
        const autoArchive = checkLiveStrategyRollover('saveModelProfile');
        return { ...res, autoArchive };
      }
      return res;
    },
    resetProfile: (modelId: string) => {
      const res = resetModelProfile(modelId) as Record<string, unknown>;
      if (res?.ok) {
        const autoArchive = checkLiveStrategyRollover('resetModelProfile');
        return { ...res, autoArchive };
      }
      return res;
    },
  });

  // 5c. Start status broadcast server (dashboard integration)
  startStatusServer();

  // 5c2. Startup alert (formatted; Telegram/Discord). Disable with TELEGRAM_NOTIFY_STARTUP=false.
  if (process.env.TELEGRAM_NOTIFY_STARTUP !== 'false') {
    const twapHealth = getTwapFeedHealth() as { mode?: string } | null;
    void notify('info', startupAlert({
      dryRun: BOT_CONFIG.dryRun,
      bankroll: getBankroll(),
      jevMode: BOT_CONFIG.jev?.mode ?? null,
      jevProvider: process.env.JEV_PROVIDER || 'openrouter',
      twapMode: twapHealth?.mode ?? null,
      clobV2: !BOT_CONFIG.dryRun,
      modelId: getModelId(),
    }), { key: 'startup' });
  }

  // 6. Start poll loop
  log.info(`Starting poll loop (every ${POLL_MS}ms)...`);
  log.info('-'.repeat(60));

  // 5d. Market tape: 1 Hz book + trades + BTC feeds for future training data.
  // Own CLOB socket and total entry points — it cannot affect trading.
  startMarketTape({
    getContext: () => {
      const ptb = getPriceToBeatForTape();
      const btcNow = getBinanceWsPrice();
      let cbNow: number | null = null;
      let ivNow: number | null = null;
      let perpNow: { price: number | null; bid: number | null; ask: number | null; flowUsd1s: number | null } | null = null;
      try { cbNow = getCoinbaseWsPrice(); } catch { cbNow = null; }
      try { ivNow = getDeribitIvSnapshot(btcNow)?.dvolPct ?? null; } catch { ivNow = null; }
      try { perpNow = getBinancePerpSnapshot(); } catch { perpNow = null; }
      return {
        btc: btcNow,
        chainlink: getChainlinkWssPrice(),
        polyLive: getPolyLiveWsPrice(),
        ptb: ptb.value,
        ptbSource: ptb.source,
        twap: getLatestTwap()?.value ?? null,
        twapTs: getLatestTwap()?.ts ?? null,
        cb: cbNow,
        iv: ivNow,
        pf: perpNow?.price ?? null,
        pfb: perpNow?.bid ?? null,
        pfa: perpNow?.ask ?? null,
        pff: perpNow?.flowUsd1s ?? null,
      };
    },
  });

  // Small delay for WS to connect before first poll
  await new Promise(r => setTimeout(r, 500));

  await pollOnce();
  setOnBinanceTick(() => {
    if (process.env.D1_SHOCK_TAKER_ENABLED === 'true') {
      const win3s = getBinanceRecentPriceWindow(3_000);
      if (win3s.tickCount >= 2 && Math.abs(win3s.deltaPct) >= 0.04) {
        scheduleImmediatePoll(true);
        return;
      }
    }
    scheduleImmediatePoll();
  });
  setOnClobTick(scheduleImmediatePoll);
  const intervalId = setInterval(pollOnce, POLL_MS);
  // Exit non-zero if polls stop completing (alive but blind) so the supervisor
  // restarts us — the only watchdog available on a hosted platform.
  startLivenessWatch();

  // 6b. AI analysis interval (runs alongside poll loop)
  let aiIntervalId = null;
  if (BOT_CONFIG.ai.enabled) {
    aiIntervalId = setInterval(async () => {
      try {
        const stats = getStats();
        await maybeAnalyze(stats.totalTrades);
        await maybeOptimize();
        // LLM Regime classifier (P2) — internally throttled by intervalMs
        if (BOT_CONFIG.llmRegime?.enabled) {
          await maybeClassifyRegime();
        }
      } catch (err) {
        log.debug(`AI interval error: ${err.message}`);
      }
    }, 60_000); // Check every minute (actual analysis throttled by analyzeIntervalMs)
  }

  // 6c. Macro calendar refresh interval (independent of AI agent)
  let macroIntervalId = null;
  if (BOT_CONFIG.macro?.enabled) {
    macroIntervalId = setInterval(() => {
      fetchMacroEvents().catch(err => log.debug(`Macro refresh: ${err.message}`));
    }, Math.min(BOT_CONFIG.macro.fetchIntervalMs ?? 6 * 60 * 60 * 1000, 6 * 60 * 60 * 1000));
  }

  // 7. Graceful shutdown handler
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info(`\n${signal} received — shutting down gracefully...`);
    // Every step below can await the network (CLOB cancel, DB close). A hung one must not
    // keep the process — and the unsaved state — alive until the supervisor SIGKILLs it.
    const hardExit = setTimeout(() => {
      log.error('Shutdown timed out after 20s — forcing exit');
      process.exit(1);
    }, 20_000);
    hardExit.unref?.();
    // State first (cheap, local); saved again after the order cancel below.
    try { saveFeedbackToDisk(); saveSignalPerfToDisk(); savePositionState(); } catch (err) { log.warn(`Early state save failed: ${err.message}`); }
    clearInterval(intervalId);
    stopLivenessWatch();
    if (aiIntervalId) clearInterval(aiIntervalId);
    if (macroIntervalId) clearInterval(macroIntervalId);

    // Disconnect WebSockets
    setOnBinanceTick(null);
    setOnClobTick(null);
    disconnectBinanceWs();
    disconnectBinancePerpWs();
    disconnectCoinbaseWs();
    disconnectClobWs();
    disconnectClobUserWs();
    disconnectPolyLiveWs();
    stopTwapFeed();
    disconnectChainlinkWss();
    stopMarketTape();

    // Stop status server + position polling + reconciler + redeemer + monitor + daily summary
    stopStatusServer();
    await stopReportServer();
    stopPositionPolling();
    stopReconciler();
    stopRedeemer();
    stopMonitor();
    stopGlobalRiskMonitor();
    stopDailySummary();
    stopEvaluationReport();
    try { await shutdownDataStreams(); } catch { /* ignore */ }
    // Persist the partial PTB-health window so a restart does not lose it.
    try { flushPtbHealth(); } catch { /* ignore */ }

    // Cancel open orders (live mode only)
    stopClobHeartbeat();
    if (!BOT_CONFIG.dryRun) {
      try {
        await cancelAllOrders();
      } catch (err) {
        log.warn(`Could not cancel orders: ${err.message}`);
      }
    }

    // Save all state
    saveFeedbackToDisk();
    saveSignalPerfToDisk();
    savePositionState();

    const finalStats = getStats();
    log.info('='.repeat(60));
    log.info('  Session Summary');
    log.info('='.repeat(60));
    log.info(`Bankroll: $${finalStats.bankroll.toFixed(2)}`);
    log.info(`Daily P&L: ${finalStats.dailyPnL >= 0 ? '+' : ''}$${finalStats.dailyPnL.toFixed(2)} (${finalStats.dailyPnLPct.toFixed(1)}%)`);
    log.info(`Trades: ${finalStats.totalTrades} (${finalStats.wins}W/${finalStats.losses}L = ${(finalStats.winRate * 100).toFixed(0)}%)`);
    log.info('State saved. Goodbye.');

    await recordRuntimeEvent('bot_session_summary', {
      bankroll: finalStats.bankroll,
      dailyPnL: finalStats.dailyPnL,
      totalTrades: finalStats.totalTrades,
      wins: finalStats.wins,
      losses: finalStats.losses,
      winRate: finalStats.winRate,
    });
    await shutdownRuntimeIntegrations();

    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ── Global crash guards ──
// These catch errors that escape all try/catch blocks and would otherwise
// kill the process silently. Log the full stack trace before exiting so
// post-mortem debugging is possible.
function formatError(value: unknown): string {
  if (value instanceof Error) return value.stack || value.message;
  return String(value);
}

process.on('uncaughtException', (err) => {
  // Use console.error as fallback — logger itself might be broken
  const msg = `UNCAUGHT EXCEPTION — bot will restart: ${formatError(err)}`;
  try { log.error(msg); } catch (_) { console.error(msg); }
  process.exit(1); // Exit so process manager (pm2 / systemd) can restart
});

process.on('unhandledRejection', (reason, promise) => {
  const msg = `UNHANDLED REJECTION at ${promise}: ${formatError(reason)}`;
  try { log.error(msg); } catch (_) { console.error(msg); }
  process.exit(1); // Exit so process manager can restart
});

main().catch(err => {
  log.error(`Fatal startup error: ${formatError(err)}`);
  console.error(err);
  process.exit(1);
});
