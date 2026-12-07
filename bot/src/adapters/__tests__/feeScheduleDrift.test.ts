import { describe, test, expect, beforeEach, vi } from 'vitest';
import { POLY_TAKER_FEE_RATE } from '../../../../src/config.ts';
import { checkGammaFeeScheduleDrift, _resetFeeDriftWarnForTest } from '../dataFetcher.ts';

describe('checkGammaFeeScheduleDrift', () => {
  beforeEach(() => {
    _resetFeeDriftWarnForTest();
  });

  test('returns live rate with no warning when feeSchedule.rate matches POLY_TAKER_FEE_RATE', () => {
    const warn = vi.fn();
    const rate = checkGammaFeeScheduleDrift({
      slug: 'btc-updown-15m-1796655600',
      feesEnabled: true,
      feeType: 'crypto_btc_5m_15m_fees',
      feeSchedule: { rate: POLY_TAKER_FEE_RATE, exponent: 1, takerOnly: true, rebateRate: 0.2 },
    }, warn);
    expect(rate).toBe(POLY_TAKER_FEE_RATE);
    expect(warn).not.toHaveBeenCalled();
  });

  test('warns once per slug:rate when live rate diverges and warns again on new slug or rate', () => {
    const warn = vi.fn();
    const drifted = {
      slug: 'btc-updown-15m-1796655600',
      feesEnabled: true,
      feeType: 'crypto_btc_5m_15m_fees',
      feeSchedule: { rate: 0.07 },
    };
    expect(checkGammaFeeScheduleDrift(drifted, warn)).toBe(0.07);
    expect(checkGammaFeeScheduleDrift(drifted, warn)).toBe(0.07);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('live rate=0.07');

    checkGammaFeeScheduleDrift({ ...drifted, slug: 'btc-updown-15m-1796656500' }, warn);
    checkGammaFeeScheduleDrift({ ...drifted, slug: 'btc-updown-15m-1796656500', feeSchedule: { rate: 0.04 } }, warn);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  test('returns null without warning when fees are disabled or rate is missing', () => {
    const warn = vi.fn();
    expect(checkGammaFeeScheduleDrift({ slug: 's', feesEnabled: false, feeSchedule: { rate: 0.05 } }, warn)).toBeNull();
    expect(checkGammaFeeScheduleDrift({ slug: 's', feesEnabled: true }, warn)).toBeNull();
    expect(checkGammaFeeScheduleDrift(null, warn)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});
