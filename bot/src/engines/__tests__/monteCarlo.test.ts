import { describe, it, expect } from 'vitest';
import { performance } from 'node:perf_hooks';
import { simulateBTCPaths, normalInvCDF } from '../monteCarlo.ts';

describe('simulateBTCPaths (analytical closed-form GBM)', () => {
  it('returns null on invalid inputs', () => {
    expect(simulateBTCPaths({ currentBTC: 0, targetPrice: 60000, timeLeftSec: 600, atrPct: 0.002 })).toBeNull();
    expect(simulateBTCPaths({ currentBTC: 60000, targetPrice: -1, timeLeftSec: 600, atrPct: 0.002 })).toBeNull();
    expect(simulateBTCPaths({ currentBTC: 60000, targetPrice: 60000, timeLeftSec: 5, atrPct: 0.002 })).toBeNull();
    expect(simulateBTCPaths({ currentBTC: 60000, targetPrice: 60000, timeLeftSec: 600, atrPct: 0 })).toBeNull();
  });

  it('produces exact analytical symmetry, monotonic quantiles, and efficiency fields', () => {
    const res = simulateBTCPaths({
      currentBTC: 60000,
      targetPrice: 60000,
      timeLeftSec: 600,
      atrPct: 0.0025,
      tokenPrice: 0.40,
    });
    expect(res).not.toBeNull();
    // Near 0.50 (slightly under 0.5 due to -0.5*sigma^2 log-normal convexity)
    expect(res!.pUp).toBeGreaterThan(0.49);
    expect(res!.pUp).toBeLessThan(0.501);
    expect(res!.pDown).toBeCloseTo(1 - res!.pUp, 12);
    expect(res!.analyticalPUp).toBe(res!.pUp);
    expect(res!.mcConfidence).toBeCloseTo(Math.abs(res!.pUp - 0.5) * 2, 12);

    // Monotonic quantiles
    expect(res!.p1).toBeLessThan(res!.p5);
    expect(res!.p5).toBeLessThan(res!.median);
    expect(res!.median).toBeLessThan(res!.p95);
    expect(res!.p95).toBeLessThan(res!.p99);
    expect(res!.expectedBTC).toBeCloseTo(60000, 6);

    // Tail risk bounded in [0, 1]
    expect(res!.tailRisk.pBigUp).toBeGreaterThanOrEqual(0);
    expect(res!.tailRisk.pBigDown).toBeGreaterThanOrEqual(0);
    expect(res!.tailRisk.pExtremeMove).toBeGreaterThanOrEqual(0);
    expect(res!.tailRisk.pExtremeMove).toBeLessThanOrEqual(1);

    // Price efficiency populated
    expect(res!.priceEfficiency).not.toBeNull();
    expect(res!.priceEfficiency!.favorableGap).toBe(true);
    expect(res!.priceEfficiency!.isNoisy).toBe(false);
    expect(res!.numPaths).toBe(1000);
  });

  it('normalInvCDF inverts normal quantiles accurately', () => {
    expect(normalInvCDF(0.5)).toBeCloseTo(0, 8);
    expect(normalInvCDF(0.95)).toBeCloseTo(1.64485363, 6);
    expect(normalInvCDF(0.05)).toBeCloseTo(-1.64485363, 6);
    expect(normalInvCDF(0.99)).toBeCloseTo(2.32634787, 6);
  });

  it('runs faster than 0.05 ms per call in steady state', () => {
    for (let i = 0; i < 50; i++) {
      simulateBTCPaths({ currentBTC: 60000, targetPrice: 59950, timeLeftSec: 600, atrPct: 0.0025, tokenPrice: 0.58 });
    }
    const iters = 2000;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) {
      simulateBTCPaths({ currentBTC: 60000, targetPrice: 59950, timeLeftSec: 600, atrPct: 0.0025, tokenPrice: 0.58 });
    }
    const perCall = (performance.now() - t0) / iters;
    expect(perCall).toBeLessThan(0.05);
  });
});
