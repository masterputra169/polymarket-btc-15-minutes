import { describe, test, expect } from 'vitest';
import {
  computeHurstExponent,
  computeGarmanKlassVol,
  computeYangZhangVol,
  type OhlcCandle,
} from '../quantMath.ts';
import { computeRealizedVol } from '../../engines/volatility.ts';

/** Deterministic PRNG (Mulberry32) so tests never flake. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Box-Muller standard normal draw. */
function makeGaussian(seed: number): () => number {
  const rng = makeRng(seed);
  return () => {
    const u1 = Math.max(1e-12, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

function makeOhlcSeries(n: number, vol1m: number, seed = 42, startPrice = 85_000): OhlcCandle[] {
  const randn = makeGaussian(seed);
  const candles: OhlcCandle[] = [];
  let prevClose = startPrice;
  for (let i = 0; i < n; i++) {
    const gap = randn() * vol1m * 0.25;
    const open = prevClose * Math.exp(gap);
    const ret = randn() * vol1m;
    const close = open * Math.exp(ret);
    const wickUp = Math.abs(randn()) * vol1m * 0.6;
    const wickDn = Math.abs(randn()) * vol1m * 0.6;
    const high = Math.max(open, close) * Math.exp(wickUp);
    const low = Math.min(open, close) * Math.exp(-wickDn);
    candles.push({ open, high, low, close });
    prevClose = close;
  }
  return candles;
}

describe('computeHurstExponent (log-return R/S)', () => {
  test('random walk gives H near 0.50 (NOT saturated at 0.99)', () => {
    const randn = makeGaussian(12345);
    const prices: number[] = [85_000];
    for (let i = 1; i <= 300; i++) {
      prices.push(prices[i - 1] * Math.exp(randn() * 0.0005));
    }
    const H = computeHurstExponent(prices);
    expect(H).not.toBeNull();
    expect(H!).toBeGreaterThanOrEqual(0.45);
    expect(H!).toBeLessThanOrEqual(0.58);
    expect(H!).toBeLessThan(0.95);
  });

  test('persistent positively-autocorrelated return series gives H > 0.60', () => {
    const randn = makeGaussian(777);
    const prices: number[] = [85_000];
    let r = 0;
    for (let i = 1; i <= 256; i++) {
      r = 0.8 * r + randn() * 0.0004;
      prices.push(prices[i - 1] * Math.exp(r));
    }
    const H = computeHurstExponent(prices);
    expect(H).not.toBeNull();
    expect(H!).toBeGreaterThan(0.6);
    expect(H!).toBeLessThanOrEqual(0.95);
  });

  test('mean-reverting series gives H < 0.45 and respects lower bound 0.05', () => {
    const prices: number[] = [];
    for (let i = 0; i < 64; i++) {
      prices.push(100 + (i % 2 === 0 ? 2 : -2));
    }
    const H = computeHurstExponent(prices);
    expect(H).not.toBeNull();
    expect(H!).toBeLessThan(0.45);
    expect(H!).toBeGreaterThanOrEqual(0.05);
  });

  test('returns null on insufficient or invalid input', () => {
    expect(computeHurstExponent([])).toBeNull();
    expect(computeHurstExponent([100, 101, 102])).toBeNull();
    expect(computeHurstExponent(Array(30).fill(0))).toBeNull();
  });
});

describe('computeGarmanKlassVol & computeYangZhangVol', () => {
  test('produce positive finite 15m fractional vol matching realizedVolPct scale', () => {
    const candles = makeOhlcSeries(40, 0.0004, 101);
    const gk = computeGarmanKlassVol(candles, 15);
    const yz = computeYangZhangVol(candles, 15);
    const rv = computeRealizedVol(candles.map((c) => c.close), 15).realizedVolPct;

    expect(gk).not.toBeNull();
    expect(yz).not.toBeNull();
    expect(rv).not.toBeNull();
    expect(Number.isFinite(gk!)).toBe(true);
    expect(Number.isFinite(yz!)).toBe(true);
    expect(gk!).toBeGreaterThan(0.0003);
    expect(gk!).toBeLessThan(0.01);
    expect(yz!).toBeGreaterThan(0.0003);
    expect(yz!).toBeLessThan(0.01);
    // Same order of magnitude as 15m close-to-close realized vol
    expect(gk! / rv!).toBeGreaterThan(0.3);
    expect(gk! / rv!).toBeLessThan(3.0);
    expect(yz! / rv!).toBeGreaterThan(0.3);
    expect(yz! / rv!).toBeLessThan(3.0);
  });

  test('scale proportionally when volatility doubles', () => {
    const base = makeOhlcSeries(30, 0.0004, 202);
    const doubled = makeOhlcSeries(30, 0.0008, 202);

    const gk1 = computeGarmanKlassVol(base, 15)!;
    const gk2 = computeGarmanKlassVol(doubled, 15)!;
    const yz1 = computeYangZhangVol(base, 15)!;
    const yz2 = computeYangZhangVol(doubled, 15)!;

    expect(gk2 / gk1).toBeCloseTo(2.0, 2);
    expect(yz2 / yz1).toBeCloseTo(2.0, 2);
  });

  test('are null-safe on short, empty, or invalid OHLC inputs', () => {
    expect(computeGarmanKlassVol(null, 15)).toBeNull();
    expect(computeGarmanKlassVol([], 15)).toBeNull();
    expect(computeGarmanKlassVol(makeOhlcSeries(10, 0.0004), 15)).toBeNull();

    expect(computeYangZhangVol(null, 15)).toBeNull();
    expect(computeYangZhangVol([], 15)).toBeNull();
    expect(computeYangZhangVol(makeOhlcSeries(15, 0.0004), 15)).toBeNull(); // needs lookback + 1

    const badCandles: OhlcCandle[] = Array.from({ length: 20 }, () => ({
      open: -1,
      high: 0,
      low: 5,
      close: Number.NaN,
    }));
    expect(computeGarmanKlassVol(badCandles, 15)).toBeNull();
    expect(computeYangZhangVol(badCandles, 15)).toBeNull();
  });
});
