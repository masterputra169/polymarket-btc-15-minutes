/**
 * Online Recency ML Calibration with Rolling Brier Self-Guard.
 *
 * Reuses `fitOnlinePlatt()` / `calibrateWithPlatt()` from `jevSettleCalibration.ts`
 * to track recent resolved 15m windows (warm-loaded from `jev_log.jsonl` +
 * `jev_outcomes.json`) and fit a recency-weighted Platt calibrator on live ML
 * `probUp` outputs.
 *
 * Default mode is SHADOW: logs `rawMlBrier` vs `calMlBrier` vs `marketBrier`
 * without altering live ML predictions. In ACTIVE mode, applies calibration
 * ONLY when rolling calibrated Brier strictly beats raw ML Brier.
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { BOT_CONFIG } from '../config.ts';
import { createLogger } from '../logger.ts';
import { calibrateWithPlatt, fitOnlinePlatt, type PlattParams } from '../ai/jevSettleCalibration.ts';

const log = createLogger('MlCalib');

const MAX_HISTORY = 300;
const BRIER_WINDOW = 100;
const REFIT_INTERVAL = 15;

export interface MlCalibrationObs {
  slug: string;
  ts: number;
  rawMlProbUp: number;
  marketProbUp: number;
  outcomeUp: 0 | 1;
}

export interface MlCalibrationEvaluation {
  samples: number;
  rawMlBrier: number | null;
  calMlBrier: number | null;
  marketBrier: number | null;
  improvementBrier: number | null;
  allowActive: boolean;
  /** Split-conformal quantile qHat at alpha=0.15 over nonconformity scores (1 - p_true). */
  conformalQHat: number | null;
  /** Marginal miscoverage target (0.15 = 85% coverage guarantee). */
  conformalAlpha: number;
}

export interface ConformalPredictionSet {
  set: ('UP' | 'DOWN')[];
  singleton: boolean;
  ambiguous: boolean;
  qHat: number;
}

const CONFORMAL_ALPHA = 0.15;

/** Finite-sample split-conformal quantile ceil((n + 1)(1 - alpha)) / n. */
export function computeConformalQHat(scores: readonly number[], alpha = CONFORMAL_ALPHA): number | null {
  const clean = scores.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = clean.length;
  if (n < 10) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((n + 1) * (1 - alpha)) - 1));
  return +clean[idx].toFixed(4);
}

/** Build binary conformal prediction set for P(UP) given calibrated threshold qHat. */
export function evaluateConformalSet(probUp: number, qHat: number): ConformalPredictionSet {
  const set: ('UP' | 'DOWN')[] = [];
  if (1 - probUp <= qHat) set.push('UP');
  if (probUp <= qHat) set.push('DOWN');
  return { set, singleton: set.length === 1, ambiguous: set.length === 2, qHat };
}

export interface MlCalibrationStatus extends MlCalibrationEvaluation {
  mode: 'shadow' | 'active' | 'auto';
  effectiveMode: 'shadow' | 'active';
  historySize: number;
  platt: PlattParams | null;
}

const _pendingBySlug = new Map<string, { rawMlProbUp: number; marketProbUp: number; ts: number }>();
const _seenSlugs = new Set<string>();
const _history: MlCalibrationObs[] = [];
let _platt: PlattParams | null = null;
let _outcomesSinceFit = 0;

function pushObs(obs: MlCalibrationObs): void {
  if (_seenSlugs.has(obs.slug)) return;
  if (!(obs.rawMlProbUp > 0.005 && obs.rawMlProbUp < 0.995)) return;
  if (!(obs.marketProbUp > 0.01 && obs.marketProbUp < 0.99)) return;
  _seenSlugs.add(obs.slug);
  _history.push(obs);
  while (_history.length > MAX_HISTORY) {
    const dropped = _history.shift();
    if (dropped) _seenSlugs.delete(dropped.slug);
  }
}

export function evaluateMlCalibration(
  history: readonly MlCalibrationObs[],
  platt: PlattParams | null,
  windowSize = BRIER_WINDOW,
): MlCalibrationEvaluation {
  const recent = history.slice(-Math.max(10, windowSize));
  const n = recent.length;
  if (n === 0) {
    return {
      samples: 0, rawMlBrier: null, calMlBrier: null, marketBrier: null, improvementBrier: null,
      allowActive: false, conformalQHat: null, conformalAlpha: CONFORMAL_ALPHA,
    };
  }
  let rawSum = 0;
  let calSum = 0;
  let mktSum = 0;
  const ncScores: number[] = [];
  for (const o of recent) {
    const rErr = o.rawMlProbUp - o.outcomeUp;
    const cProb = platt ? calibrateWithPlatt(o.rawMlProbUp, platt) : o.rawMlProbUp;
    const cErr = cProb - o.outcomeUp;
    const mErr = o.marketProbUp - o.outcomeUp;
    rawSum += rErr * rErr;
    calSum += cErr * cErr;
    mktSum += mErr * mErr;
    const pTrue = o.outcomeUp === 1 ? cProb : (1 - cProb);
    ncScores.push(1 - pTrue);
  }
  const rawMlBrier = +(rawSum / n).toFixed(5);
  const calMlBrier = +(calSum / n).toFixed(5);
  const marketBrier = +(mktSum / n).toFixed(5);
  const improvementBrier = +(rawMlBrier - calMlBrier).toFixed(5);
  const minSamples = BOT_CONFIG.mlOnlineCalibration?.minSamples ?? 50;
  const allowActive = Boolean(platt && n >= minSamples && calMlBrier < rawMlBrier);
  const conformalQHat = computeConformalQHat(ncScores, CONFORMAL_ALPHA);
  return {
    samples: n, rawMlBrier, calMlBrier, marketBrier, improvementBrier,
    allowActive, conformalQHat, conformalAlpha: CONFORMAL_ALPHA,
  };
}

function refitPlatt(): void {
  const cfg = BOT_CONFIG.mlOnlineCalibration;
  const minSamples = cfg?.minSamples ?? 50;
  const halfLife = cfg?.recencyHalfLife ?? 50;
  const samples = _history.map((h) => ({ rawProb: h.rawMlProbUp, outcomeUp: h.outcomeUp }));
  _platt = fitOnlinePlatt(samples, { minSamples, recencyHalfLife: halfLife });
}

/** Record the first valid ML probability observed for a 15m window. */
export function noteMlWindowPrediction(
  slug: string | null | undefined,
  rawMlProbUp: number | null | undefined,
  marketProbUp: number | null | undefined,
): void {
  if (!slug || _pendingBySlug.has(slug) || _seenSlugs.has(slug)) return;
  if (rawMlProbUp == null || !Number.isFinite(rawMlProbUp) || rawMlProbUp <= 0.005 || rawMlProbUp >= 0.995) return;
  if (marketProbUp == null || !Number.isFinite(marketProbUp) || marketProbUp <= 0.01 || marketProbUp >= 0.99) return;
  _pendingBySlug.set(slug, { rawMlProbUp, marketProbUp, ts: Date.now() });
  if (_pendingBySlug.size > 200) {
    const oldest = _pendingBySlug.keys().next().value;
    if (oldest) _pendingBySlug.delete(oldest);
  }
}

/** Feed resolved 15m market outcome into rolling ML Platt calibrator. */
export function recordMlWindowOutcome(slug: string | null | undefined, outcome: 'UP' | 'DOWN' | 0 | 1): boolean {
  if (!slug) return false;
  const pred = _pendingBySlug.get(slug);
  if (!pred) return false;
  _pendingBySlug.delete(slug);
  const outcomeUp: 0 | 1 = outcome === 'UP' || outcome === 1 ? 1 : 0;
  pushObs({
    slug,
    ts: pred.ts,
    rawMlProbUp: pred.rawMlProbUp,
    marketProbUp: pred.marketProbUp,
    outcomeUp,
  });
  _outcomesSinceFit++;
  const minSamples = BOT_CONFIG.mlOnlineCalibration?.minSamples ?? 50;
  if (_history.length >= minSamples && (_platt == null || _outcomesSinceFit >= REFIT_INTERVAL)) {
    refitPlatt();
    _outcomesSinceFit = 0;
  }
  return true;
}

/** Warm-load recent resolved ML predictions from `jev_log.jsonl` + `jev_outcomes.json`. */
export function initMlOnlineCalibration(): MlCalibrationStatus {
  const logFile = BOT_CONFIG.jev?.logFile;
  if (logFile && existsSync(logFile)) {
    const outcomesFile = resolve(dirname(logFile), 'jev_outcomes.json');
    if (existsSync(outcomesFile)) {
      try {
        const outcomes = JSON.parse(readFileSync(outcomesFile, 'utf8')) as Record<string, 'UP' | 'DOWN'>;
        const lines = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
        const tail = lines.slice(-2000);
        for (const line of tail) {
          let row: any = null;
          try { row = JSON.parse(line); } catch { row = null; }
          if (!row?.slug) continue;
          const out = outcomes[row.slug];
          if (out !== 'UP' && out !== 'DOWN') continue;
          const mlP = row.ml?.probUp;
          const mktP = row.market?.marketUp;
          if (typeof mlP !== 'number' || typeof mktP !== 'number') continue;
          pushObs({
            slug: row.slug,
            ts: Number(row.ts) || Date.now(),
            rawMlProbUp: mlP,
            marketProbUp: mktP,
            outcomeUp: out === 'UP' ? 1 : 0,
          });
        }
        refitPlatt();
      } catch {
        // Non-critical warmup; starts empty cleanly
      }
    }
  }
  const st = getMlOnlineCalibrationStatus();
  const plattTag = st.platt ? `${st.platt.version}(a=${st.platt.a},b=${st.platt.b},n=${st.platt.samples})` : 'warmup';
  log.info(
    `Online ML calibration [${st.mode.toUpperCase()}]: history=${st.historySize} platt=${plattTag}` +
    (st.rawMlBrier != null ? ` rawBrier=${st.rawMlBrier.toFixed(4)} calBrier=${st.calMlBrier?.toFixed(4)} mktBrier=${st.marketBrier?.toFixed(4)} allowActive=${st.allowActive}` : ''),
  );
  return st;
}

/** Calibrate a raw ML probability; applies live only in ACTIVE mode when Brier guard passes. */
export function calibrateMlProbUp(rawMlProbUp: number): {
  rawProbUp: number;
  calibratedProbUp: number;
  appliedProbUp: number;
  applied: boolean;
} {
  if (!Number.isFinite(rawMlProbUp)) {
    return { rawProbUp: 0.5, calibratedProbUp: 0.5, appliedProbUp: 0.5, applied: false };
  }
  const calibratedProbUp = _platt ? calibrateWithPlatt(rawMlProbUp, _platt) : rawMlProbUp;
  const evalRes = evaluateMlCalibration(_history, _platt);
  const cfg = BOT_CONFIG.mlOnlineCalibration;
  const mode = cfg?.mode ?? 'shadow';
  const promoteMin = cfg?.promoteMinWindows ?? 100;
  const applied = evalRes.allowActive && (mode === 'active' || (mode === 'auto' && _history.length >= promoteMin));
  return {
    rawProbUp: rawMlProbUp,
    calibratedProbUp: +calibratedProbUp.toFixed(4),
    appliedProbUp: applied ? +calibratedProbUp.toFixed(4) : rawMlProbUp,
    applied,
  };
}

export function getMlOnlineCalibrationStatus(): MlCalibrationStatus {
  const evalRes = evaluateMlCalibration(_history, _platt);
  const cfg = BOT_CONFIG.mlOnlineCalibration;
  const mode = cfg?.mode ?? 'shadow';
  const promoteMin = cfg?.promoteMinWindows ?? 100;
  const effectiveMode: 'shadow' | 'active' =
    evalRes.allowActive && (mode === 'active' || (mode === 'auto' && _history.length >= promoteMin))
      ? 'active'
      : 'shadow';
  return {
    mode,
    effectiveMode,
    historySize: _history.length,
    platt: _platt,
    ...evalRes,
  };
}

export interface VennAbersResult {
  p0: number;
  p1: number;
  pVennAbers: number;
  width: number;
  samples: number;
}

/**
 * Exact Pool-Adjacent-Violators (PAVA) non-decreasing isotonic regression
 * returning the fitted value at `targetIdx` after sorting by score ascending.
 */
function pavaValueAt(pairs: Array<{ x: number; y: number; isTarget?: boolean }>): number {
  const sorted = [...pairs].sort((a, b) => (a.x !== b.x ? a.x - b.x : (a.isTarget ? 1 : 0) - (b.isTarget ? 1 : 0)));
  const blocks: Array<{ sum: number; count: number; hasTarget: boolean }> = [];
  for (const pt of sorted) {
    blocks.push({ sum: pt.y, count: 1, hasTarget: Boolean(pt.isTarget) });
    while (blocks.length >= 2) {
      const b2 = blocks[blocks.length - 1];
      const b1 = blocks[blocks.length - 2];
      if (b1.sum / b1.count > b2.sum / b2.count) {
        b1.sum += b2.sum;
        b1.count += b2.count;
        b1.hasTarget = b1.hasTarget || b2.hasTarget;
        blocks.pop();
      } else {
        break;
      }
    }
  }
  const hit = blocks.find((b) => b.hasTarget);
  return hit ? Math.max(0.01, Math.min(0.99, hit.sum / hit.count)) : 0.5;
}

/**
 * Inductive Venn-Abers Predictor (Vovk, Petej & Fedorova, NeurIPS 2015).
 * Produces valid probability bounds [p0, p1] and minimax point forecast p1 / (1 - p0 + p1).
 * Returns null until at least `minSamples` resolved windows exist.
 */
export function computeVennAbersBounds(
  history: readonly MlCalibrationObs[],
  rawProbUp: number,
  minSamples = 20,
): VennAbersResult | null {
  if (!Number.isFinite(rawProbUp) || history.length < minSamples) return null;
  const base = history.slice(-MAX_HISTORY).map((h) => ({ x: h.rawMlProbUp, y: h.outcomeUp as number }));
  const p0 = pavaValueAt([...base, { x: rawProbUp, y: 0, isTarget: true }]);
  const p1 = pavaValueAt([...base, { x: rawProbUp, y: 1, isTarget: true }]);
  const lo = Math.min(p0, p1);
  const hi = Math.max(p0, p1);
  const denom = 1 - lo + hi;
  const pVennAbers = denom > 0 ? hi / denom : 0.5;
  return {
    p0: +lo.toFixed(4),
    p1: +hi.toFixed(4),
    pVennAbers: +Math.max(0.01, Math.min(0.99, pVennAbers)).toFixed(4),
    width: +(hi - lo).toFixed(4),
    samples: base.length,
  };
}

/**
 * Temporal Conformal adaptive uncertainty sigma_p (Aich, Aich & Jain, arXiv:2507.05470):
 * EWMA root-calibration error over resolved windows, scaled into Baker-McHale probability
 * uncertainty range [0.03, 0.15] so Kelly automatically shrinks during regime shifts.
 */
export function computeTemporalConformalSigma(
  history: readonly MlCalibrationObs[],
  platt: PlattParams | null = null,
  decay = 0.96,
  minSamples = 20,
): number | null {
  if (history.length < minSamples) return null;
  const recent = history.slice(-BRIER_WINDOW);
  let wSum = 0;
  let err2Sum = 0;
  let w = 1;
  for (let i = recent.length - 1; i >= 0; i--) {
    const o = recent[i];
    const p = platt ? calibrateWithPlatt(o.rawMlProbUp, platt) : o.rawMlProbUp;
    const diff = p - o.outcomeUp;
    // Unbiased excess Brier over ideal Bernoulli noise p(1-p); clamp outside the EWMA mean
    err2Sum += w * (diff * diff - p * (1 - p));
    wSum += w;
    w *= decay;
  }
  const sigma = Math.sqrt(Math.max(0, err2Sum / Math.max(1e-9, wSum)));
  // Baseline 0.04 + excess calibration drift, clamped to [0.04, 0.15]
  return +Math.max(0.04, Math.min(0.15, 0.04 + 0.50 * sigma)).toFixed(4);
}

/** Live adaptive sigma_p for Baker-McHale Kelly (falls back cleanly to `fallback` during warmup). */
export function getAdaptiveCalibrationSigma(fallback = 0.06): number {
  return computeTemporalConformalSigma(_history, _platt) ?? fallback;
}

/** Live Venn-Abers [p0, p1] bounds from resolved window history (null during warmup). */
export function getLiveVennAbersBounds(rawProbUp: number): VennAbersResult | null {
  return computeVennAbersBounds(_history, rawProbUp);
}

export function resetMlOnlineCalibrationForTests(): void {
  _pendingBySlug.clear();
  _seenSlugs.clear();
  _history.length = 0;
  _platt = null;
  _outcomesSinceFit = 0;
}
