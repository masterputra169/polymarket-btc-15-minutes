/**
 * Settlement P&L math, shared by the live settlement path and the fallback
 * verifier: the verifier must reproduce exactly what settlement wrote, or a
 * "correction" would introduce cent-level drift on every confirmed row.
 *
 * Fee model (CLOB V2, docs.polymarket.com/trading/fees): shares × 0.05 × p × (1−p),
 * charged to the taker at match on every fill — so a loss costs the fee too.
 */
import { describe, test, expect } from 'vitest';
import { computeSettlementPnl, estimatedMakerRebate, fillCashNotional, sellFillFee, takerFee } from '../settlementMath.ts';

describe('takerFee', () => {
  test('shares × 0.05 × p × (1 − p), rounded to 0.00001', () => {
    expect(takerFee(100, 0.6)).toBe(1.2);
    // 2 × 0.05 × 0.605 × 0.395 = 0.0238975 → 0.0239
    expect(takerFee(2, 0.605)).toBe(0.0239);
  });
  test('2c a share when the price is unusable; nothing for no shares', () => {
    expect(takerFee(10, null)).toBe(0.2);
    expect(takerFee(0, 0.5)).toBe(0);
  });
});

describe('fillCashNotional', () => {
  test('gross price×size gets the taker fee once; a reported usdc is not charged again', () => {
    // 10 × 0.60 = 6; fee = 10 × 0.05 × 0.6 × 0.4 = 0.12
    expect(fillCashNotional({ side: 'BUY', size: 10, price: 0.6 })).toBe(6.12);
    expect(fillCashNotional({ side: 'SELL', size: 10, price: 0.6 })).toBe(5.88);
    expect(fillCashNotional({ side: 'BUY', size: 10, price: 0.6, usdc: 6 })).toBe(6);
    expect(fillCashNotional({ side: 'BUY', size: 10, price: 0.6, usdc: 6.12 })).toBe(6.12);
    expect(fillCashNotional({ side: 'SELL', size: 10, price: 0.6, usdc: 5.88 })).toBe(5.88);
  });
  test('makers pay nothing', () => {
    expect(fillCashNotional({ side: 'BUY', size: 10, price: 0.6, traderSide: 'MAKER' })).toBe(6);
    expect(fillCashNotional({ side: 'SELL', size: 10, price: 0.6, traderSide: 'MAKER', usdc: 6 })).toBe(6);
  });
});

describe('sellFillFee', () => {
  test('uses proceeds / shares, and the limit only when the fill is missing', () => {
    // 10 shares for 6 USDC is a 60c match: fee 0.12. The 25c limit would be 0.09375.
    expect(sellFillFee(6, 10, 0.25, 10)).toBe(0.12);
    expect(sellFillFee(4.8, 8, 0.25, 10)).toBe(0.096);
    expect(sellFillFee(2.5, null, 0.25, 10)).toBe(0.09375);
    expect(sellFillFee(null, null, 0.25, 10)).toBe(0.09375);
    expect(sellFillFee(0, 10, 0.25, 10)).toBe(0);
  });
});

describe('computeSettlementPnl', () => {
  test('win: payout minus cost minus the entry fee', () => {
    // 2 × 0.05 × 0.605 × 0.395 = 0.0239 -> 2 - 1.21 - 0.0239 = 0.7661 -> 0.77
    expect(computeSettlementPnl({ won: true, size: 2, cost: 1.21, price: 0.605 })).toBe(0.77);
  });

  test('win: 11 shares @ 0.365', () => {
    // 11 × 0.05 × 0.365 × 0.635 = 0.12748 -> 11 - 4.01 - 0.12748 = 6.86252 -> 6.86
    expect(computeSettlementPnl({ won: true, size: 11, cost: 4.01, price: 0.365 })).toBe(6.86);
  });

  test('loss: the cost AND the fee', () => {
    // 2 × 0.05 × 0.625 × 0.375 = 0.02344 -> -1.27344 -> -1.27
    expect(computeSettlementPnl({ won: false, size: 2, cost: 1.25, price: 0.625 })).toBe(-1.27);
  });

  test('falls back to 2c a share when the entry price is unusable', () => {
    expect(computeSettlementPnl({ won: true, size: 10, cost: 6, price: null })).toBe(3.8);
    expect(computeSettlementPnl({ won: false, size: 10, cost: 6, price: null })).toBe(-6.2);
  });

  test('makers pay no entry fee', () => {
    // 5 shares @ 0.54: win = 5 - 2.70 = 2.30 (no 0.05·p·(1-p) fee)
    expect(computeSettlementPnl({ won: true, size: 5, cost: 2.70, price: 0.54, isMaker: true })).toBe(2.3);
    expect(computeSettlementPnl({ won: false, size: 5, cost: 2.70, price: 0.54, isMaker: true })).toBe(-2.7);
  });
});

describe('estimatedMakerRebate', () => {
  test('models 20% crypto rebate share of fee-equivalent and zeroes invalid inputs', () => {
    // 100 * 0.05 * 0.5 * 0.5 = 1.25 fee-equivalent * 0.20 = 0.25
    expect(estimatedMakerRebate(100, 0.5)).toBe(0.25);
    // 100 * 0.05 * 0.6 * 0.4 = 1.20 * 0.20 = 0.24
    expect(estimatedMakerRebate(100, 0.6)).toBe(0.24);
    expect(estimatedMakerRebate(0, 0.5)).toBe(0);
    expect(estimatedMakerRebate(10, null)).toBe(0);
  });
});
