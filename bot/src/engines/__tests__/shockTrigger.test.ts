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

  it('enforces asymmetric favoriteMinEdge (5c) and 60c max ask cap while keeping 3c underdog floor', () => {
    // Favorite @ 55c with 4.2% edge (< 5c favoriteMinEdge) -> blocked
    const favThin = evaluateShockTrigger({
      probUp: 0.605,
      upAsk: 0.55,
      dnAsk: 0.46,
      upAskSize: 40,
      dnAskSize: 40,
      btcRet3sBps: 5.5,
      priceMax: 0.60,
      minEdge: 0.03,
      favoriteMinEdge: 0.05,
    });
    expect(favThin.fire).toBe(false);
    expect(favThin.reason).toBe('edge_below_min');

    // Favorite @ 55c with 5.8% edge (>= 5c) -> fires
    const favStrong = evaluateShockTrigger({
      probUp: 0.62,
      upAsk: 0.55,
      dnAsk: 0.46,
      upAskSize: 40,
      dnAskSize: 40,
      btcRet3sBps: 5.5,
      priceMax: 0.60,
      minEdge: 0.03,
      favoriteMinEdge: 0.05,
    });
    expect(favStrong.fire).toBe(true);
    expect(favStrong.reason).toBe('shock_fok_favorite');

    // Underdog @ 43c with 3.8% edge (>= 3c) -> still fires with favoriteMinEdge=5c
    const undOk = evaluateShockTrigger({
      probUp: 0.48,
      upAsk: 0.43,
      dnAsk: 0.58,
      upAskSize: 40,
      dnAskSize: 40,
      btcRet3sBps: 5.5,
      priceMax: 0.60,
      minEdge: 0.03,
      favoriteMinEdge: 0.05,
    });
    expect(undOk.fire).toBe(true);
    expect(undOk.reason).toBe('shock_fok_underdog');

    // Expensive favorite @ 65c (> 60c cap) -> blocked even with huge edge
    const tooExpensive = evaluateShockTrigger({
      probUp: 0.78,
      upAsk: 0.65,
      dnAsk: 0.36,
      upAskSize: 40,
      dnAskSize: 40,
      btcRet3sBps: 6.0,
      priceMax: 0.60,
      minEdge: 0.03,
      favoriteMinEdge: 0.05,
    });
    expect(tooExpensive.fire).toBe(false);
    expect(tooExpensive.side).toBe('DOWN'); // only DN ask 36c is <= 60c, and its edge is negative
    expect(tooExpensive.reason).toBe('edge_below_min');

    // Lottery underdog @ 25c (< 30c priceMin floor) -> blocked even with >=3c edge
    const tooCheap = evaluateShockTrigger({
      probUp: 0.31,
      upAsk: 0.25,
      dnAsk: 0.76,
      upAskSize: 80,
      dnAskSize: 80,
      btcRet3sBps: 5.5,
      priceMin: 0.30,
      priceMax: 0.60,
      minEdge: 0.03,
      favoriteMinEdge: 0.05,
    });
    expect(tooCheap.fire).toBe(false);
    expect(tooCheap.reason).toBe('ask_out_of_bounds');
  });
});
