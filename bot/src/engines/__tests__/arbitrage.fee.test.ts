/**
 * Arbitrage is two taker buys, and CLOB V2 charges each leg 0.05 × p × (1 − p) a
 * share at match — about 2.5c a pair near 50/50. An arb that clears the fee on
 * one leg's profit only (the pre-2026-09-26 model) can lose money for real.
 */
import { describe, test, expect } from 'vitest';
import { detectArbitrage } from '../arbitrage.ts';

const book = (bestAsk: number) => ({ bestAsk, spread: 0.01 });

describe('detectArbitrage — taker fee on both legs', () => {
  test('asks summing to 0.98 are not an arb: 2c gross, 2.5c of fees', () => {
    const r = detectArbitrage({ orderbookUp: book(0.49), orderbookDown: book(0.49), marketUp: 0.49, marketDown: 0.49 });
    // 0.05 × (0.49 × 0.51 + 0.49 × 0.51) = 0.02499
    expect(r.netProfit).toBeCloseTo(0.02 - 0.025, 4);
    expect(r.found).toBe(false);
  });

  test('asks summing to 0.92 are: 8c gross less 2.48c of fees', () => {
    const r = detectArbitrage({ orderbookUp: book(0.45), orderbookDown: book(0.47), marketUp: 0.45, marketDown: 0.47 });
    // 0.05 × (0.45 × 0.55 + 0.47 × 0.53) = 0.02483
    expect(r.netProfit).toBeCloseTo(0.08 - 0.0248, 4);
    expect(r.found).toBe(true);
  });
});
