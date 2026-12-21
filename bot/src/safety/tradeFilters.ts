/**
 * Smart trade filters — reject trades in historically losing conditions.
 *
 * Filters (each returns { pass, reason }):
 * 1. ML Confidence gate — only trade when ML is confident
 * 2. Market near 50/50 — random walk territory, no edge
 * 2b. Extreme contrarian — market price outside safe range
 * 3. Low volatility — price won't move enough to resolve
 * 4. Min/max time remaining — too close/early for settlement
 * 4c. BTC distance from PTB — coin flip territory
 * 5. Cooldown after loss — avoid tilt/revenge trading
 * 6. Max trades per market
 * 7. Weekend low-liquidity (time gate — off unless TIME_GATES_ENABLED=true)
 * 8. Edge ceiling — hard cap at 20% for all regimes (high edge = 0-14% WR)
 * 9. Counter-trend momentum — don't fight strong BTC moves
 * 10. Hour-of-day blackout (time gate — off unless TIME_GATES_ENABLED=true)
 * 11. Trending regime protection
 * 12. Wide spread gate
 * 13. ML accuracy degradation
 * 14. VPIN — informed flow opposing signal
 * 15. Spread widening — sudden spread increase
 * 16. Asia session hard gate (time gate — off unless TIME_GATES_ENABLED=true)
 * 17. Extreme sentiment — block during panic/euphoria (Fear & Greed API)
 * 18. Macro event guard — block around high-impact macro events (CPI, FOMC, NFP)
 * 19. LLM regime advisory — block when LLM regime conflicts with signal direction
 */

import { TRADE_FILTERS } from '../../../src/config.ts';
import { BOT_CONFIG } from '../config.ts';
import { recordPtbSource } from '../monitoring/ptbHealth.ts';
import { isExactPtbSource } from '../engines/ptbSources.ts';
import { createLogger } from '../logger.ts';
import { envInt } from '../utils/env.ts';
import { checkExtremeSentiment } from '../engines/sentimentSignal.ts';
import { evaluateIntradayTimingGate } from './intradayTimingGate.ts';
import { evaluateStoikovQueueGate } from '../engines/makerFillGate.ts';
import { checkMacroEvent } from '../monitoring/macroCalendar.ts';
import { checkLLMRegimeAdvisory } from '../ai/regimeClassifier.ts';
import { checkJevAdvisory } from '../ai/jevAdvisor.ts';
import {
  readFilterThresholds,
  validateFilterThresholdOverrides,
  type FilterThresholds,
  type RuntimeFilterOverrideResult,
} from './filterThresholds.ts';

const log = createLogger('Filter');

const FILTER_LOG_THROTTLE_MS = 5_000;
const MAX_RECENT_FILTER_KEYS = 32;
const recentFilteredLogs = new Map<string, number>();

/** Collapse live numeric fluctuations into a stable key so 5s log throttling holds across ticks. */
export function normalizeFilterLogKey(reasons: string[]): string {
  return reasons
    .map(r => {
      const normalized = r.startsWith('EARLY phase anti-pucuk:')
        ? 'EARLY phase anti-pucuk'
        : r;
      return normalized.replace(/[+-]?\d+(?:\.\d+)?/g, '#');
    })
    .join(' | ');
}

// Every number the gates below compare against (filterThresholds.ts): the
// former literals as defaults, FILTER_* env overrides read once at load.
const THRESHOLDS = readFilterThresholds(process.env);
const BASE_THRESHOLDS: FilterThresholds = Object.freeze({ ...THRESHOLDS.values });
const T: FilterThresholds = { ...BASE_THRESHOLDS };
if (THRESHOLDS.overrides.length > 0) log.warn(`Filter thresholds overridden: ${THRESHOLDS.overrides.join(', ')}`);
for (const r of THRESHOLDS.refused) log.warn(`REFUSED filter threshold: ${r}`);

/** Baseline env-resolved thresholds (defaults plus FILTER_* env vars). */
export function getBaselineFilterThresholds(): FilterThresholds {
  return { ...BASE_THRESHOLDS };
}

/** The thresholds in force (baseline plus any active per-model overrides). */
export function getFilterThresholds(): FilterThresholds {
  return { ...T };
}

/**
 * Reset thresholds to env-resolved baseline and apply per-model overrides.
 * Returns accepted non-baseline overrides and any refused entries.
 */
export function applyFilterThresholdOverrides(
  overrides?: Record<string, unknown> | null,
): Omit<RuntimeFilterOverrideResult, 'values'> {
  const res = validateFilterThresholdOverrides(BASE_THRESHOLDS, overrides);
  Object.assign(T, res.values);
  const appliedKeys = Object.keys(res.applied);
  if (appliedKeys.length > 0) {
    log.info(`Active model filter overrides: ${appliedKeys.map(k => `${k}=${res.applied[k]}`).join(', ')}`);
  }
  for (const r of res.refused) log.warn(`REFUSED model filter override: ${r}`);
  return { applied: res.applied, refused: res.refused };
}

// Dry-run-only entry-price cap override.
//
// In DRY_RUN the point of the run is evidence, and the 68c hard cap is by far
// the biggest single gate: over 2h of live polling it was the sole blocker on
// 4,824 of 7,559 one-rule-away polls, and the bot took zero entries in 46,629
// polls. A filter set that admits nothing produces nothing to measure, and the
// go-live decision needs >=30 resolved dry-run trades to compare against the
// 52% benchmark.
//
// Deliberately gated on BOT_CONFIG.dryRun so it can never loosen a live bot:
// with real money at stake the cap stays 68c no matter what the env says. The
// override only ever RAISES the cap (0.68 floor), so a typo cannot tighten the
// live path either. Cleared automatically the moment DRY_RUN goes false.
//
// 2026-09-22 — the ceiling was examined and deliberately NOT tightened. Recorded
// here because the tempting version of this analysis is wrong in a way that is
// easy to repeat.
//
// Scoring 410 resolved Railway dry-run rows by entry price looks at first like
// "expensive entries lose", which argues for dropping the ceiling to 0.72. It
// does not survive using the bot's own settlement math. The fee is charged on
// the winning PROFIT, not on the cost (engines/settlementMath.ts), so breakeven
// is p / ((1-p)(1-r) + p), not the p + r(p) that a cost-side fee would give —
// about 1.0-1.3pp lower across the traded range. With the correct denominator:
//
//     0.50-0.575  n= 71  WR 63.4%  breakeven 55.7%   +7.7pp   PnL  +5.42
//     0.575-0.65  n=180  WR 64.4%  breakeven 61.4%   +3.0pp   PnL +12.88
//     0.65-0.68   n= 27  WR 63.0%  breakeven 66.6%   -3.7pp   PnL  -1.95
//     0.68-0.72   n= 58  WR 77.6%  breakeven 70.4%   +7.2pp   PnL  +7.56
//     0.72+       n= 65  WR 73.8%  breakeven 73.8%   +0.0pp   PnL  -0.10
//
// The band above 0.72 is not a loser, it is exactly breakeven, and its per-week
// split is +2.0pp / -2.0pp — noise. The series is not monotone either (0.65-0.68
// negative, then 0.68-0.72 the best in the book), which is what a price effect
// that does not really exist looks like. Tightening here would have been fitting
// to 65 trades under a formula that was itself wrong.
//
// The genuinely large historical leak, ML<45% at -19.88 over 10 trades, is the
// premarket long, and it was disabled on 2026-09-20 (PREMARKET_LONG_ENABLED).
//
// So the bound stays where it was. Anything that moves it should come from the
// clean fok_limit window, which is still far too small to carry the decision —
// see trading/breakevenMargin.ts for the number to watch.
const DRY_RUN_ENTRY_CAP_FLOOR = T.baseHardCap;
const DRY_RUN_ENTRY_CAP_CEILING = 0.95;

/**
 * Resolve the dry-run cap override, separating "not set" from "set to something
 * we refuse". envNum() is deliberately not used here: it returns its default for
 * an out-of-range value, which would leave an operator who set 0.75 staring at a
 * bot capped at 68c with nothing anywhere saying why. The bounds are still
 * enforced — just loudly.
 */
function resolveDryRunEntryCap(): { cap: number | null; refusal: string | null } {
  if (!BOT_CONFIG.dryRun) return { cap: null, refusal: null };

  const raw = process.env.DRY_RUN_HARD_ENTRY_CAP;
  if (raw == null) return { cap: null, refusal: null };

  const floorC = `${(DRY_RUN_ENTRY_CAP_FLOOR * 100).toFixed(0)}c`;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return {
      cap: null,
      refusal: `DRY_RUN_HARD_ENTRY_CAP="${raw}" is not a number — ignored, entry cap stays ${floorC}.`,
    };
  }
  if (parsed < DRY_RUN_ENTRY_CAP_FLOOR || parsed > DRY_RUN_ENTRY_CAP_CEILING) {
    return {
      cap: null,
      refusal:
        `DRY_RUN_HARD_ENTRY_CAP=${raw} is outside ${DRY_RUN_ENTRY_CAP_FLOOR}-${DRY_RUN_ENTRY_CAP_CEILING} ` +
        `— ignored, entry cap stays ${floorC}.`,
    };
  }
  return { cap: parsed, refusal: null };
}

const { cap: DRY_RUN_HARD_ENTRY_CAP, refusal: DRY_RUN_ENTRY_CAP_REFUSAL } = resolveDryRunEntryCap();

/** The dry-run entry cap actually in force, or null when none applies. Test seam. */
export function getDryRunEntryCap(): number | null {
  return DRY_RUN_HARD_ENTRY_CAP;
}

/** Why a configured override was not applied, or null when there is nothing to explain. */
export function getDryRunEntryCapRefusal(): string | null {
  return DRY_RUN_ENTRY_CAP_REFUSAL;
}

if (DRY_RUN_HARD_ENTRY_CAP != null) {
  log.warn(`DRY-RUN ONLY: entry-price hard cap raised 68c -> ${(DRY_RUN_HARD_ENTRY_CAP * 100).toFixed(0)}c ` +
           'to collect entries for the go-live comparison. Has no effect when DRY_RUN=false.');
}
if (DRY_RUN_ENTRY_CAP_REFUSAL != null) {
  log.warn(`REFUSED: ${DRY_RUN_ENTRY_CAP_REFUSAL}`);
}

// Module state for cooldown tracking
let lastLossTimestamp = 0;
let tradesThisMarket = {};  // { [slug]: count }

// Spread baseline tracker (rolling ring buffer for spread widening detection)
// H5 audit fix: scale buffer to ~5s of data regardless of poll rate (50ms→100, 3s→10)
const _pollMs = envInt(process.env.POLL_INTERVAL_MS, 500, 50, 60_000); // same default as bot/index.ts
const SPREAD_BUF_SIZE = Math.max(10, Math.min(200, Math.ceil(5000 / _pollMs)));
const spreadBuf = new Float64Array(SPREAD_BUF_SIZE);
let spreadBufIdx = 0;
let spreadBufCount = 0;

/** Record a spread observation for baseline computation. */
export function recordSpread(spread) {
  if (!Number.isFinite(spread) || spread <= 0) return;
  spreadBuf[spreadBufIdx] = spread;
  spreadBufIdx = (spreadBufIdx + 1) % SPREAD_BUF_SIZE;
  if (spreadBufCount < SPREAD_BUF_SIZE) spreadBufCount++;
}

function getSpreadBaseline() {
  if (spreadBufCount < 3) return null; // need ≥3 observations for meaningful baseline
  let sum = 0;
  for (let i = 0; i < spreadBufCount; i++) sum += spreadBuf[i];
  return sum / spreadBufCount;
}

// Session quality: US session and EU/US overlap are highest quality
// Off-hours and weekends have lower liquidity → lower reliability
const SESSION_QUALITY = {
  'US':           1.0,
  'EU/US Overlap': 0.85,  // v4: 1.0→0.85 — data: 69% WR (worst session), reduce bet sizing
  'Europe':       0.70,   // 2026-09-20: 123 Railway dry-run trades, 55.6% WR wk1 / 58.3% wk2,
                          // -17.05 total — below its own breakeven both weeks. The old "86% WR,
                          // best session" note dates from a pre-v16 era. Usually blocked outright
                          // via BLOCKED_SESSIONS; this value only applies if it is unblocked.
  'Asia':         0.70,   // 77% WR — tighten significantly (was 0.85)
  'Off-hours':    0.60,   // further tightened
};

/**
 * Sessions we have decided not to trade at all, from env (comma-separated,
 * matched case-insensitively against getSessionName()).
 *
 * Read once at module load: the value is operational config, and re-parsing it
 * on every poll would let a mid-flight env edit change behaviour between the
 * filter check and the order. Restart the bot to change it.
 *
 * Scope: this gates applyTradeFilters() only. engines/preMarketLong.ts never
 * calls it, so blocking 'EU/US Overlap' would NOT stop the 09:00-09:15 ET
 * premarket long, which falls inside that window — disable that strategy with
 * PREMARKET_LONG_ENABLED instead.
 */
const BLOCKED_SESSIONS = new Set(
  (process.env.BLOCKED_SESSIONS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean),
);

// Say what was parsed, at load, every time.
//
// 2026-09-20 this var was set on Railway but not present in the running
// container, and nothing in the logs distinguished "Europe is blocked" from
// "Europe simply had no qualifying signal" — the only available evidence was an
// absence of trades, which proves nothing. The set is operational config, not a
// secret (the values are session names), so printing it costs nothing and makes
// the gate verifiable from `railway logs` alone.
const SESSION_NAMES = Object.keys(SESSION_QUALITY);
if (BLOCKED_SESSIONS.size > 0) {
  const parsed = [...BLOCKED_SESSIONS];
  log.warn(`BLOCKED_SESSIONS active: [${parsed.join(', ')}] — these sessions will not trade at all.`);
  // A name that matches nothing silently blocks nothing. 'EU/US Overlap' in
  // particular is a distinct session from 'Europe' and must be spelled in full.
  const unknown = parsed.filter(p => !SESSION_NAMES.some(n => n.toLowerCase() === p));
  if (unknown.length > 0) {
    log.warn(`BLOCKED_SESSIONS contains ${unknown.length} name(s) matching no known session: ` +
             `[${unknown.join(', ')}]. Known sessions: [${SESSION_NAMES.join(', ')}]. These entries block nothing.`);
  }
} else {
  log.info('BLOCKED_SESSIONS not set — every session is tradeable.');
}

/**
 * Time-of-day / day-of-week gates: the ET blackout hours (filter 10), the
 * weekend ML floor (7) and the two Asia-session ML floors (1a, 16).
 *
 * Off by default since 2026-09-25 — operator decision: every hour and session
 * trades under the same signal rules. Their evidence was v1-era ("31.6% WR
 * during 16-23 ET", "Asia 69% WR") and predates the look-ahead fix, and with
 * the honest v2 model the Asia floor (ML conf ≥ 0.80, i.e. p ≥ 0.90) had
 * become a de-facto block. TIME_GATES_ENABLED=true restores all four.
 *
 * Not covered here: BLOCKED_SESSIONS (its own explicit switch, above),
 * SESSION_QUALITY (scales bet size, blocks nothing), the macro-event guard
 * (event-driven, MACRO_GUARD_ENABLED), and the in-market time-left gates.
 */
const TIME_GATES_ENABLED = (process.env.TIME_GATES_ENABLED ?? '').trim().toLowerCase() === 'true';
log.info(TIME_GATES_ENABLED
  ? 'TIME_GATES_ENABLED=true — blackout hours, weekend and Asia ML floors are active.'
  : 'Time gates off — no blackout hours, weekend or Asia-session floors (TIME_GATES_ENABLED=true restores them).');

/**
 * Run all trade filters. Returns { pass: boolean, reasons: string[], sessionQuality: number }
 */
export function applyTradeFilters({
  mlConfidence,
  mlAvailable,
  mlSide,          // ML model predicted side ('UP'|'DOWN'|null)
  marketPrice,     // the side's market price (e.g. marketUp if buying UP)
  atrRatio,
  timeLeftMin,
  marketSlug,
  consecutiveLosses,
  session,         // trading session name from getSessionName()
  btcPrice,        // current BTC price (for distance check)
  priceToBeat,     // PTB for current market (for distance check)
  tiltMlConfMin,   // raised ML confidence threshold during tilt protection (null = inactive)
  bestEdge,        // best edge from edge engine (model prob - market price)
  delta1m,         // BTC 1-minute price delta ($)
  signalSide,      // the side we want to enter ('UP'|'DOWN')
  regime,          // market regime ('trending'|'choppy'|'mean_reverting'|'moderate')
  etHour,          // current ET hour (0-23) for blackout filter
  spread,          // orderbook spread for bet-side token (decimal, e.g. 0.05 = 5%)
  mlAccuracy,      // ML-specific accuracy from getMLAccuracy() (0-1 or null)
  buyRatio,        // volume delta buy ratio (0-1, >0.5 = buyers dominating)
  ptbSource,       // PTB source tier ('data_streams'|'polymarket_gamma'|'polymarket_page'|'polymarket_page_prev'|'scheduled_ws'|'chainlink_round'|'polymarket_page_approx'|'oracle'|'pending'|null)
  pathEfficiency,  // 60s BTC path efficiency |net| / sum(|step|) in [0, 1] (null if <10s history)
  peakGapRatio,    // current |BTC - PTB| / window peak gap in signal direction in [0, 1] (null if peak < $15)
  orderbookImbalance = null, // UP bid pressure - DOWN bid pressure in [-1, 1]
  buyRatio300s = null,       // 300s (5-minute) Binance taker buy ratio in [0, 1]
  leadLagDirection = null,   // active 3s Binance lead-lag impulse direction ('UP'|'DOWN'|null)
  binanceDistPct = null,     // (Binance_now − Binance_open) / Binance_open * 100
  oracleDistPct = null,      // (Chainlink_settle − exact_PTB) / exact_PTB * 100
  twapPhysicsZ = null,       // normalized Chainlink TWAP lead (S − PTB) / (σ·√T_eff)
  rsiNow = null,             // current 14-period RSI (0-100) for anti-chase oversold/overbought guard
  stochK = null,             // current StochRSI K (0-100) for anti-chase oversold/overbought guard
  ruleSideProb = null,       // rule-engine directional probability for signalSide in [0, 1]
  recentFlips = null,        // signal direction flip count within current 15m window
  bbSqueeze = null,          // Bollinger Band squeeze active flag (boolean)
  hybridDeltaProb = null,    // hybrid residual probability delta (probUp - baseMlProbUp)
  baseMlProbUp = null,       // pre-hybrid base ML P(UP) in [0, 1] for hybrid-flip consensus guard
  jevConflict = null,        // JEV v5 direction conflicts with signalSide (boolean)
  realizedVolPct = null,     // 15-min fractional realized volatility (volatility.ts) for Gate 22
  sideBook = null,           // Bet side L1 book { bestBid, bestAsk, bidSize, askSize } for Gate 23
}: Record<string, any>) {
  const reasons = [];

  // Raw ML side probability and raw ML edge (independent of Rule Engine inflation).
  // Used to prevent Rule Engine momentum spikes (e.g. ruleSideProb = 95%) from
  // triggering highEdgeBypass / lateEdgeBypass / trendingEdgeBypass when ML's own
  // edge over the entry price is thinner than T.bypassMinMlEdge.
  const mlAlignedWithSignal = !mlSide || !signalSide || mlSide === signalSide;
  const mlSideProb = (mlAvailable && mlConfidence != null && Number.isFinite(mlConfidence))
    ? (mlAlignedWithSignal ? (0.5 + mlConfidence / 2) : (0.5 - mlConfidence / 2))
    : null;
  const rawMlEdge = (mlSideProb != null && marketPrice != null && Number.isFinite(marketPrice))
    ? (mlSideProb - marketPrice)
    : null;
  const mlEdgeOkForBypass = T.bypassMinMlEdge <= 0 || rawMlEdge == null || rawMlEdge >= T.bypassMinMlEdge;

  // 0. Blocked session — hard gate, evaluated before every bypass below.
  // The bypasses in this module (high edge, oracle-lag, ML high-confidence) relax
  // SIGNAL thresholds. A session we have decided not to trade is not a signal
  // threshold, so none of them may unblock it.
  if (BLOCKED_SESSIONS.size > 0 && typeof session === 'string' && session
      && BLOCKED_SESSIONS.has(session.toLowerCase())) {
    reasons.push(`${session} session blocked (BLOCKED_SESSIONS)`);
  }

  // Oracle Lag Sniper bypass — concept from JonathanPetersonn/oracle-lag-sniper (60.7% OOS WR).
  // When PTB is EXACT (data_streams or polymarket_gamma) AND we have ≥5min for repricing
  // AND BTC moved ≥0.07% AND token is cheap (≤62c), the empirical edge comes from oracle/gamma
  // leading CLOB repricing by ~55s. Relax ML threshold (75% vs default 80%) — the price feed
  // IS the signal. Gated by env LATE_SNIPER_ENABLED so user can A/B-test impact.
  const lateSniperEnabled = process.env.LATE_SNIPER_ENABLED === 'true';
  // 2026-09-25: data_streams dropped (the adapter's default is the spot stream).
  const isExactPtbForSniper = ['polymarket_gamma'].includes(ptbSource);
  const oracleLagBypass = lateSniperEnabled
    && isExactPtbForSniper
    && timeLeftMin != null && timeLeftMin >= T.oracleLagMinTimeLeft
    && marketPrice != null && marketPrice <= T.oracleLagMaxPrice
    && delta1m != null && btcPrice != null
    && Math.abs(delta1m / btcPrice) >= T.oracleLagMinBtcMove  // 0.07% BTC movement threshold
    && mlAvailable && mlConfidence != null && mlConfidence >= T.oracleLagMlMin;

  // 1. ML Confidence gate
  // During tilt protection (post-cut-loss), use the higher threshold.
  // Edge bypass (Audit v5 A+B): When edge ≥ 15%, the price-based signal is strong enough
  // that moderate ML uncertainty shouldn't block. Relax ML threshold from 65% → 45%.
  // Rationale: edge = modelProb - marketPrice. At 15%+ edge, ensemble strongly favors the side
  // even if ML specifically is uncertain (rule-based indicators still contribute).
  const highEdgeBypass = bestEdge != null && bestEdge >= T.highEdgeBypass && mlEdgeOkForBypass;
  const baseMLMin = (highEdgeBypass || oracleLagBypass)
    ? Math.max(T.hardMlFloor, Math.min(T.mlConfMin, T.mlConfRelaxed)) // relax to 45% when edge or oracle-lag triggers (never below hard floor)
    : T.mlConfMin;
  const mlConfMin = (tiltMlConfMin != null && tiltMlConfMin > baseMLMin)
    ? tiltMlConfMin
    : baseMLMin;
  if (mlAvailable && mlConfidence != null) {
    if (T.hardMlFloor > 0 && mlConfidence < T.hardMlFloor) {
      reasons.push(`ML conf ${(mlConfidence * 100).toFixed(0)}% < ${(T.hardMlFloor * 100).toFixed(0)}% absolute floor`);
    } else if (mlConfidence < mlConfMin) {
      const tiltTag = tiltMlConfMin != null ? ' [tilt]' : '';
      const edgeTag = highEdgeBypass ? ` [edge ${(bestEdge * 100).toFixed(0)}%≥${(T.highEdgeBypass * 100).toFixed(0)}%→relaxed]` : '';
      const lagTag = oracleLagBypass ? ' [oracle-lag→relaxed]' : '';
      reasons.push(`ML conf ${(mlConfidence * 100).toFixed(0)}% < ${(mlConfMin * 100).toFixed(0)}%${tiltTag}${edgeTag}${lagTag}`);
    }
  }

  // 1d. ML direction consensus gate — never enter in opposition to ML prediction
  if (mlAvailable && mlSide && signalSide && mlSide !== signalSide) {
    reasons.push(`ML direction conflict: signal ${signalSide} vs ML ${mlSide}`);
  }

  // 1e. Base-ML direction consensus & minimum conviction gate — hybrid residual must not flip
  // the base ML model's side (0W-2L, -$6.15) or carry an unsure near-50/50 base ML into entry
  // (86-trade audit: |2*baseMlProbUp - 1| < 0.16 was 5W-6L = 45.5% WR, -$9.62).
  if (mlAvailable && signalSide && baseMlProbUp != null && Number.isFinite(baseMlProbUp)) {
    const baseMlOpposes = (signalSide === 'UP' && baseMlProbUp < 0.5)
      || (signalSide === 'DOWN' && baseMlProbUp > 0.5);
    if (baseMlOpposes) {
      const baseSide = baseMlProbUp >= 0.5 ? 'UP' : 'DOWN';
      reasons.push(
        `Base-ML direction conflict: signal ${signalSide} vs base ML ${baseSide} (${(baseMlProbUp * 100).toFixed(1)}% UP, flipped by hybrid)`,
      );
    } else if (T.baseMlConfMin > 0) {
      const baseMlConf = Math.abs(baseMlProbUp - 0.5) * 2;
      if (baseMlConf < T.baseMlConfMin) {
        reasons.push(
          `Base-ML unsure: conf ${(baseMlConf * 100).toFixed(1)}% < ${(T.baseMlConfMin * 100).toFixed(0)}% min (${(baseMlProbUp * 100).toFixed(1)}% UP, hybrid-carried)`,
        );
      }
    }
  }
  // 1f. Hybrid over-boost guard — 103-trade audit showed entries pushed >= +5pp in signalSide's
  // direction by v4 hybrid residual lost heavily (8W-10L = 44.4% WR, -$16.63 vs 70.6% WR without).
  if (mlAvailable && signalSide && T.maxHybridBoost > 0 && hybridDeltaProb != null && Number.isFinite(hybridDeltaProb)) {
    const hybridBoostInDir = signalSide === 'UP' ? hybridDeltaProb : -hybridDeltaProb;
    if (hybridBoostInDir >= T.maxHybridBoost) {
      reasons.push(
        `Hybrid over-boost: +${(hybridBoostInDir * 100).toFixed(1)}pp ≥ ${(T.maxHybridBoost * 100).toFixed(1)}pp max in ${signalSide} direction`,
      );
    }
  }

  // 1a. Asia session ML minimum — Asia WR 77% vs US 85%. Low liquidity + manipulation risk.
  // Require ML ≥80% to trade during Asia hours (21:00-04:00 ET).
  const ASIA_ML_MIN = T.asiaMlMin;
  if (TIME_GATES_ENABLED && session === 'Asia' && mlAvailable && mlConfidence != null && mlConfidence < ASIA_ML_MIN) {
    if (!highEdgeBypass) {
      reasons.push(`Asia session: ML conf ${(mlConfidence * 100).toFixed(0)}% < ${(ASIA_ML_MIN * 100).toFixed(0)}% minimum`);
    }
  }

  // 1b. ML 75-80% dead zone — data (15 trades): 53.3% WR, -$4.54
  // This confidence band is unreliable; require strong edge to compensate.
  // 80%+ ML unaffected (90.9% WR, no extra gate needed).
  if (mlAvailable && mlConfidence != null && mlConfidence >= T.deadZoneLo && mlConfidence < T.deadZoneHi) {
    if (bestEdge == null || bestEdge < T.deadZoneEdgeMin) {
      reasons.push(`ML dead zone: conf ${(mlConfidence * 100).toFixed(0)}% in ${(T.deadZoneLo * 100).toFixed(0)}-${(T.deadZoneHi * 100).toFixed(0)}% band, edge ${bestEdge != null ? (bestEdge * 100).toFixed(1) + '%' : 'N/A'} < ${(T.deadZoneEdgeMin * 100).toFixed(0)}% required`);
    }
  }

  // 1c. PTB source quality gate (Lapis 0 safety — hardened 2026-05-16).
  //
  // ROOT CAUSE (proven): Polymarket removed eventMetadata.priceToBeat from the
  // Gamma API → polymarket_gamma / polymarket_page / polymarket_page_prev all
  // silently died → PTB collapsed to chainlink_round (on-chain Data Feeds,
  // ±8-15s from eventStartTime = $75-225 error at BTC ~$79k). The old gate only
  // *degraded* chainlink_round (require ML≥75%), so the bot kept trading on a
  // PTB that was $75-225 wrong → BTC-distance gate misfired, edge calc skewed,
  // wrong UP/DOWN side → systematic losses.
  //
  // Without an EXACT market-open PTB the bot cannot know which side wins —
  // that is gambling, not trading. Strict allowlist: trade ONLY on an exact
  // source. No ML/edge override (any override is how money leaked before).
  // Re-widening this list is a money-losing regression — see
  // tradeFilters.ptbSource.test.js.
  //
  // 2026-09-25: the list lives in engines/ptbSources.ts. Since 2026-08-07 the
  // markets settle on Chainlink's 60 s TWAP, so only TWAP-derived sources are
  // exact; the scheduled SPOT capture that used to be trusted here matched
  // Polymarket's price to beat in 0 of 130 markets.
  // Durable health record. This gate has no override, so a degrading PTB source
  // silently produces zero entries — see bot/src/monitoring/ptbHealth.ts.
  recordPtbSource(ptbSource);
  if (!isExactPtbSource(ptbSource)) {
    const label = ptbSource ? `'${ptbSource}' not exact` : 'unknown/missing';
    reasons.push(`PTB source ${label} — entry BLOCKED (need the 60s-TWAP price to beat: chainlink_twap / polymarket_twap_api)`);
  }

  // 2. Market near 50/50 (random walk — no edge)
  const [lo, hi] = TRADE_FILTERS.MARKET_5050_RANGE;
  if (marketPrice != null && marketPrice >= lo && marketPrice <= hi) {
    reasons.push(`Market ${(marketPrice * 100).toFixed(0)}c near 50/50 (${(lo*100).toFixed(0)}-${(hi*100).toFixed(0)}c)`);
  }

  // 2b. Extreme contrarian filter — reject entries where market price is very low/high
  // Buying at <15c or >85c means the market strongly disagrees with the model.
  // The model needs to be MUCH more accurate than the market to profit on these.
  // ML bypass: ≥85% confidence = high-conviction signal, allow extreme-price entries.
  // At 92c UP with ML 100%: EV = 0.96×$0.08 - 0.04×$0.92 = +$0.04/dollar (positive).
  const priceRange = TRADE_FILTERS.MARKET_PRICE_RANGE;
  if (priceRange && marketPrice != null && (marketPrice < priceRange[0] || marketPrice > priceRange[1])) {
    const mlBypass = mlConfidence != null && mlConfidence >= T.extremePriceMlBypass;
    if (!mlBypass) {
      reasons.push(`Extreme price ${(marketPrice * 100).toFixed(0)}c outside ${(priceRange[0]*100).toFixed(0)}-${(priceRange[1]*100).toFixed(0)}c range`);
    }
  }

  // 2c. Entry price floor — data shows entries below 55c are consistently unprofitable
  // H1: Allow low-price entries when edge >= 8% (strong model conviction overrides price filter)
  if (T.entryFloor && marketPrice != null && marketPrice < T.entryFloor) {
    const edgeBypass = bestEdge != null && bestEdge >= T.entryFloorEdgeBypass;
    if (!edgeBypass) {
      reasons.push(`Entry price ${(marketPrice * 100).toFixed(0)}c < ${(T.entryFloor * 100).toFixed(0)}c floor`);
    }
  }

  // 2d. Entry price ceiling — binary option math: at Xc entry, need X% WR to break even.
  // v4: Data shows >75c entries: 70% WR, -$3.48 PnL. Tightened caps.
  // BASE_HARD_CAP: 68c normal, TRENDING_HARD_CAP: 72c (was 75c) with ML ≥80%.
  // ULTRA ML bypass: ML ≥90% can go up to 75c (v16 ≥90% = near-certain).
  const BASE_HARD_CAP = DRY_RUN_HARD_ENTRY_CAP ?? T.baseHardCap;
  const TRENDING_HARD_CAP = Math.max(T.trendingHardCap, BASE_HARD_CAP);   // v4: 0.75→0.72 — >75c is negative EV bucket
  const ULTRA_ML_CAP = Math.max(T.ultraMlCap, BASE_HARD_CAP);             // v4: only ML ≥90% can reach 75c
  const trendingPremium = regime === 'trending' && mlConfidence != null && mlConfidence >= T.trendingPremiumMl;
  const ultraMl = mlConfidence != null && mlConfidence >= T.ultraMl;
  const HARD_ENTRY_CAP = ultraMl ? ULTRA_ML_CAP : (trendingPremium ? TRENDING_HARD_CAP : BASE_HARD_CAP);
  if (marketPrice != null && marketPrice > HARD_ENTRY_CAP) {
    const trendTag = trendingPremium ? ' [trending premium active]' : '';
    const mlTag = ultraMl ? ' [ultra ML active]' : '';
    const dryTag = DRY_RUN_HARD_ENTRY_CAP != null ? ' [dry-run cap]' : '';
    reasons.push(`Entry price ${(marketPrice * 100).toFixed(0)}c > ${(HARD_ENTRY_CAP * 100).toFixed(0)}c hard cap (need ${(marketPrice * 100).toFixed(0)}% WR)${trendTag}${mlTag}${dryTag}`);
  } else if (T.softEntryCap && marketPrice != null && marketPrice > T.softEntryCap) {
    // Soft cap bypass: ML ≥85% OR trending + ML ≥80%
    const mlBypass = mlConfidence != null && (mlConfidence >= T.softCapMlBypass || trendingPremium);
    if (!mlBypass) {
      reasons.push(`Entry price ${(marketPrice * 100).toFixed(0)}c > ${(T.softEntryCap * 100).toFixed(0)}c ceiling (ML ${mlConfidence != null ? (mlConfidence * 100).toFixed(0) + '%' : 'N/A'} < ${(T.softCapMlBypass * 100).toFixed(0)}%)`);
    }
  }

  // 3. Low volatility
  if (atrRatio != null && atrRatio < TRADE_FILTERS.MIN_ATR_RATIO) {
    reasons.push(`Low vol: ATR ratio ${atrRatio.toFixed(2)} < ${TRADE_FILTERS.MIN_ATR_RATIO}`);
  }

  // 4. Min time remaining (NaN timeLeftMin = unknown → block entry for safety)
  if (timeLeftMin != null && !Number.isFinite(timeLeftMin)) {
    reasons.push('timeLeftMin is NaN — cannot verify timing');
  } else if (timeLeftMin != null && timeLeftMin < TRADE_FILTERS.MIN_TIME_LEFT_MIN) {
    reasons.push(`Too close: ${timeLeftMin.toFixed(1)}min < ${TRADE_FILTERS.MIN_TIME_LEFT_MIN}min`);
  }

  // 4b. Max time remaining (early bird filter — indicators stale, BTC near PTB)
  // Live always uses the validated 12 min. DRY_RUN may use a slightly higher
  // ceiling (DRY_RUN_MAX_TIME_LEFT) to collect a volume probe without risking live.
  const maxTimeLeft = BOT_CONFIG.dryRun ? T.dryRunMaxTimeLeft : TRADE_FILTERS.MAX_TIME_LEFT_MIN;
  if (maxTimeLeft > 0 && Number.isFinite(timeLeftMin) && timeLeftMin > maxTimeLeft) {
    reasons.push(`Too early: ${timeLeftMin.toFixed(1)}min left > ${maxTimeLeft}min (wait for price discovery)`);
  }

  // 4c. LATE/VERY_LATE phase ML gate — data: LATE 50% WR, -$1.63
  // Late entries need high ML confidence to justify reduced time for resolution.
  // EARLY/MID unaffected (76%/74% WR, working well).
  // Edge bypass (Audit v5 A+B): edge ≥ 15% → relax from 80% to 55% (price advantage compensates time pressure)
  if (Number.isFinite(timeLeftMin) && timeLeftMin < T.lateTimeLeft) {
    const lateEdgeBypass = bestEdge != null && bestEdge >= T.lateEdgeBypass && mlEdgeOkForBypass;
    const LATE_ML_MIN = lateEdgeBypass ? T.lateMlRelaxed : T.lateMlMin;
    if (mlAvailable && mlConfidence != null && mlConfidence < LATE_ML_MIN) {
      const edgeTag = lateEdgeBypass ? ` [edge ${(bestEdge * 100).toFixed(0)}%≥${(T.lateEdgeBypass * 100).toFixed(0)}%→relaxed]` : '';
      reasons.push(`LATE phase ML gate: conf ${(mlConfidence * 100).toFixed(0)}% < ${LATE_ML_MIN * 100}% (${timeLeftMin.toFixed(1)}min left)${edgeTag}`);
    }
  }

  // 4d. Mid-phase decay protection (anti-late entry pump):
  // Historical proof (889 trades): MID phase entries (5m-11m) had -$20.91 loss due to entering at inflated prices.
  // If timeLeftMin < 11m, cap price at midPhaseMaxPrice (e.g. 58c) unless bestEdge >= midPhaseMinEdge (e.g. 8%).
  if (T.midPhaseMaxPrice > 0 && Number.isFinite(timeLeftMin) && timeLeftMin < 11.0 && timeLeftMin >= T.lateTimeLeft) {
    if (marketPrice != null && marketPrice > T.midPhaseMaxPrice) {
      const midHardCeil = Math.min(Math.max(0.62, T.midPhaseMaxPrice), T.baseHardCap);
      if (bestEdge == null || bestEdge < T.midPhaseMinEdge) {
        reasons.push(`MID phase price ${(marketPrice * 100).toFixed(0)}c > ${(T.midPhaseMaxPrice * 100).toFixed(0)}c without high edge (${bestEdge != null ? (bestEdge * 100).toFixed(1) + '%' : 'N/A'} < ${(T.midPhaseMinEdge * 100).toFixed(0)}%)`);
      } else if (marketPrice > midHardCeil) {
        reasons.push(`MID phase price ${(marketPrice * 100).toFixed(0)}c > ${(midHardCeil * 100).toFixed(0)}c ceiling`);
      }
    }
  }

  // 4e. EARLY phase anti-pucuk (timeLeftMin >= 11.0m):
  // Blocks expensive early entries (> earlyPhaseMaxPrice, e.g. 61c) when the ensemble edge is
  // inflated by a single-direction Rule Engine spike (ruleSideProb - mlSideProb >= earlyMaxRuleMlGap)
  // or when raw ML edge is thinner than bypassMinMlEdge while ML confidence is below 45%.
  if (T.earlyPhaseMaxPrice > 0 && Number.isFinite(timeLeftMin) && timeLeftMin >= 11.0) {
    if (marketPrice != null && marketPrice > T.earlyPhaseMaxPrice && (mlConfidence == null || mlConfidence < 0.45)) {
      const ruleMlGap = (ruleSideProb != null && Number.isFinite(ruleSideProb) && mlSideProb != null)
        ? (ruleSideProb - mlSideProb)
        : null;
      if (T.earlyMaxRuleMlGap > 0 && ruleMlGap != null && ruleMlGap >= T.earlyMaxRuleMlGap) {
        reasons.push(
          `EARLY phase anti-pucuk: price ${(marketPrice * 100).toFixed(0)}c > ${(T.earlyPhaseMaxPrice * 100).toFixed(0)}c with rule-ML divergence +${(ruleMlGap * 100).toFixed(0)}pp ≥ ${(T.earlyMaxRuleMlGap * 100).toFixed(0)}pp (ML conf ${mlConfidence != null ? (mlConfidence * 100).toFixed(0) + '%' : 'N/A'})`,
        );
      } else if (T.bypassMinMlEdge > 0 && rawMlEdge != null && rawMlEdge < T.bypassMinMlEdge) {
        reasons.push(
          `EARLY phase anti-pucuk: price ${(marketPrice * 100).toFixed(0)}c > ${(T.earlyPhaseMaxPrice * 100).toFixed(0)}c with thin ML edge ${(rawMlEdge * 100).toFixed(1)}% < ${(T.bypassMinMlEdge * 100).toFixed(1)}%`,
        );
      }
    }
  }

  // 4c. BTC distance from PTB minimum (below = coin flip, no directional edge)
  // Audit v2 H5: Time-adaptive — EARLY phase (>10min) uses 0.02% (more time for BTC to move),
  // LATE phase uses full 0.04%. Bypass when ML is very high confidence (>=80%).
  if (T.btcDistMinPct && btcPrice != null && priceToBeat != null && priceToBeat > 0) {
    const btcDistPct = Math.abs(btcPrice - priceToBeat) / priceToBeat * 100;
    const mlBypass = mlConfidence != null && mlConfidence >= T.btcDistMlBypass;
    const timeAdaptedDist = (timeLeftMin != null && timeLeftMin > T.btcDistEarlyTimeLeft)
      ? T.btcDistMinPct * T.btcDistEarlyFactor   // EARLY: halve threshold
      : (timeLeftMin != null && timeLeftMin > T.btcDistMidTimeLeft)
        ? T.btcDistMinPct * T.btcDistMidFactor   // MID: 75% threshold
        : T.btcDistMinPct;                        // LATE/VERY_LATE: full threshold
    if (!mlBypass && btcDistPct < timeAdaptedDist) {
      reasons.push(`BTC too close to PTB: ${btcDistPct.toFixed(3)}% < ${timeAdaptedDist.toFixed(3)}% (coin flip)`);
    }
  }

  // 5. Cooldown after loss
  if (lastLossTimestamp > 0) {
    const elapsed = Date.now() - lastLossTimestamp;
    if (elapsed < TRADE_FILTERS.LOSS_COOLDOWN_MS) {
      const remaining = ((TRADE_FILTERS.LOSS_COOLDOWN_MS - elapsed) / 1000).toFixed(0);
      reasons.push(`Loss cooldown: ${remaining}s remaining`);
    }
  }

  // 6. Max trades per market + re-entry edge gate (Audit v2 C1)
  // First entry: normal edge threshold. Re-entry: requires REENTRY_MIN_EDGE (12%) to avoid revenge trading.
  const marketCount = tradesThisMarket[marketSlug] ?? 0;
  if (marketCount >= TRADE_FILTERS.MAX_TRADES_PER_MARKET) {
    reasons.push(`Max ${TRADE_FILTERS.MAX_TRADES_PER_MARKET} trade(s) per market reached`);
  } else if (marketCount >= 1 && bestEdge != null) {
    const reentryMinEdge = TRADE_FILTERS.REENTRY_MIN_EDGE ?? 0.12;
    if (bestEdge < reentryMinEdge) {
      reasons.push(`Re-entry blocked: edge ${(bestEdge * 100).toFixed(1)}% < ${(reentryMinEdge * 100).toFixed(0)}% (anti-revenge gate)`);
    }
  }

  // 7. Weekend low-liquidity filter (Saturday/Sunday UTC)
  // Block when ML truly unavailable (can't assess confidence) or confidence too low.
  // Note: mlConfidence=null is intentionally passed for limit order calls (limitOrderManager
  // has its own 60% ML gate). Only block when mlAvailable=false (model not loaded).
  const dayOfWeek = new Date().getUTCDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  if (TIME_GATES_ENABLED && isWeekend) {
    if (!mlAvailable) {
      reasons.push('Weekend + ML unavailable — cannot assess confidence');
    } else if (mlConfidence != null && mlConfidence < T.weekendMlMin) {
      // v5: 0.35→0.65 — old threshold was below MIN_ML_CONFIDENCE (0.60), never triggered
      reasons.push(`Weekend + low ML conf ${(mlConfidence * 100).toFixed(0)}% < ${(T.weekendMlMin * 100).toFixed(0)}%`);
    }
  }

  // 8. Edge ceiling — configurable cap (default 15%) for ALL regimes.
  // Quant analysis (94 trades): edge 10-15% is sweet spot, edge 15-20% has poor WR.
  // CAVEAT: that journal data was collected when PTB was approximate (chainlink_round /
  // polymarket_page) — high edge then often = measurement error, not real divergence.
  // With EXACT PTB sources (polymarket_gamma) high edge = real model
  // divergence = legitimate sniper signal (per oracle-lag-sniper 60.7% OOS WR research).
  // ML ≥85% raises ceiling to 35% — v16 model trusted at high confidence.
  // NOTE: this list is INTENTIONALLY NARROWER than filter 1c's EXACT_PTB_TRUST.
  // 1c gates whether to trade AT ALL (any exact source is safe). This gates only
  // the edge-ceiling relaxation, which is research-backed (oracle-lag-sniper)
  // ONLY for data_streams/polymarket_gamma. Do NOT sync the two lists.
  // 2026-09-25: data_streams removed — the adapter's default feed is the SPOT
  // stream, which is not what settles. The TWAP sources are not added: this
  // relaxation was researched on a different PTB and stays off until re-studied.
  const EXACT_PTB_SOURCES = ['polymarket_gamma'];
  const isExactPtb = EXACT_PTB_SOURCES.includes(ptbSource);
  const baseMaxEdge = T.edgeCeiling;
  let maxEdge;
  if (isExactPtb) {
    maxEdge = T.edgeCeilingExactPtb;  // exact oracle PTB — trust real divergence up to 50%
  } else if (mlConfidence != null && mlConfidence >= T.edgeCeilingHighMlConf) {
    maxEdge = T.edgeCeilingHighMl;    // approximate PTB but ML very confident
  } else {
    maxEdge = baseMaxEdge;  // approximate PTB + low ML — keep tight cap
  }
  if (bestEdge != null && bestEdge > maxEdge) {
    const note = isExactPtb ? 'extreme divergence' : 'high edge = poor WR in journal';
    reasons.push(`Edge ceiling: ${(bestEdge * 100).toFixed(0)}% > ${(maxEdge * 100).toFixed(0)}% (${note})`);
  }

  // 8b. Minimum entry edge floor — 103-trade audit showed bestEdge < 8% was 5W-9L (35.7% WR, -$19.58)
  // vs >= 8% at 63W-26L (70.8% WR, +$32.86). Skipped when bestEdge is null (standalone limit pre-filter).
  if (T.minEntryEdge > 0 && bestEdge != null && Number.isFinite(bestEdge) && bestEdge < T.minEntryEdge) {
    reasons.push(`Thin edge: ${(bestEdge * 100).toFixed(1)}% < ${(T.minEntryEdge * 100).toFixed(1)}% min`);
  }

  // 9. Counter-trend momentum guard — don't fight strong BTC moves.
  // Audit v2 H1: 0.10%→0.20% — old threshold ($63 at $63k) blocked valid entries; BTC 1min vol ≈ 0.05-0.15%
  const COUNTER_TREND_THRESHOLD = btcPrice != null && Number.isFinite(btcPrice) ? btcPrice * T.counterTrendPct : 100;
  if (delta1m != null && signalSide != null) {
    if (signalSide === 'UP' && delta1m < -COUNTER_TREND_THRESHOLD) {
      reasons.push(`Counter-trend: BTC dropped $${Math.abs(delta1m).toFixed(0)} in 1m vs UP signal`);
    }
    if (signalSide === 'DOWN' && delta1m > COUNTER_TREND_THRESHOLD) {
      reasons.push(`Counter-trend: BTC rose $${delta1m.toFixed(0)} in 1m vs DOWN signal`);
    }
  }

  // 10. Hour-of-day blackout — data shows certain ET hours are consistently unprofitable
  const blackout = TRADE_FILTERS.BLACKOUT_HOURS_ET;
  if (TIME_GATES_ENABLED && blackout && etHour != null && blackout.includes(etHour)) {
    reasons.push(`Blackout hour: ${etHour}:00 ET (historically unprofitable)`);
  }

  // 11. Trending regime protection — data (10 trades): 10% WR, -$0.79 avg P&L
  // Three gates that ALL must pass when regime = 'trending':
  //   a) Require MID/LATE phase only — EARLY entries (>10m) had 7/9 losses
  //   b) Token price ≥ 0.60 — losses avg 0.509 (market says 50/50, not trending)
  //   c) ML confidence — direction-aware + edge bypass (Audit v5 A+B):
  //      Signal aligned with BTC direction → 55% (relaxed, trend supports us)
  //      Signal against BTC direction → 65% (strict, fighting trend)
  //      Edge ≥ 15% → bypass ML gate entirely (strong price signal)
  if (regime === 'trending') {
    // Gate a: Block EARLY phase — losses entered avg 11.87 min left, win at 4.47 min
    const TRENDING_MAX_TIME_LEFT = T.trendingMaxTimeLeft; // min — require MID or LATE phase
    if (Number.isFinite(timeLeftMin) && timeLeftMin > TRENDING_MAX_TIME_LEFT) {
      reasons.push(`Trending+EARLY blocked: ${timeLeftMin.toFixed(1)}m left > ${TRENDING_MAX_TIME_LEFT}m (data: 7/9 EARLY losses)`);
    }
    // Gate b: Token price consensus — trending losses avg 0.509 (market disagrees)
    const TRENDING_MIN_TOKEN = T.trendingMinToken;
    if (marketPrice != null && marketPrice < TRENDING_MIN_TOKEN) {
      reasons.push(`Trending+low price blocked: ${(marketPrice * 100).toFixed(0)}c < ${TRENDING_MIN_TOKEN * 100}c (market says 50/50, not trending)`);
    }
    // Gate d: Anti-pucuk protection (chasing trending tokens >60c had negative EV in historical audit)
    if (T.trendingMaxPrice > 0 && marketPrice != null && marketPrice > T.trendingMaxPrice) {
      reasons.push(`Trending+high price blocked: ${(marketPrice * 100).toFixed(0)}c > ${(T.trendingMaxPrice * 100).toFixed(0)}c (anti-chasing top)`);
    }
    // Gate c: ML confidence in trending — direction-aware with edge bypass
    const TRENDING_ML_WITH = T.trendingMlWith;         // signal aligns with BTC direction (trend supports us)
    const TRENDING_ML_AGAINST = T.trendingMlAgainst;   // signal fights BTC direction (riskier)
    const TRENDING_EDGE_BYPASS = T.trendingEdgeBypass; // edge ≥ 15% → price signal strong enough, bypass ML gate
    const trendEdgeBypass = bestEdge != null && bestEdge >= TRENDING_EDGE_BYPASS && mlEdgeOkForBypass;
    if (!trendEdgeBypass && mlAvailable && mlConfidence != null) {
      // Direction alignment: does our signal match where BTC sits relative to PTB?
      const btcFavorsUp = btcPrice != null && priceToBeat != null && btcPrice > priceToBeat;
      const btcFavorsDown = btcPrice != null && priceToBeat != null && btcPrice < priceToBeat;
      const signalAligned = (signalSide === 'UP' && btcFavorsUp) || (signalSide === 'DOWN' && btcFavorsDown);
      const trendMlMin = signalAligned ? TRENDING_ML_WITH : TRENDING_ML_AGAINST;
      if (mlConfidence < trendMlMin) {
        const alignTag = signalAligned ? 'aligned' : 'against';
        reasons.push(`Trending+low ML blocked: ${(mlConfidence * 100).toFixed(0)}% < ${(trendMlMin * 100).toFixed(0)}% (${alignTag} trend, ML unsure)`);
      }
    } else if (trendEdgeBypass) {
      // Log bypass for transparency (not a blocking reason)
      // Logged at info level in the filter summary, not added to reasons[]
    }
  }

  // 11b. Choppy regime ML floor — two-sided whipsaw noise needs higher ML conviction
  if (T.choppyMlMin > 0 && regime === 'choppy' && mlAvailable && mlConfidence != null && mlConfidence < T.choppyMlMin) {
    reasons.push(`Choppy regime: ML conf ${(mlConfidence * 100).toFixed(0)}% < ${(T.choppyMlMin * 100).toFixed(0)}% min`);
  }

  // 11c. Directionless regime (moderate / choppy) raw ML edge floor
  // Trending (+$13.37) and mean_reverting (+$6.39) carry structural edge; moderate (-$6.26)
  // and choppy (-$1.40) do not, so require genuine raw ML edge (mlSideProb - marketPrice).
  if (
    T.moderateMinMlEdge > 0
    && (regime === 'moderate' || regime === 'choppy')
    && rawMlEdge != null
    && rawMlEdge < T.moderateMinMlEdge
  ) {
    reasons.push(
      `${regime === 'choppy' ? 'Choppy' : 'Moderate'} regime thin ML edge: ${(rawMlEdge * 100).toFixed(1)}% < ${(T.moderateMinMlEdge * 100).toFixed(1)}% min`,
    );
  }

  // 12. Wide spread gate — illiquid market = slippage eats edge
  if (spread != null && Number.isFinite(spread)) {
    const maxSpread = TRADE_FILTERS.MAX_ENTRY_SPREAD_PCT != null
      ? TRADE_FILTERS.MAX_ENTRY_SPREAD_PCT / 100 : 0.08;
    if (spread > maxSpread) {
      reasons.push(`Wide spread: ${(spread*100).toFixed(1)}% > ${(maxSpread*100).toFixed(0)}% max`);
    } else if (spread > T.spreadThinEdgeAbove && bestEdge != null) {
      const spreadEdgeMin = TRADE_FILTERS.SPREAD_EDGE_MIN != null
        ? TRADE_FILTERS.SPREAD_EDGE_MIN / 100 : 0.08;
      if (bestEdge < spreadEdgeMin) {
        reasons.push(`Spread ${(spread*100).toFixed(1)}% w/ thin edge ${(bestEdge*100).toFixed(1)}% < ${(spreadEdgeMin*100).toFixed(0)}%`);
      }
    }
  }

  // 13. ML accuracy degradation gate
  // If ML has been wrong > 55% of last 20 predictions, stop trusting it for entry
  if (mlAccuracy != null && mlAccuracy < T.mlAccuracyMin) {
    reasons.push(`ML degraded: ${(mlAccuracy*100).toFixed(0)}% acc (last 20) < ${(T.mlAccuracyMin * 100).toFixed(0)}%`);
  }

  // 14. VPIN — Volume-synchronized Probability of Informed Trading
  // VPIN = |buyRatio×2 - 1| (0=balanced, 1=fully one-sided).
  // High VPIN opposing our signal = informed trader pushing against us → block entry.
  // High VPIN agreeing = confirmation → no block.
  if (buyRatio != null && Number.isFinite(buyRatio) && signalSide != null) {
    const vpin = Math.abs(buyRatio * 2 - 1);
    const vpinThreshold = TRADE_FILTERS.VPIN_BLOCK_THRESHOLD != null
      ? TRADE_FILTERS.VPIN_BLOCK_THRESHOLD : 0.70;
    if (vpin >= vpinThreshold) {
      // Determine if volume flow opposes our signal
      const flowBullish = buyRatio > 0.5;
      const signalBullish = signalSide === 'UP';
      if (flowBullish !== signalBullish) {
        reasons.push(`VPIN ${(vpin*100).toFixed(0)}% opposing: flow=${flowBullish ? 'BUY' : 'SELL'} vs signal=${signalSide} (informed flow)`);
      }
    }
  }

  // 15. Spread widening detection — sudden spread increase = informed trader arrival
  // Compare current spread to rolling baseline. If spread > 2× baseline, block.
  if (spread != null && Number.isFinite(spread)) {
    const baseline = getSpreadBaseline();
    const widenRatio = TRADE_FILTERS.SPREAD_WIDEN_RATIO != null
      ? TRADE_FILTERS.SPREAD_WIDEN_RATIO : 2.0;
    if (baseline != null && baseline > 0 && spread > baseline * widenRatio) {
      reasons.push(`Spread widening: ${(spread*100).toFixed(1)}% > ${widenRatio}× baseline ${(baseline*100).toFixed(1)}% (informed flow)`);
    }
    // Always record spread for baseline tracking (after check to avoid self-reference)
    recordSpread(spread);
  }

  // 16. Asia session hard gate — require higher ML confidence (data: 69% WR vs 92% Europe)
  if (TIME_GATES_ENABLED && session === 'Asia' && mlAvailable && mlConfidence != null && mlConfidence < T.asiaHardMlMin) {
    reasons.push(`Asia session: ML ${(mlConfidence * 100).toFixed(0)}% < ${(T.asiaHardMlMin * 100).toFixed(0)}% required`);
  }

  // 17. Extreme sentiment gate — block during market panic/euphoria
  const extremeSentiment = checkExtremeSentiment();
  if (extremeSentiment && extremeSentiment.block) {
    // ML ≥90% bypass: very high ML confidence can override sentiment
    const mlSentimentBypass = mlConfidence != null && mlConfidence >= T.sentimentMlBypass;
    if (!mlSentimentBypass) {
      reasons.push(`Sentiment: ${extremeSentiment.reason}`);
    }
  }

  // 18. Macro Event Guard — block around high-impact CPI/FOMC/NFP events.
  // Binary 15-min markets become coin flips during macro releases.
  // Ultra-ML (≥95%) bypass only — truly exceptional signal required to trade through the event.
  const macroEvent = checkMacroEvent();
  if (macroEvent && macroEvent.block) {
    const mlMacroBypass = mlConfidence != null && mlConfidence >= T.macroMlBypass;
    if (!mlMacroBypass) {
      reasons.push(`Macro: ${macroEvent.reason}`);
    }
  }

  // 19. LLM regime advisory — slow-loop regime classification (5-min cadence).
  // Shadow mode returns null from checkLLMRegimeAdvisory(), so this is a no-op
  // until LLM_REGIME_SHADOW=false. ML bypass threshold configurable (default 0.90).
  if (signalSide) {
    const llmAdvisory = checkLLMRegimeAdvisory(signalSide);
    if (llmAdvisory && llmAdvisory.block) {
      const bypass = llmAdvisory.mlBypassAbove ?? T.llmMlBypassDefault;
      const mlLlmBypass = mlConfidence != null && mlConfidence >= bypass;
      if (!mlLlmBypass) {
        reasons.push(`LLM regime: ${llmAdvisory.reason}`);
      }
    }
  }

  // Session quality score (used as multiplier downstream, not a hard filter)
  // 19b. JEV (TypeSafe System One) advisory - shadow by default.
  // checkJevAdvisory() returns null while JEV_SHADOW=true, so this is a no-op
  // until the shadow log is scored (bot/scripts/jevEvaluate.mts) and the operator
  // deliberately flips JEV_SHADOW=false. JEV never triggers entries.
  if (signalSide) {
    const jevAdvisory = checkJevAdvisory(signalSide, marketSlug);
    if (jevAdvisory && jevAdvisory.action === 'block') {
      reasons.push('JEV: ' + jevAdvisory.reason);
    }
  }

  // 20a. Path efficiency anti-chop gate (gregyoung14/openmarket v14 drift.rs)
  // Path efficiency = |net 60s displacement| / sum(|1s steps|).
  // Below threshold (e.g. 0.08), BTC is sawing back and forth in place (chop regime).
  if (T.minPathEfficiency > 0 && pathEfficiency != null && Number.isFinite(pathEfficiency)) {
    if (pathEfficiency < T.minPathEfficiency) {
      reasons.push(`Chop regime: path efficiency ${(pathEfficiency * 100).toFixed(1)}% < ${(T.minPathEfficiency * 100).toFixed(0)}% min`);
    }
  }

  // 20b. Peak gap ratio anti-retrace gate (KaustubhPatange/polymarket-trade-engine)
  // Compares current |BTC - PTB| in the signal direction to the window's peak gap.
  // If ratio < threshold (e.g. 0.75), momentum has already faded >25% from its peak.
  if (T.minPeakGapRatio > 0 && peakGapRatio != null && Number.isFinite(peakGapRatio)) {
    if (peakGapRatio < T.minPeakGapRatio) {
      reasons.push(`Momentum fading: peak gap ratio ${(peakGapRatio * 100).toFixed(0)}% < ${(T.minPeakGapRatio * 100).toFixed(0)}% min`);
    }
  }

  // 20c. Opposing L2 orderbook imbalance gate
  // imbalance = (UP bid pressure) - (DOWN bid pressure) in [-1, +1] (src/engines/orderbook.ts).
  // Negative opposes UP, positive opposes DOWN. Block when opposing flow exceeds threshold.
  if (T.maxOpposingObImbalance > 0 && orderbookImbalance != null && Number.isFinite(orderbookImbalance)) {
    const opposingMag = signalSide === 'UP'
      ? -orderbookImbalance
      : signalSide === 'DOWN'
        ? orderbookImbalance
        : 0;
    if (opposingMag > T.maxOpposingObImbalance) {
      reasons.push(`Opposing L2 orderbook imbalance ${(orderbookImbalance * 100).toFixed(0)}% against ${signalSide} (> ${(T.maxOpposingObImbalance * 100).toFixed(0)}% limit)`);
    }
  }

  // 20d. 300s (5-minute) Binance Taker Buy Ratio gate (Bwijn R4 microstructure filter)
  // Blocks UP when 5m taker buy ratio is heavily seller-dominated (< 0.5 - T)
  // and DOWN when 5m taker buy ratio is heavily buyer-dominated (> 0.5 + T).
  if (T.maxOpposingTaker300s > 0 && buyRatio300s != null && Number.isFinite(buyRatio300s) && signalSide) {
    const opposingTaker = signalSide === 'UP' ? (0.5 - buyRatio300s) : (buyRatio300s - 0.5);
    if (opposingTaker > T.maxOpposingTaker300s) {
      reasons.push(`Opposing 300s taker flow: buyRatio300s ${(buyRatio300s * 100).toFixed(0)}% vs ${signalSide} (opposing ${(opposingTaker * 100).toFixed(0)}% > max ${(T.maxOpposingTaker300s * 100).toFixed(0)}%)`);
    }
  }

  // 20e. 3s Binance Lead-Lag Impulse opposition gate (openmarket microstructure guard)
  // Never buy into a fresh 3-second BTC impulse moving against our signal side.
  if (T.blockOpposingLeadLag >= 0.5 && leadLagDirection && signalSide && leadLagDirection !== signalSide) {
    reasons.push(`Opposing 3s BTC lead-lag impulse: Binance spiking ${leadLagDirection} vs signal ${signalSide}`);
  }

  // 20f. Cross-feed Binance vs Chainlink alignment guard (basis drift / TWAP open skew)
  // ML features measure Binance vs Binance open while Polymarket settles on Chainlink TWAP vs exact PTB.
  // Steady basis cancels across Binance open/now; block only when cross-feed skew inflates a near-PTB lead
  // or puts Binance and Chainlink on opposite sides of PTB for the entry direction.
  if (
    T.crossFeedSkewPct > 0
    && signalSide != null
    && binanceDistPct != null && Number.isFinite(binanceDistPct)
    && oracleDistPct != null && Number.isFinite(oracleDistPct)
  ) {
    const signedBinance = signalSide === 'UP' ? binanceDistPct : -binanceDistPct;
    const signedOracle = signalSide === 'UP' ? oracleDistPct : -oracleDistPct;
    const inflationPct = signedBinance - signedOracle;
    if (signedBinance > 0 && inflationPct >= T.crossFeedSkewPct) {
      if (signedOracle <= 0) {
        reasons.push(
          `Cross-feed flip: Binance ${signedBinance >= 0 ? '+' : ''}${signedBinance.toFixed(3)}% vs Oracle ${signedOracle >= 0 ? '+' : ''}${signedOracle.toFixed(3)}% for ${signalSide} (skew ${inflationPct.toFixed(3)}% ≥ ${T.crossFeedSkewPct.toFixed(3)}%)`,
        );
      } else if (signedOracle < T.crossFeedSkewPct) {
        reasons.push(
          `Cross-feed skew: Oracle only +${signedOracle.toFixed(3)}% while Binance +${signedBinance.toFixed(3)}% for ${signalSide} (skew ${inflationPct.toFixed(3)}% ≥ ${T.crossFeedSkewPct.toFixed(3)}%)`,
        );
      } else if (
        inflationPct >= T.crossFeedSkewPct * 4
        && signedOracle < 0.10
        && signedBinance >= signedOracle * 2.5
        && (twapPhysicsZ == null || !Number.isFinite(twapPhysicsZ) || Math.abs(twapPhysicsZ) < 0.50)
      ) {
        reasons.push(
          `Cross-feed phantom lead: Oracle +${signedOracle.toFixed(3)}% vs Binance +${signedBinance.toFixed(3)}% for ${signalSide} (skew ${inflationPct.toFixed(3)}% ≥ ${(T.crossFeedSkewPct * 4).toFixed(3)}%, ${(signedBinance / signedOracle).toFixed(1)}× inflated)`,
        );
      }
    }
  }

  // 20g. Anti-chase oversold/overbought (RSI + StochRSI extreme guard)
  // Prevents buying expensive DOWN tokens (>= rsiExtremeMaxPrice, e.g. 59c) at local V-bottoms
  // (RSI < rsiOversold & StochK < 25) or expensive UP tokens at local blow-off tops
  // (RSI > rsiOverbought & StochK > 75) unless ML confidence is high (>= 45%).
  if (
    T.rsiExtremeMaxPrice > 0
    && marketPrice != null && Number.isFinite(marketPrice) && marketPrice >= T.rsiExtremeMaxPrice
    && rsiNow != null && Number.isFinite(rsiNow)
    && (mlConfidence == null || mlConfidence < 0.45)
  ) {
    const stochKnown = stochK != null && Number.isFinite(stochK);
    if (signalSide === 'DOWN' && rsiNow < T.rsiOversold && (!stochKnown || stochK < 25)) {
      reasons.push(
        `Anti-chase oversold: DOWN @ ${(marketPrice * 100).toFixed(0)}c ≥ ${(T.rsiExtremeMaxPrice * 100).toFixed(0)}c while RSI ${rsiNow.toFixed(1)} < ${T.rsiOversold}${stochKnown ? ` & StochK ${stochK.toFixed(0)}` : ''} (bounce risk)`,
      );
    } else if (signalSide === 'UP' && rsiNow > T.rsiOverbought && (!stochKnown || stochK > 75)) {
      reasons.push(
        `Anti-chase overbought: UP @ ${(marketPrice * 100).toFixed(0)}c ≥ ${(T.rsiExtremeMaxPrice * 100).toFixed(0)}c while RSI ${rsiNow.toFixed(1)} > ${T.rsiOverbought}${stochKnown ? ` & StochK ${stochK.toFixed(0)}` : ''} (pullback risk)`,
      );
    }
  }

  // 20h. Squeeze + Signal Flip Whipsaw guard (blocks post-early direction flips inside a Bollinger squeeze)
  // Replay across 67 live trades: blocks #19L, #45L, #67L (3L/0W, +$9.63 saved, 0 false positives).
  if (
    bbSqueeze === true
    && recentFlips != null && Number.isFinite(recentFlips) && recentFlips >= 1
    && timeLeftMin != null && Number.isFinite(timeLeftMin) && timeLeftMin < 13.0
  ) {
    reasons.push(
      `Squeeze flip whipsaw: ${recentFlips} flip(s) inside BB squeeze at ${timeLeftMin.toFixed(1)}m left`,
    );
  }

  // 20i & 20j. Compound Cross-Feed Skew + Squeeze/Flip or JEV/Hybrid Opposition guard
  // Note: binanceDistPct and oracleDistPct are passed in PERCENT units (e.g. 0.084 = 0.084%).
  if (
    T.crossFeedSkewPct > 0
    && signalSide != null
    && binanceDistPct != null && Number.isFinite(binanceDistPct)
    && oracleDistPct != null && Number.isFinite(oracleDistPct)
    && (mlConfidence == null || mlConfidence < 0.42)
  ) {
    const signedBinance = signalSide === 'UP' ? binanceDistPct : -binanceDistPct;
    const signedOracle = signalSide === 'UP' ? oracleDistPct : -oracleDistPct;
    const inflationPct = signedBinance - signedOracle;
    const flipsCount = (recentFlips != null && Number.isFinite(recentFlips)) ? recentFlips : 0;

    // 20i: Moderate cross-feed inflation (>= 0.050%) combined with BB squeeze or signal flip (#45L, #50L, #67L)
    if (
      signedBinance > 0
      && inflationPct >= Math.max(0.050, T.crossFeedSkewPct * 1.4)
      && (bbSqueeze === true || flipsCount >= 1)
    ) {
      reasons.push(
        `Cross-feed skew + squeeze/flip: skew +${inflationPct.toFixed(3)}% with ${bbSqueeze ? 'BB squeeze' : ''}${bbSqueeze && flipsCount >= 1 ? ' & ' : ''}${flipsCount >= 1 ? `${flipsCount} flip(s)` : ''} (ML conf ${((mlConfidence ?? 0) * 100).toFixed(1)}% < 42%)`,
      );
    }

    // 20j: Cross-feed inflation (>= 0.070%) combined with JEV directional conflict and opposing hybrid residual (#50L, #66L, #67L)
    const hybridOpposes = (hybridDeltaProb != null && Number.isFinite(hybridDeltaProb))
      ? ((signalSide === 'UP' && hybridDeltaProb < 0) || (signalSide === 'DOWN' && hybridDeltaProb > 0))
      : false;
    const hybridOppMag = hybridOpposes ? Math.abs(hybridDeltaProb) : 0;
    if (
      signedBinance > 0
      && inflationPct >= T.crossFeedSkewPct * 2
      && jevConflict === true
      && hybridOppMag >= 0.08
    ) {
      reasons.push(
        `Compound JEV + hybrid + skew conflict: JEV opposes ${signalSide}, hybrid opposes by ${(hybridOppMag * 100).toFixed(1)}pp, skew +${inflationPct.toFixed(3)}% (ML conf ${((mlConfidence ?? 0) * 100).toFixed(1)}% < 42%)`,
      );
    }
  }

  // 21. Volatility-normalized TWAP lead floor (emoubarak zlead)
  if (T.minTwapZ > 0 && twapPhysicsZ != null && Number.isFinite(twapPhysicsZ)) {
    const mlBypass = mlConfidence != null && mlConfidence >= T.btcDistMlBypass;
    if (!mlBypass && Math.abs(twapPhysicsZ) < T.minTwapZ) {
      reasons.push(`TWAP lead too weak: |z|=${Math.abs(twapPhysicsZ).toFixed(2)} < ${T.minTwapZ.toFixed(2)}`);
    }
  }

  // 22. Intraday periodicity, funding blackout & mid-volatility regime gate (opt-in via env)
  const timingReasons = evaluateIntradayTimingGate({ marketSlug, realizedVolPct });
  if (timingReasons.length > 0) {
    reasons.push(...timingReasons);
  }

  // 23. Stoikov (2018) Micro-Price & Moallemi-Yuan (2017) L1 Queue-Position Guard (opt-in via env)
  if ((process.env.STOIKOV_QUEUE_GATE ?? '').trim().toLowerCase() === 'true' && sideBook) {
    const rawImb = Number(process.env.STOIKOV_MAX_ABS_IMB1);
    const rawSkew = Number(process.env.STOIKOV_MIN_MICRO_SKEW);
    const sq = evaluateStoikovQueueGate({
      bestBid: sideBook.bestBid,
      bestAsk: sideBook.bestAsk,
      bidSize: sideBook.bidSize,
      askSize: sideBook.askSize,
      isTaker: process.env.DISABLE_DIRECTIONAL_MAKER === 'true',
      ...(Number.isFinite(rawImb) && rawImb > 0 ? { maxAbsImb1: rawImb } : {}),
      ...(Number.isFinite(rawSkew) && rawSkew <= 0 ? { minMicroSkew: rawSkew } : {}),
    });
    if (!sq.ok && sq.reason) {
      reasons.push(sq.reason);
    }
  }

  const sessionQuality = SESSION_QUALITY[session] ?? 0.70;

  const pass = reasons.length === 0;
  if (!pass) {
    const throttleKey = normalizeFilterLogKey(reasons);
    const nowMs = Date.now();
    const prevMs = recentFilteredLogs.get(throttleKey);
    if (prevMs == null || nowMs - prevMs >= FILTER_LOG_THROTTLE_MS) {
      recentFilteredLogs.delete(throttleKey);
      recentFilteredLogs.set(throttleKey, nowMs);
      if (recentFilteredLogs.size > MAX_RECENT_FILTER_KEYS) {
        for (const [k, ts] of recentFilteredLogs) {
          if (nowMs - ts >= FILTER_LOG_THROTTLE_MS) recentFilteredLogs.delete(k);
        }
        if (recentFilteredLogs.size > MAX_RECENT_FILTER_KEYS) {
          const oldestKey = recentFilteredLogs.keys().next().value;
          if (oldestKey !== undefined) recentFilteredLogs.delete(oldestKey);
        }
      }
      log.info(`Filtered: ${reasons.join(' | ')}`);
    }
  }

  return { pass, reasons, sessionQuality };
}

/**
 * Record a loss event (triggers cooldown).
 */
export function recordLoss() {
  lastLossTimestamp = Date.now();
}

/**
 * FINTECH: Get loss timestamp for persistence.
 */
export function getLastLossTimestamp() {
  return lastLossTimestamp;
}

/**
 * FINTECH: Import loss timestamp from persisted state (survives restart).
 */
export function importLastLossTimestamp(ts) {
  if (Number.isFinite(ts) && ts > 0) lastLossTimestamp = ts;
}

/**
 * Record a trade for per-market limit tracking.
 */
export function recordTradeForMarket(slug) {
  tradesThisMarket[slug] = (tradesThisMarket[slug] ?? 0) + 1;
}

/**
 * Reset per-market trade count (on market switch).
 */
export function resetMarketTradeCount(slug) {
  if (slug) {
    delete tradesThisMarket[slug];
  } else {
    tradesThisMarket = {};
  }
  // Prevent unbounded growth — keep only the 20 most recent slugs
  const keys = Object.keys(tradesThisMarket);
  if (keys.length > 20) {
    for (const k of keys.slice(0, keys.length - 20)) {
      delete tradesThisMarket[k];
    }
  }
}

/**
 * Export per-market trade counts for persistence.
 * Called by loop.js periodic save to include in state.json.
 */
export function exportMarketTradeCounts() {
  return { ...tradesThisMarket };
}

/**
 * Import per-market trade counts from persisted state.
 * Called by loop.js on startup to restore counts across restarts.
 */
export function importMarketTradeCounts(data) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    tradesThisMarket = { ...data };
  }
}

/**
 * Get filter status for dashboard broadcast.
 */
export function getFilterStatus() {
  const cooldownActive = lastLossTimestamp > 0 &&
    (Date.now() - lastLossTimestamp) < TRADE_FILTERS.LOSS_COOLDOWN_MS;
  return {
    cooldownActive,
    cooldownRemainingMs: cooldownActive
      ? TRADE_FILTERS.LOSS_COOLDOWN_MS - (Date.now() - lastLossTimestamp)
      : 0,
    marketTradeCounts: { ...tradesThisMarket },
  };
}
