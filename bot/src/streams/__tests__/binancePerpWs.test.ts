import { describe, test, expect, beforeEach } from 'vitest';
import {
  buildBinancePerpWsUrl,
  ingestBinancePerpMessage,
  getPerpSnapshot,
  _resetForTest,
} from '../binancePerpWs.ts';

describe('binancePerpWs', () => {
  beforeEach(() => {
    _resetForTest();
  });

  test('builds combined fstream bookTicker + aggTrade URL per asset', () => {
    expect(buildBinancePerpWsUrl('btcusdt')).toBe('wss://fstream.binance.com/stream?streams=btcusdt@bookTicker/btcusdt@aggTrade');
    expect(buildBinancePerpWsUrl('ETHUSDT')).toBe('wss://fstream.binance.com/stream?streams=ethusdt@bookTicker/ethusdt@aggTrade');
    expect(buildBinancePerpWsUrl('solusdt')).toBe('wss://fstream.binance.com/stream?streams=solusdt@bookTicker/solusdt@aggTrade');
  });

  test('parses bookTicker mid/bid/ask and accumulates rolling 1s signed taker flow', () => {
    const t0 = 1_790_000_000_000;
    ingestBinancePerpMessage(JSON.stringify({
      stream: 'btcusdt@bookTicker',
      data: { e: 'bookTicker', b: '95000.10', a: '95000.30' },
    }), t0);

    // Taker BUY (m: false): +$95,000
    ingestBinancePerpMessage(JSON.stringify({
      stream: 'btcusdt@aggTrade',
      data: { e: 'aggTrade', p: '95000.00', q: '1.0', m: false },
    }), t0 + 100);

    // Taker SELL (m: true): -$23,750
    ingestBinancePerpMessage(JSON.stringify({
      stream: 'btcusdt@aggTrade',
      data: { e: 'aggTrade', p: '95000.00', q: '0.25', m: true },
    }), t0 + 500);

    const s1 = getPerpSnapshot(t0 + 600);
    expect(s1.bid).toBeCloseTo(95000.10, 4);
    expect(s1.ask).toBeCloseTo(95000.30, 4);
    expect(s1.price).toBeCloseTo(95000.20, 4);
    expect(s1.flowUsd1s).toBeCloseTo(71250, 2);

    // Advance past first trade (>1000ms after t0+100), only the -$23,750 sell stays in window
    const s2 = getPerpSnapshot(t0 + 1200);
    expect(s2.flowUsd1s).toBeCloseTo(-23750, 2);

    // Advance past all trades -> flow decays cleanly to 0 while quote stays fresh
    const s3 = getPerpSnapshot(t0 + 2000);
    expect(s3.price).toBeCloseTo(95000.20, 4);
    expect(s3.flowUsd1s).toBe(0);
  });

  test('returns nulls when quote goes stale (>15s) and ignores malformed frames', () => {
    const t0 = 1_790_000_000_000;
    expect(() => ingestBinancePerpMessage('{not-json', t0)).not.toThrow();
    expect(getPerpSnapshot(t0).price).toBeNull();

    ingestBinancePerpMessage(JSON.stringify({
      stream: 'btcusdt@bookTicker',
      data: { e: 'bookTicker', b: '90000.00', a: '90000.20' },
    }), t0);
    expect(getPerpSnapshot(t0 + 10_000).price).toBeCloseTo(90000.10, 4);
    expect(getPerpSnapshot(t0 + 15_001)).toEqual({
      price: null,
      bid: null,
      ask: null,
      flowUsd1s: null,
      updatedAt: t0,
    });
  });
});
