import { describe, it, expect } from 'vitest';
import { evaluateShockTrigger } from '../shockTrigger.ts';

describe('evaluateShockTrigger', () => {
  it('fires Taker FOK when net edge >= 3c, |shock| >= 4bp, and L1 depth covers full stake', () => {
    // upAsk = 0.55, fee = 0.05 * 0.55 * 0.45 = 0.012375 -> BE = 0.562375
    // probUp = 0.61 -> net edge = 0.047625 >= 0.03; reqShares = 10 / 0.55 = 18.18
    const res = evaluateShockTrigger({
      probUp: 0.61,
      upAsk: 0.55,
      dnAsk: 0.46,
      upAskSize: 25,
      dnAskSize: 25,
      btcRet3sBps: 5.5,
      takerFeeRate: 0.05,
      minEdge: 0.03,
      minShockBps: 4,
      stakeUsd: 10,
    });

    expect(res.fire).toBe(true);
    expect(res.side).toBe('UP');
    expect(res.isUnderdog).toBe(false);
    expect(res.executionMode).toBe('FOK');
    expect(res.edge).toBeCloseTo(0.61 - (0.55 + 0.05 * 0.55 * 0.45), 6);
  });

  it('blocks on thin edge (< 3c) or sub-threshold shock (< 4bp)', () => {
    const thinEdge = evaluateShockTrigger({
      probUp: 0.58,
      upAsk: 0.55,
      dnAsk: 0.46,
      upAskSize: 50,
      dnAskSize: 50,
      btcRet3sBps: 6.0,
      takerFeeRate: 0.05,
      minEdge: 0.03,
      minShockBps: 4,
    });
    expect(thinEdge.fire).toBe(false);
    expect(thinEdge.reason).toBe('edge_below_min');
    expect(thinEdge.executionMode).toBe('FOK');

    const weakShock = evaluateShockTrigger({
      probUp: 0.65,
      upAsk: 0.55,
      dnAsk: 0.46,
      upAskSize: 50,
      dnAskSize: 50,
      btcRet3sBps: 2.5,
      takerFeeRate: 0.05,
      minEdge: 0.03,
      minShockBps: 4,
    });
    expect(weakShock.fire).toBe(false);
    expect(weakShock.reason).toBe('shock_below_threshold');
  });

  it('blocks when L1 ask depth is insufficient for full-fill stake (TRUE L1 depth check)', () => {
    // reqShares = 10 / 0.50 = 20 shares, but only 12 available at L1 ask
    const res = evaluateShockTrigger({
      probUp: 0.58,
      upAsk: 0.50,
      dnAsk: 0.51,
      upAskSize: 12,
      dnAskSize: 50,
      btcRet3sBps: 7.0,
      takerFeeRate: 0.05,
      minEdge: 0.03,
      minShockBps: 4,
      stakeUsd: 10,
    });
    expect(res.fire).toBe(false);
    expect(res.reason).toBe('insufficient_l1_depth');
    expect(res.reqShares).toBeCloseTo(20, 6);
    expect(res.executionMode).toBe('FOK');
  });

  it('supports best-side underdog when stale underdog ask offers >= 3c net edge', () => {
    // Market is slightly DOWN-leaning (probUp = 0.48), but stale UP ask is 0.43:
    // upBe = 0.43 + 0.05 * 0.43 * 0.57 = 0.442255 -> upEdge = 0.037745 >= 0.03!
    // dnAsk = 0.58 -> dnBe = 0.59218 -> dnEdge = 0.52 - 0.59218 < 0
    const res = evaluateShockTrigger({
      probUp: 0.48,
      upAsk: 0.43,
      dnAsk: 0.58,
      upAskSize: 40,
      dnAskSize: 40,
      btcRet3sBps: 6.2,
      takerFeeRate: 0.05,
      minEdge: 0.03,
      minShockBps: 4,
      stakeUsd: 10,
    });
    expect(res.fire).toBe(true);
    expect(res.side).toBe('UP');
    expect(res.isUnderdog).toBe(true);
    expect(res.executionMode).toBe('FOK');
    expect(res.reason).toBe('shock_fok_underdog');
    expect(res.edge).toBeGreaterThanOrEqual(0.03);
  });
});
