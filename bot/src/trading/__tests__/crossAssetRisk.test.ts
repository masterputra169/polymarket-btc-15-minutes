import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, afterEach } from 'vitest';
import {
  bakerMcHaleShrink,
  extractWindowTs,
  checkCorrelatedWindowGuard,
  recordCorrelatedEntry,
  clearCorrelatedEntry,
} from '../crossAssetRisk.ts';
import { computeHftOrderFlowAlpha, shouldCancelToxicFlow } from '../../engines/makerFillGate.ts';
import { logit, sigmoid, logitBlendProbability, lateTwapLogitBlend } from '../../engines/twapPhysics.ts';

describe('Baker-McHale (2013) Kelly shrinkage', () => {
  test('shrinks thin edges heavily and preserves wide edges', () => {
    expect(bakerMcHaleShrink(0)).toBe(0);
    expect(bakerMcHaleShrink(-0.05)).toBe(0);
    // edge = sigmaP = 0.06 -> 0.50 exact
    expect(bakerMcHaleShrink(0.06, 0.06)).toBeCloseTo(0.5, 6);
    // thin 3% edge -> 0.0009 / (0.0009 + 0.0036) = 0.20
    expect(bakerMcHaleShrink(0.03, 0.06)).toBeCloseTo(0.2, 6);
    // wide 12% edge -> 0.0144 / (0.0144 + 0.0036) = 0.80
    expect(bakerMcHaleShrink(0.12, 0.06)).toBeCloseTo(0.8, 6);
  });
});

describe('Cross-Asset Correlation Window Guard', () => {
  const tmpFiles: string[] = [];
  const mkStateFile = () => {
    const f = path.join(os.tmpdir(), `poly15-corr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    tmpFiles.push(f);
    return f;
  };

  afterEach(() => {
    while (tmpFiles.length) {
      const f = tmpFiles.pop()!;
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  });

  test('extractWindowTs parses trailing unix timestamp from asset slugs', () => {
    expect(extractWindowTs('btc-updown-15m-1797058800')).toBe(1797058800);
    expect(extractWindowTs('eth-updown-15m-1797058800')).toBe(1797058800);
    expect(extractWindowTs('invalid-slug')).toBeNull();
  });

  test('no-op when stateFile is null/empty', () => {
    const res = checkCorrelatedWindowGuard({
      asset: 'ETH',
      marketSlug: 'eth-updown-15m-1797058800',
      side: 'DOWN',
      stateFile: null,
    });
    expect(res.allow).toBe(true);
    expect(res.sizeMult).toBe(1.0);
  });

  test('scales 2nd dynamic entry to 0.55x, gates 2nd fixed-share entry, and blocks 3rd correlated entry', () => {
    const sf = mkStateFile();
    const now = 1_797_058_900_000;

    // 1st bot (BTC) enters DOWN
    recordCorrelatedEntry({ asset: 'BTC', marketSlug: 'btc-updown-15m-1797058800', side: 'DOWN', stateFile: sf, nowMs: now });

    // 2nd bot (ETH) dynamic sizing -> allowed at 0.55x
    const ethDyn = checkCorrelatedWindowGuard({
      asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.52, netEdge: 0.09, fixedShares: 0, stateFile: sf, nowMs: now + 1000,
    });
    expect(ethDyn.allow).toBe(true);
    expect(ethDyn.sizeMult).toBe(0.55);
    expect(ethDyn.peers).toEqual(['BTC']);

    // 2nd bot (ETH) fixed-share with weak ML/edge -> blocked
    const ethWeakFixed = checkCorrelatedWindowGuard({
      asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.52, netEdge: 0.09, fixedShares: 5, stateFile: sf, nowMs: now + 1000,
    });
    expect(ethWeakFixed.allow).toBe(false);
    expect(ethWeakFixed.reason).toContain('correlated_2nd_entry_weak');

    // 2nd bot (ETH) fixed-share with strong ML >= 60% & edge >= 11% -> allowed
    const ethStrongFixed = checkCorrelatedWindowGuard({
      asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.65, netEdge: 0.12, fixedShares: 5, stateFile: sf, nowMs: now + 1000,
    });
    expect(ethStrongFixed.allow).toBe(true);

    // Opposite direction (UP) is never blocked as correlated same-side
    const ethOpp = checkCorrelatedWindowGuard({
      asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', side: 'UP',
      mlConfidence: 0.50, netEdge: 0.08, fixedShares: 5, stateFile: sf, nowMs: now + 1000,
    });
    expect(ethOpp.allow).toBe(true);
    expect(ethOpp.sizeMult).toBe(1.0);

    // Record ETH DOWN too -> now 2 peers (BTC + ETH) in DOWN
    recordCorrelatedEntry({ asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', side: 'DOWN', stateFile: sf, nowMs: now + 2000 });

    // 3rd bot (SOL) normal signal -> blocked (prevents 3x wipeout)
    const solBlocked = checkCorrelatedWindowGuard({
      asset: 'SOL', marketSlug: 'sol-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.65, netEdge: 0.12, fixedShares: 5, stateFile: sf, nowMs: now + 3000,
    });
    expect(solBlocked.allow).toBe(false);
    expect(solBlocked.reason).toContain('correlated_window_cap_3x');

    // Clear ETH -> SOL only sees 1 peer (BTC)
    clearCorrelatedEntry({ asset: 'ETH', marketSlug: 'eth-updown-15m-1797058800', stateFile: sf, nowMs: now + 4000 });
    const solAfterClear = checkCorrelatedWindowGuard({
      asset: 'SOL', marketSlug: 'sol-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.65, netEdge: 0.12, fixedShares: 5, stateFile: sf, nowMs: now + 4500,
    });
    expect(solAfterClear.allow).toBe(true);
    expect(solAfterClear.sameSideCount).toBe(1);

    // Stale (>16 min) entries are automatically ignored
    const staleCheck = checkCorrelatedWindowGuard({
      asset: 'SOL', marketSlug: 'sol-updown-15m-1797058800', side: 'DOWN',
      mlConfidence: 0.50, netEdge: 0.08, fixedShares: 5, stateFile: sf, nowMs: now + 17 * 60_000,
    });
    expect(staleCheck.allow).toBe(true);
    expect(staleCheck.sameSideCount).toBe(0);
  });
});

describe('HFT Order Flow Alpha & Toxicity Cancel', () => {
  test('computeHftOrderFlowAlpha maps balanced flow to 0 and surges into [-1, 1]', () => {
    expect(computeHftOrderFlowAlpha(0.5, 0.5)).toBe(0);
    expect(computeHftOrderFlowAlpha(null, 0.5)).toBeNull();
    const bull = computeHftOrderFlowAlpha(0.80, 0.52)!;
    const bear = computeHftOrderFlowAlpha(0.20, 0.48)!;
    expect(bull).toBeGreaterThan(0.5);
    expect(bear).toBeLessThan(-0.5);
  });

  test('shouldCancelToxicFlow pulls bid on opposing HFT order-flow surge only', () => {
    const oppUp = shouldCancelToxicFlow({ side: 'UP', hftOrderFlowAlpha: -0.55 });
    expect(oppUp.cancel).toBe(true);
    expect(oppUp.reason).toContain('toxic_hft_flow_-0.55');

    const alignedUp = shouldCancelToxicFlow({ side: 'UP', hftOrderFlowAlpha: 0.70 });
    expect(alignedUp.cancel).toBe(false);

    const oppDown = shouldCancelToxicFlow({ side: 'DOWN', hftOrderFlowAlpha: 0.50 });
    expect(oppDown.cancel).toBe(true);
  });
});

describe('Dalen (arXiv:2510.15205) Logit-Space TWAP Blend', () => {
  test('logit/sigmoid round-trip and late-window blending behavior', () => {
    expect(sigmoid(logit(0.73))).toBeCloseTo(0.73, 5);
    expect(logitBlendProbability(0.70, 0.70, 0.5)).toBeCloseTo(0.70, 5);
    // Outside late 180s window -> pass-through
    expect(lateTwapLogitBlend({ probUp: 0.65, twapProbUp: 0.85, secsLeft: 400, ptbExact: true })).toEqual({
      probUp: 0.65, blended: false,
    });
    // Non-exact PTB -> pass-through
    expect(lateTwapLogitBlend({ probUp: 0.65, twapProbUp: 0.85, secsLeft: 120, ptbExact: false })).toEqual({
      probUp: 0.65, blended: false,
    });
    // Inside late 180s window with exact PTB -> blends in logit space
    const b = lateTwapLogitBlend({ probUp: 0.65, twapProbUp: 0.85, secsLeft: 120, ptbExact: true });
    expect(b.blended).toBe(true);
    expect(b.probUp).toBeGreaterThan(0.74);
    expect(b.probUp).toBeLessThan(0.80);
  });
});
