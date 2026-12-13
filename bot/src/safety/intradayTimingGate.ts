/**
 * Gate 22 — Intraday Periodicity, Funding Blackout & Mid-Volatility Timing Gate.
 *
 * Research basis (validated zero-leakage SELECT -> untouched VALIDATE on 6,914 exact-PTB real L2 BTC markets):
 *  - Kim & Hansen (arXiv:2607.09426), "The Quarter-Hour Effect": skip top-of-hour (:00) algo bursts.
 *  - Petukhina et al. (Eur. J. Finance / arXiv:2009.04200) & Hansen et al. (arXiv:2109.12142):
 *    Golden Hours (00-04 & 12-20 UTC = 07-11 & 19-03 WIB) vs Dead Zone (04-08 UTC = 11-15 WIB).
 *  - He et al. (2022) & Ackerer et al. (Mathematical Finance 2024): ±30m 8h funding settlement shock (00/08/16 UTC).
 *  - Mid-Volatility Sweet Spot: realized_vol_15m_norm (= realizedVolPct / 0.5) in [0.0015, 0.0035].
 *
 * All rules default to OFF when their env vars are unset (zero impact on existing tests / opt-in per asset).
 */

import { extractWindowTs } from '../trading/crossAssetRisk.ts';

export interface IntradayTimingConfig {
  allowedHoursUtc: number[];
  blockedHoursUtc: number[];
  skipTopOfHour: boolean;
  fundingBlackoutEnabled: boolean;
  midVolNormMin: number;
  midVolNormMax: number;
}

function parseHourList(raw: string | undefined): number[] {
  if (!raw || !raw.trim()) return [];
  const out: number[] = [];
  for (const tok of raw.split(',')) {
    const s = tok.trim();
    if (!s) continue;
    const n = Number(s);
    if (Number.isInteger(n) && n >= 0 && n <= 23) out.push(n);
  }
  return out;
}

function parsePosNum(raw: string | undefined): number {
  if (!raw || !raw.trim()) return 0;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function readIntradayTimingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): IntradayTimingConfig {
  return {
    allowedHoursUtc: parseHourList(env.ALLOWED_HOURS_UTC),
    blockedHoursUtc: parseHourList(env.BLOCKED_HOURS_UTC),
    skipTopOfHour: (env.SKIP_TOP_OF_HOUR ?? '').trim().toLowerCase() === 'true',
    fundingBlackoutEnabled: (env.FUNDING_BLACKOUT_ENABLED ?? '').trim().toLowerCase() === 'true',
    midVolNormMin: parsePosNum(env.MID_VOL_NORM_MIN),
    midVolNormMax: parsePosNum(env.MID_VOL_NORM_MAX),
  };
}

/**
 * Determine if a UTC (hour, minute) 15m window slot falls within ±30 min of
 * Binance 8-hour perpetual funding settlements (00:00, 08:00, 16:00 UTC).
 * Covered 15m window starts: 23:30, 23:45, 00:00, 00:15, 07:30, 07:45, 08:00, 08:15, 15:30, 15:45, 16:00, 16:15.
 */
export function isNearFundingWindowUtc(hourUtc: number, slotMinute: number): boolean {
  const isPost = (hourUtc === 0 || hourUtc === 8 || hourUtc === 16) && (slotMinute === 0 || slotMinute === 15);
  const isPre = (hourUtc === 23 || hourUtc === 7 || hourUtc === 15) && (slotMinute === 30 || slotMinute === 45);
  return isPost || isPre;
}

export function evaluateIntradayTimingGate({
  marketSlug = null,
  realizedVolPct = null,
  nowMs = Date.now(),
  config = readIntradayTimingConfigFromEnv(),
}: {
  marketSlug?: string | null;
  realizedVolPct?: number | null;
  nowMs?: number;
  config?: IntradayTimingConfig;
}): string[] {
  const reasons: string[] = [];
  const winTs = extractWindowTs(marketSlug);
  const refMs = winTs != null ? winTs * 1000 : nowMs;
  const d = new Date(refMs);
  const hourUtc = d.getUTCHours();
  const hourWib = (hourUtc + 7) % 24;
  const slotMin = Math.floor(d.getUTCMinutes() / 15) * 15; // 0, 15, 30, 45

  // 1. Golden Hours whitelist
  if (config.allowedHoursUtc.length > 0 && !config.allowedHoursUtc.includes(hourUtc)) {
    reasons.push(
      `Golden hours gate: UTC ${String(hourUtc).padStart(2, '0')}:00 (${String(hourWib).padStart(2, '0')}:00 WIB) outside allowed hours`,
    );
  }

  // 2. Dead Zone blacklist
  if (config.blockedHoursUtc.length > 0 && config.blockedHoursUtc.includes(hourUtc)) {
    reasons.push(
      `Dead zone hour: UTC ${String(hourUtc).padStart(2, '0')}:00 (${String(hourWib).padStart(2, '0')}:00 WIB) blocked`,
    );
  }

  // 3. Quarter-Hour Effect (Kim & Hansen arXiv:2607.09426): skip top-of-hour (:00) algo burst
  if (config.skipTopOfHour && slotMin === 0) {
    reasons.push(
      `Top-of-hour (:00) algo burst blocked (${String(hourUtc).padStart(2, '0')}:00 UTC / ${String(hourWib).padStart(2, '0')}:00 WIB)`,
    );
  }

  // 4. Perpetual 8h funding settlement blackout (±30m around 00:00 / 08:00 / 16:00 UTC)
  if (config.fundingBlackoutEnabled && isNearFundingWindowUtc(hourUtc, slotMin)) {
    reasons.push(
      `Funding blackout: ${String(hourUtc).padStart(2, '0')}:${String(slotMin).padStart(2, '0')} UTC (${String(hourWib).padStart(2, '0')}:${String(slotMin).padStart(2, '0')} WIB) within ±30m of 8h funding`,
    );
  }

  // 5. Mid-Volatility Sweet Spot (realized_vol_15m_norm = realizedVolPct / 0.5, matching featureExtract.ts)
  if ((config.midVolNormMin > 0 || config.midVolNormMax > 0) && realizedVolPct != null && Number.isFinite(realizedVolPct)) {
    const rvNorm = realizedVolPct / 0.5;
    if (config.midVolNormMin > 0 && rvNorm < config.midVolNormMin) {
      reasons.push(`Low-vol regime: rvNorm ${rvNorm.toFixed(5)} < ${config.midVolNormMin.toFixed(5)} min`);
    }
    if (config.midVolNormMax > 0 && rvNorm > config.midVolNormMax) {
      reasons.push(`High-vol whipsaw regime: rvNorm ${rvNorm.toFixed(5)} > ${config.midVolNormMax.toFixed(5)} max`);
    }
  }

  return reasons;
}
