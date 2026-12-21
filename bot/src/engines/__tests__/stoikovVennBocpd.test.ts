import { describe, expect, test } from 'vitest';
import { evaluateStoikovQueueGate } from '../makerFillGate.ts';
import {
  computeVennAbersBounds,
  computeTemporalConformalSigma,
  type MlCalibrationObs,
} from '../../ml/onlineCalibration.ts';
import { detectBayesianChangePoint, assessDrift, type DriftThresholds } from '../../monitoring/driftDetector.ts';

function makeObs(pairs: Array<[number, 0 | 1]>): MlCalibrationObs[] {
  return pairs.map(([p, y], idx) => ({
    slug: `btc-updown-15m-${1700000000 + idx * 900}`,
    ts: 1700000000000 + idx * 900_000,
    rawMlProbUp: p,
    marketProbUp: 0.5,
    outcomeUp: y,
  }));
}

describe('Gate 23 — Stoikov Micro-Price & L1 Queue-Position Guard', () => {
  test('passes when book is balanced with non-adverse micro-skew', () => {
    const res = evaluateStoikovQueueGate({
      bestBid: 0.55,
      bestAsk: 0.56,
      bidSize: 600,
      askSize: 400,
    });
    expect(res.ok).toBe(true);
    expect(res.imb1).toBeCloseTo(0.2, 4);
    expect(res.microSkew).toBeGreaterThan(0);
  });

  test('blocks when micro-price skew is adverse (ask pressure pulling fair value below mid)', () => {
    const res = evaluateStoikovQueueGate({
      bestBid: 0.55,
      bestAsk: 0.57,
      bidSize: 300,
      askSize: 550,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('micro-price');
  });

  test('blocks when L1 bid queue wall is crowded (imb1 > 0.45 -> back-of-queue adverse selection)', () => {
    const res = evaluateStoikovQueueGate({
      bestBid: 0.55,
      bestAsk: 0.56,
      bidSize: 900,
      askSize: 200,
    });
    expect(res.ok).toBe(false);
    expect(res.imb1).toBeGreaterThan(0.45);
    expect(res.reason).toContain('Queue');
  });

  test('blocks when L1 ask wall dominates (imb1 < -0.45)', () => {
    const res = evaluateStoikovQueueGate({
      bestBid: 0.55,
      bestAsk: 0.56,
      bidSize: 100,
      askSize: 800,
    });
    expect(res.ok).toBe(false);
    expect(res.imb1).toBeLessThan(-0.45);
  });

  test('fails open when L1 sizes or quotes are missing', () => {
    expect(evaluateStoikovQueueGate({ bestBid: null, bestAsk: 0.56, bidSize: 100, askSize: 100 }).ok).toBe(true);
    expect(evaluateStoikovQueueGate({ bestBid: 0.55, bestAsk: 0.56, bidSize: 0, askSize: 0 }).ok).toBe(true);
  });

  test('supports slightly loosened maxAbsImb1=0.60 and minMicroSkew=-0.002 overrides', () => {
    // imb1 = +0.55 (blocked at default 0.45, allowed at 0.60)
    const wall55 = { bestBid: 0.55, bestAsk: 0.56, bidSize: 775, askSize: 225 };
    expect(evaluateStoikovQueueGate(wall55).ok).toBe(false);
    expect(evaluateStoikovQueueGate({ ...wall55, maxAbsImb1: 0.60, minMicroSkew: -0.002 }).ok).toBe(true);

    // imb1 = -0.30 -> microSkew = -0.0015 on 1c spread (blocked at -0.001, allowed at -0.002)
    const mildAsk = { bestBid: 0.55, bestAsk: 0.56, bidSize: 350, askSize: 650 };
    expect(evaluateStoikovQueueGate(mildAsk).ok).toBe(false);
    expect(evaluateStoikovQueueGate({ ...mildAsk, maxAbsImb1: 0.60, minMicroSkew: -0.002 }).ok).toBe(true);
  });

  test('in Taker FOK mode (isTaker=true), skips Maker-only +imb1 back-of-wall trap while keeping adverse ask-dump & skew blocks', () => {
    // Heavy bid support (imb1 = +0.80): blocked for Maker, ALLOWED for Taker lifting the ask
    const bidSupport = { bestBid: 0.55, bestAsk: 0.56, bidSize: 900, askSize: 100 };
    expect(evaluateStoikovQueueGate({ ...bidSupport, isTaker: false }).ok).toBe(false);
    expect(evaluateStoikovQueueGate({ ...bidSupport, isTaker: true }).ok).toBe(true);

    // Heavy ask dump (imb1 = -0.78): STILL blocked for Taker
    const askDump = { bestBid: 0.55, bestAsk: 0.56, bidSize: 100, askSize: 800 };
    expect(evaluateStoikovQueueGate({ ...askDump, isTaker: true }).ok).toBe(false);
  });
});

describe('Inductive Venn-Abers & Temporal Conformal Adaptive Sigma', () => {
  test('returns null under warmup (<20 observations)', () => {
    const shortHist = makeObs(Array.from({ length: 19 }, (_, i) => [0.65, i % 3 === 0 ? 0 : 1]));
    expect(computeVennAbersBounds(shortHist, 0.7)).toBeNull();
    expect(computeTemporalConformalSigma(shortHist)).toBeNull();
  });

  test('produces valid monotonic [p0, p1] bounds and narrower interval with more samples', () => {
    const small: Array<[number, 0 | 1]> = [];
    for (let i = 0; i < 25; i++) {
      const p = i < 12 ? 0.30 : 0.75;
      const y: 0 | 1 = i < 12 ? (i % 4 === 0 ? 1 : 0) : (i % 4 === 0 ? 0 : 1);
      small.push([p, y]);
    }
    const large: Array<[number, 0 | 1]> = [...small, ...small, ...small, ...small];

    const vaSmall = computeVennAbersBounds(makeObs(small), 0.75)!;
    const vaLarge = computeVennAbersBounds(makeObs(large), 0.75)!;

    expect(vaSmall).not.toBeNull();
    expect(vaSmall.p0).toBeGreaterThan(0);
    expect(vaSmall.p0).toBeLessThanOrEqual(vaSmall.pVennAbers);
    expect(vaSmall.pVennAbers).toBeLessThanOrEqual(vaSmall.p1);
    expect(vaSmall.p1).toBeLessThan(1);
    expect(vaLarge.width).toBeLessThanOrEqual(vaSmall.width);
  });

  test('Temporal Conformal sigma stays near floor on well-calibrated stream and rises on miscalibrated drift', () => {
    // Perfectly calibrated ~70% stream with losses evenly interleaved across the EWMA window
    const calibrated: Array<[number, 0 | 1]> = Array.from({ length: 50 }, (_, i) => [
      0.70,
      (i % 10 === 1 || i % 10 === 5 || i % 10 === 8) ? 0 : 1,
    ]);
    // Overconfident / drifted stream: predicts 0.85 but loses 70% of the time
    const drifted: Array<[number, 0 | 1]> = Array.from({ length: 50 }, (_, i) => [
      0.85,
      i % 10 < 3 ? 1 : 0,
    ]);

    const sigCal = computeTemporalConformalSigma(makeObs(calibrated))!;
    const sigDrift = computeTemporalConformalSigma(makeObs(drifted))!;

    expect(sigCal).toBeLessThanOrEqual(0.06);
    expect(sigDrift).toBeGreaterThan(0.10);
  });
});

describe('Bayesian Online Change-Point Detection (BOCPD)', () => {
  test('does not fire on a stable ~70% win-rate stream', () => {
    const stable = Array.from({ length: 40 }, (_, i) => i % 10 < 7);
    const res = detectBayesianChangePoint(stable);
    expect(res.changePointDetected).toBe(false);
    expect(res.recentShiftProb).toBeLessThan(0.45);
  });

  test('fires rapidly on an abrupt 8-trade losing regime shift after a strong run', () => {
    const prior = Array.from({ length: 28 }, (_, i) => i % 5 !== 0); // 80% WR
    const collapse = Array.from({ length: 8 }, () => false);          // 0% WR sudden collapse
    const res = detectBayesianChangePoint([...prior, ...collapse]);
    expect(res.changePointDetected).toBe(true);
    expect(res.recentShiftProb).toBeGreaterThanOrEqual(0.45);
    expect(res.mapRunLength).toBeLessThanOrEqual(9);
  });

  test('assessDrift surfaces bocpdFire even before 50-trade CUSUM threshold is breached', () => {
    const cfg: DriftThresholds = { wrDropPp: 25, cusumThreshold: 10, confDrop: 0.15 };
    const rows = [
      ...Array.from({ length: 28 }, (_, i) => ({
        ts: 1_700_000_000_000 + i * 60_000,
        mlWasRight: i % 5 !== 0,
        mlConf: 0.6,
      })),
      ...Array.from({ length: 8 }, (_, i) => ({
        ts: 1_700_000_000_000 + (28 + i) * 60_000,
        mlWasRight: false,
        mlConf: 0.6,
      })),
    ];
    const assessment = assessDrift(rows, 0.72, 0.6, 0, cfg);
    expect(assessment.bocpdFire).toBe(true);
    expect(assessment.driftDetected).toBe(true);
  });
});
