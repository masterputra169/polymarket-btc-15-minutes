/**
 * What "distance to the price to beat" is measured from: Chainlink (Binance sat
 * ~$24 above it on the 2026-09-24/25 tape), and in the final minute the part of
 * the settlement TWAP that is already written.
 */
import { describe, test, expect } from 'vitest';
import {
  estimateSettlePrice,
  BasisTracker,
  ChainlinkNowcastTracker,
  computeCrossFeedMetrics,
  AnchorOffsetTracker,
  PYTH_COMPOSITE_WEIGHT,
  PYTH_TWAP_OFFSET_MS,
  blendSpotPrice,
  blendSpotTicks,
  computeWindowTwap60,
  shiftSpotTicks,
  computeRollingSyntheticTwapTicks,
  nextWindowSlug,
  resolveCloseTwapCandidate,
  TWAP_WINDOW_MS,
} from '../settlePrice.ts';

const END = 1790352900000;
const secs = (from: number, n: number, value: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => ({ ts: from + i * 1000, value: value(i) }));

describe('estimateSettlePrice', () => {
  test('more than a minute left: the current Chainlink price', () => {
    const r = estimateSettlePrice({ nowMs: END - 5 * 60_000, endMs: END, spot: 84_000, spotTicks: [], binance: 84_024, basis: 24 });
    expect(r).toEqual({ price: 84_000, source: 'chainlink' });
  });

  test('final minute: seconds already seen count as written, the rest at the current price', () => {
    // 30 of 60 seconds seen at 84,000, price now 84,060: expected TWAP = (30×84,000 + 30×84,060)/60
    const ticks = secs(END - TWAP_WINDOW_MS + 1000, 30, () => 84_000);
    const r = estimateSettlePrice({ nowMs: END - 30_000, endMs: END, spot: 84_060, spotTicks: ticks, binance: null, basis: null });
    expect(r.source).toBe('chainlink_final_minute');
    expect(r.price).toBeCloseTo(84_030, 6);
  });

  test('final minute with a gap: a missing second holds the previous tick', () => {
    const ticks = [
      { ts: END - 61_000, value: 83_990 },            // seeds the first seconds
      ...secs(END - 40_000, 10, () => 84_010),         // seconds 20..29
    ];
    // seconds 1..19 hold 83,990 (19), 20..29 are 84,010 (10), 30 holds 84,010 (1); 30 remaining at 84,050
    const r = estimateSettlePrice({ nowMs: END - 30_000, endMs: END, spot: 84_050, spotTicks: ticks, binance: null, basis: null });
    expect(r.price).toBeCloseTo((19 * 83_990 + 11 * 84_010 + 30 * 84_050) / 60, 6);
  });

  test('at the end every second is written: the estimate is the plain average', () => {
    const ticks = secs(END - TWAP_WINDOW_MS + 1000, 60, i => 84_000 + i);
    const r = estimateSettlePrice({ nowMs: END + 500, endMs: END, spot: 99_999, spotTicks: ticks, binance: null, basis: null });
    expect(r.price).toBeCloseTo(84_029.5, 6);
  });

  test('no Chainlink: Binance shifted by the tracked basis, raw only if no basis was ever seen', () => {
    expect(estimateSettlePrice({ nowMs: 0, endMs: END, spot: null, spotTicks: [], binance: 84_024, basis: 23.76 }))
      .toEqual({ price: 84_024 - 23.76, source: 'binance_minus_basis' });
    expect(estimateSettlePrice({ nowMs: 0, endMs: END, spot: null, spotTicks: [], binance: 84_024, basis: null }).source).toBe('binance_raw');
    expect(estimateSettlePrice({ nowMs: 0, endMs: END, spot: null, spotTicks: [], binance: null, basis: null })).toEqual({ price: null, source: 'none' });
  });

  test('final minute ignores anomalous outlier bad ticks (> 6 sigma)', () => {
    const normalTicks = secs(END - TWAP_WINDOW_MS + 1000, 29, () => 84_000);
    const glitchTick = { ts: END - TWAP_WINDOW_MS + 15000, value: 99_999 };
    const allTicks = [...normalTicks, glitchTick];
    const r = estimateSettlePrice({ nowMs: END - 30_000, endMs: END, spot: 84_060, spotTicks: allTicks, binance: null, basis: null });
    expect(r.source).toBe('chainlink_final_minute');
    expect(r.price).toBeCloseTo(84_030, 6);
  });
});

describe('BasisTracker', () => {
  test('starts at the first observation, moves slowly and clips a bad poll', () => {
    const b = new BasisTracker(0.1, 2);
    expect(b.get()).toBeNull();
    b.update(84_024, 84_000);
    expect(b.get()).toBe(24);
    b.update(84_100, 84_000);          // a 100 jump: clipped to +2
    expect(b.get()).toBe(26);
    b.update(84_000, null);            // ignored
    b.update(90_000, 84_000);          // absurd: ignored
    expect(b.get()).toBe(26);
  });

  test('median-window mode ignores a single outlier spike while converging smoothly on sustained shifts', () => {
    const b = new BasisTracker(0.15, 10, 5);
    for (let i = 0; i < 5; i++) b.update(65_024, 65_000);
    expect(b.get()).toBeCloseTo(24, 6);

    // Single poll spike (+$150 basis): median stays 24 -> unmoved.
    b.update(65_150, 65_000);
    expect(b.get()).toBeCloseTo(24, 6);

    // Sustained shift to +$62 USDT basis across >= 3 of 5 polls moves tracker toward 62.
    for (let i = 0; i < 20; i++) b.update(65_062, 65_000);
    expect(b.get()!).toBeGreaterThan(58);
    expect(b.get()!).toBeLessThanOrEqual(62);
  });
});

describe('computeCrossFeedMetrics', () => {
  test('steady exchange basis cancels out across Binance window open and now', () => {
    const m = computeCrossFeedMetrics({
      lastPrice: 65_062,
      binanceWindowOpen: 64_962,
      settlePrice: 65_000,
      exactPtb: 64_900,
      clSpot: 65_000,
    });
    expect(m.liveBasisUsd).toBe(62);
    expect(m.binanceDistUsd).toBe(100);
    expect(m.oracleDistUsd).toBe(100);
    expect(m.crossFeedSkewUsd).toBe(0);
    expect(m.crossFeedSkewPct).toBeCloseTo(0, 3);
  });

  test('detects cross-feed skew when Binance is above open while Chainlink settles below PTB', () => {
    const m = computeCrossFeedMetrics({
      lastPrice: 65_062,
      binanceWindowOpen: 65_022,
      settlePrice: 65_000,
      exactPtb: 65_015,
      clSpot: 65_000,
    });
    expect(m.binanceDistUsd).toBe(40);
    expect(m.oracleDistUsd).toBe(-15);
    expect(m.crossFeedSkewUsd).toBe(55);
    expect(m.crossFeedSkewPct!).toBeGreaterThan(0.08);
  });

  test('returns nulls safely when inputs are missing', () => {
    const m = computeCrossFeedMetrics({
      lastPrice: null,
      binanceWindowOpen: null,
      settlePrice: 65_000,
      exactPtb: null,
    });
    expect(m.binanceDistPct).toBeNull();
    expect(m.oracleDistPct).toBeNull();
    expect(m.crossFeedSkewPct).toBeNull();
  });
});


describe('ChainlinkNowcastTracker and [b-62, b-2) window offset', () => {
  test('compensates Chainlink relay lag via synchronous Binance delta and clamps glitches', () => {
    const t = new ChainlinkNowcastTracker(15_000, 0.005);
    const now = Date.now();
    expect(t.update(79_980, now - 200, 80_000)).toBe(79_980);
    expect(t.update(79_980, now - 200, 80_018)).toBe(79_998);
    expect(t.update(79_980, now - 200, 82_000)).toBeCloseTo(79_980 * 1.005, 4);
  });

  test('windowOffsetMs=2000 shifts final-minute TWAP window to [b-62s, b-2s)', () => {
    const ticks = [
      ...secs(END - 62_000 + 1000, 60, () => 84_020),
      { ts: END - 1000, value: 90_000 },
      { ts: END, value: 90_000 },
    ];
    const r = estimateSettlePrice({
      nowMs: END + 100, endMs: END, spot: 90_000, spotTicks: ticks, binance: null, basis: null, windowOffsetMs: 2_000,
    });
    expect(r.price).toBeCloseTo(84_020, 6);
  });
});

describe('AnchorOffsetTracker (Pyth -> Chainlink boundary calibration) & synthetic TWAP', () => {
  test('calibrates Pyth-Chainlink offset on 15m boundary, deduplicates per slug, and stays robust via median', () => {
    const tracker = new AnchorOffsetTracker(5, 0.0025);
    expect(tracker.getOffset()).toBe(0);

    // Boundary 1: Pyth 60s TWAP = 45,003.0 vs Chainlink exactPtb = 45,000.0 -> +$3.0
    const ticks1 = secs(END - 62_000 + 1000, 60, () => 45_003);
    expect(tracker.observeBoundary({ slug: 'btc-1', windowStartMs: END, exactPtb: 45_000, spotTicks: ticks1 })).toBeCloseTo(3, 4);
    // Same slug repeated -> ignored
    expect(tracker.observeBoundary({ slug: 'btc-1', windowStartMs: END, exactPtb: 45_000, spotTicks: ticks1 })).toBeNull();
    expect(tracker.getSamples()).toBe(1);
    expect(tracker.getOffset()).toBeCloseTo(3, 4);

    // Boundary 2 (+$2.0) and Boundary 3 (+$2.5)
    expect(tracker.observeBoundary({ slug: 'btc-2', windowStartMs: END, exactPtb: 45_000, spotTicks: secs(END - 62_000 + 1000, 60, () => 45_002) })).toBeCloseTo(2, 4);
    expect(tracker.observeBoundary({ slug: 'btc-3', windowStartMs: END, exactPtb: 45_000, spotTicks: secs(END - 62_000 + 1000, 60, () => 45_002.5) })).toBeCloseTo(2.5, 4);
    expect(tracker.getOffset()).toBeCloseTo(2.5, 4);

    // Absurd glitch (>0.25% = >$112.5 on $45k): rejected proportionally
    expect(tracker.observeBoundary({ slug: 'btc-bad', windowStartMs: END, exactPtb: 45_000, spotTicks: secs(END - 62_000 + 1000, 60, () => 45_300) })).toBeNull();
    expect(tracker.getSamples()).toBe(3);

    // Multi-asset proportionality: SOL @ $57 -> +$0.03 offset accepted, +$0.50 (>0.25%) rejected
    const solTracker = new AnchorOffsetTracker(5, 0.0025);
    expect(solTracker.observeBoundary({ slug: 'sol-1', windowStartMs: END, exactPtb: 57.0, spotTicks: secs(END - 62_000 + 1000, 60, () => 57.03) })).toBeCloseTo(0.03, 4);
    expect(solTracker.observeBoundary({ slug: 'sol-bad', windowStartMs: END, exactPtb: 57.0, spotTicks: secs(END - 62_000 + 1000, 60, () => 57.50) })).toBeNull();
  });

  test('shiftSpotTicks and computeRollingSyntheticTwapTicks produce calibrated 60s TWAP curve', () => {
    const raw = secs(END - 120_000, 121, (i) => 1500 + (i <= 60 ? 0 : 10) + 0.5);
    const shifted = shiftSpotTicks(raw, 0.5);
    expect(shifted[0].value).toBeCloseTo(1500, 6);
    expect(computeWindowTwap60(shifted, END, 0, 25)).toBeCloseTo(1510, 4);

    const curve = computeRollingSyntheticTwapTicks(shifted, END - 60_000, END, 10_000);
    expect(curve.length).toBeGreaterThanOrEqual(5);
    expect(curve[0].value).toBeCloseTo(1500, 1);
    expect(curve[curve.length - 1].value).toBeCloseTo(1510, 0);
  });

  test('blendSpotPrice & blendSpotTicks causally blend 70% Pyth + 30% Coinbase with glitch and staleness guards', () => {
    expect(blendSpotPrice(45_002, 44_998, PYTH_COMPOSITE_WEIGHT)).toBeCloseTo(0.7 * 45_002 + 0.3 * 44_998, 6);
    expect(blendSpotPrice(45_000, null, PYTH_COMPOSITE_WEIGHT)).toBe(45_000);
    expect(blendSpotPrice(45_000, 45_500, PYTH_COMPOSITE_WEIGHT)).toBe(45_000);
    expect(blendSpotPrice(57.00, 56.99, PYTH_COMPOSITE_WEIGHT)).toBeCloseTo(0.7 * 57.00 + 0.3 * 56.99, 6);
    expect(blendSpotPrice(57.00, 58.00, PYTH_COMPOSITE_WEIGHT)).toBe(57.00);

    const pri = [
      { ts: 10_000, value: 1000 },
      { ts: 15_000, value: 1000 },
      { ts: 30_000, value: 1000 },
    ];
    const sec = [
      { ts: 10_000, value: 1001 },
      { ts: 31_000, value: 999 },
    ];
    const blended = blendSpotTicks(pri, sec, 0.70, 10_000, 0.005);
    expect(blended[0].value).toBeCloseTo(1000.3, 6);
    expect(blended[1].value).toBeCloseTo(1000.3, 6);
    expect(blended[2].value).toBe(1000);
  });

  test('AnchorOffsetTracker defaults to 16-boundary rolling median and 3s Pyth lag alignment', () => {
    const tracker = new AnchorOffsetTracker();
    for (let i = 1; i <= 18; i++) {
      const ticks = secs(END - 63_000 + 1_000, 60, () => 45_000 + i * 0.1);
      tracker.observeBoundary({
        slug: `btc-${i}`,
        windowStartMs: END,
        exactPtb: 45_000,
        spotTicks: ticks,
        windowOffsetMs: PYTH_TWAP_OFFSET_MS,
      });
    }
    expect(tracker.getSamples()).toBe(16);
    expect(tracker.getOffset()).toBeCloseTo(1.05, 4);
  });

  test('nextWindowSlug & resolveCloseTwapCandidate prioritize native TWAP > next-window PTB > calibrated 60s TWAP', () => {
    expect(nextWindowSlug('sol-updown-15m-1798293600')).toBe('sol-updown-15m-1798294500');
    expect(nextWindowSlug('bad-slug')).toBeNull();

    const pythTicks = secs(END - 63_000 + 1_000, 60, () => 60.16);
    const cbTicks = secs(END - 63_000 + 1_000, 60, () => 60.17);

    // Tier 1: native Chainlink TWAP wins
    expect(resolveCloseTwapCandidate({
      nativeTwap: 60.155, nextWindowExactPtb: 60.158, spotTicks: pythTicks, coinbaseTicks: cbTicks,
      endMs: END, isPythMode: true, anchorOffset: 0.003,
    })).toBe(60.155);

    // Tier 2: next-window exact PTB wins when native TWAP is absent (Pyth mode)
    expect(resolveCloseTwapCandidate({
      nativeTwap: null, nextWindowExactPtb: 60.1582, spotTicks: pythTicks, coinbaseTicks: cbTicks,
      endMs: END, isPythMode: true, anchorOffset: 0.003,
    })).toBe(60.1582);

    // Tier 3: calibrated Pyth70+CB30 60s TWAP minus anchorOffset when neither Tier 1 nor Tier 2 arrived
    expect(resolveCloseTwapCandidate({
      nativeTwap: null, nextWindowExactPtb: null, spotTicks: pythTicks, coinbaseTicks: cbTicks,
      endMs: END, isPythMode: true, anchorOffset: 0.003,
    })).toBeCloseTo(60.16, 6);

    // Returns null if insufficient ticks
    expect(resolveCloseTwapCandidate({
      nativeTwap: null, nextWindowExactPtb: null, spotTicks: [], coinbaseTicks: [],
      endMs: END, isPythMode: true, anchorOffset: 0,
    })).toBeNull();
  });
});
