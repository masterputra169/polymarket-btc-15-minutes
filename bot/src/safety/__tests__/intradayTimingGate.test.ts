import { describe, expect, test } from 'vitest';
import {
  evaluateIntradayTimingGate,
  isNearFundingWindowUtc,
  readIntradayTimingConfigFromEnv,
} from '../intradayTimingGate.ts';

function slugAtUtc(isoUtc: string): string {
  const sec = Math.floor(Date.parse(isoUtc) / 1000);
  return `btc-updown-15m-${sec}`;
}

describe('Gate 22 — Intraday Periodicity, Funding Blackout & Mid-Vol Gate', () => {
  test('all rules default OFF when env vars are unset', () => {
    const cfg = readIntradayTimingConfigFromEnv({});
    expect(cfg).toEqual({
      allowedHoursUtc: [],
      blockedHoursUtc: [],
      skipTopOfHour: false,
      fundingBlackoutEnabled: false,
      midVolNormMin: 0,
      midVolNormMax: 0,
    });
    expect(
      evaluateIntradayTimingGate({
        marketSlug: slugAtUtc('2026-12-13T04:00:00Z'),
        realizedVolPct: 0.0001,
        config: cfg,
      }),
    ).toEqual([]);
  });

  test('Golden Hours whitelist allows 00-04 & 12-20 UTC (07-11 & 19-03 WIB) and blocks Dead Zone 04-08 UTC', () => {
    const cfg = readIntradayTimingConfigFromEnv({
      ALLOWED_HOURS_UTC: '0,1,2,3,12,13,14,15,16,17,18,19',
    });
    // 17:15 UTC = 00:15 WIB -> inside Golden Hours
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:15:00Z'), config: cfg })).toEqual([]);
    // 06:30 UTC = 13:30 WIB -> Dead Zone -> blocked
    const dead = evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T06:30:00Z'), config: cfg });
    expect(dead.length).toBe(1);
    expect(dead[0]).toContain('Golden hours gate: UTC 06:00 (13:00 WIB)');
  });

  test('SKIP_TOP_OF_HOUR blocks :00 slot only (Kim & Hansen arXiv:2607.09426)', () => {
    const cfg = readIntradayTimingConfigFromEnv({ SKIP_TOP_OF_HOUR: 'true' });
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:00:00Z'), config: cfg })[0]).toContain(
      'Top-of-hour (:00)',
    );
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:15:00Z'), config: cfg })).toEqual([]);
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:30:00Z'), config: cfg })).toEqual([]);
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:45:00Z'), config: cfg })).toEqual([]);
  });

  test('FUNDING_BLACKOUT_ENABLED blocks ±30m around 00:00, 08:00, 16:00 UTC', () => {
    expect(isNearFundingWindowUtc(23, 30)).toBe(true);
    expect(isNearFundingWindowUtc(23, 45)).toBe(true);
    expect(isNearFundingWindowUtc(0, 0)).toBe(true);
    expect(isNearFundingWindowUtc(0, 15)).toBe(true);
    expect(isNearFundingWindowUtc(0, 30)).toBe(false);
    expect(isNearFundingWindowUtc(7, 45)).toBe(true);
    expect(isNearFundingWindowUtc(8, 15)).toBe(true);
    expect(isNearFundingWindowUtc(15, 30)).toBe(true);
    expect(isNearFundingWindowUtc(16, 0)).toBe(true);
    expect(isNearFundingWindowUtc(17, 15)).toBe(false);

    const cfg = readIntradayTimingConfigFromEnv({ FUNDING_BLACKOUT_ENABLED: 'true' });
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T15:45:00Z'), config: cfg })[0]).toContain(
      'Funding blackout: 15:45 UTC (22:45 WIB)',
    );
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T16:30:00Z'), config: cfg })).toEqual([]);
  });

  test('Mid-Volatility band compares realizedVolPct / 0.5 against [MID_VOL_NORM_MIN, MID_VOL_NORM_MAX]', () => {
    const cfg = readIntradayTimingConfigFromEnv({
      MID_VOL_NORM_MIN: '0.0015',
      MID_VOL_NORM_MAX: '0.0035',
    });
    // realizedVolPct = 0.0012 -> rvNorm = 0.0024 (inside [0.0015, 0.0035])
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:15:00Z'), realizedVolPct: 0.0012, config: cfg })).toEqual([]);
    // realizedVolPct = 0.0005 -> rvNorm = 0.0010 < 0.0015 -> blocked
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:15:00Z'), realizedVolPct: 0.0005, config: cfg })[0]).toContain(
      'Low-vol regime',
    );
    // realizedVolPct = 0.0025 -> rvNorm = 0.0050 > 0.0035 -> blocked
    expect(evaluateIntradayTimingGate({ marketSlug: slugAtUtc('2026-12-13T17:15:00Z'), realizedVolPct: 0.0025, config: cfg })[0]).toContain(
      'High-vol whipsaw regime',
    );
  });
});
