export function clamp(x: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, x));
}

export function formatNumber(x: number | null | undefined, digits = 0): string {
  if (x === null || x === undefined || Number.isNaN(x)) return '-';
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(x);
}

export function formatPct(x: number | null | undefined, digits = 2): string {
  if (x === null || x === undefined || Number.isNaN(x)) return '-';
  return `${(x * 100).toFixed(digits)}%`;
}

export function formatProbPct(p: unknown, digits = 0): string {
  if (p === null || p === undefined || !Number.isFinite(Number(p))) return '-';
  return `${(Number(p) * 100).toFixed(digits)}%`;
}

export interface CandleWindowTiming {
  startMs: number;
  endMs: number;
  elapsedMs: number;
  remainingMs: number;
  elapsedMinutes: number;
  remainingMinutes: number;
}

export function getCandleWindowTiming(windowMinutes: number): CandleWindowTiming {
  const nowMs = Date.now();
  const windowMs = windowMinutes * 60_000;
  const startMs = Math.floor(nowMs / windowMs) * windowMs;
  const endMs = startMs + windowMs;
  const elapsedMs = nowMs - startMs;
  const remainingMs = endMs - nowMs;
  return {
    startMs,
    endMs,
    elapsedMs,
    remainingMs,
    elapsedMinutes: elapsedMs / 60_000,
    remainingMinutes: remainingMs / 60_000,
  };
}

export function fmtTimeLeft(mins: number): string {
  const totalSeconds = Math.max(0, Math.floor(mins * 60));
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtEtTime(now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(now);
  } catch {
    return '-';
  }
}

// Audit M fix: configurable session boundaries (UTC hours) — no longer hardcoded.
// Standard BTC trading sessions match traditional financial market hours.
export interface SessionHours {
  asia: [number, number];
  europe: [number, number];
  us: [number, number];
}

export type BtcSession =
  | 'Europe/US Overlap'
  | 'Asia/Europe Overlap'
  | 'Asia'
  | 'Europe'
  | 'US'
  | 'Off-hours';

export type MlSessionName = 'EU/US Overlap' | 'Asia' | 'Europe' | 'US' | 'Off-hours';

export const DEFAULT_SESSION_HOURS: SessionHours = {
  asia: [0, 8],       // Tokyo/Hong Kong/Singapore
  europe: [7, 16],    // London/Frankfurt
  us: [13, 22],       // New York/Chicago
};

export function getBtcSession(now = new Date(), hours: SessionHours = DEFAULT_SESSION_HOURS): BtcSession {
  const h = now.getUTCHours();
  const inAsia = h >= hours.asia[0] && h < hours.asia[1];
  const inEurope = h >= hours.europe[0] && h < hours.europe[1];
  const inUs = h >= hours.us[0] && h < hours.us[1];

  if (inEurope && inUs) return 'Europe/US Overlap';
  if (inAsia && inEurope) return 'Asia/Europe Overlap';
  if (inAsia) return 'Asia';
  if (inEurope) return 'Europe';
  if (inUs) return 'US';
  return 'Off-hours';
}

export function formatSignedDelta(delta: number | null | undefined, base: number | null | undefined): string {
  if (delta === null || base === null || base === 0) return '-';
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const pct = (Math.abs(delta) / Math.abs(base)) * 100;
  return `${sign}$${Math.abs(delta).toFixed(2)} (${sign}${pct.toFixed(2)}%)`;
}

export type DirectionNarrative = 'LONG' | 'SHORT' | 'NEUTRAL';

export function narrativeFromSign(x: unknown): DirectionNarrative {
  if (x === null || x === undefined || !Number.isFinite(Number(x)) || Number(x) === 0) return 'NEUTRAL';
  return Number(x) > 0 ? 'LONG' : 'SHORT';
}

export function narrativeFromRsi(rsi: unknown): DirectionNarrative {
  if (rsi === null || rsi === undefined || !Number.isFinite(Number(rsi))) return 'NEUTRAL';
  const v = Number(rsi);
  if (v >= 55) return 'LONG';
  if (v <= 45) return 'SHORT';
  return 'NEUTRAL';
}

export function narrativeFromSlope(slope: unknown): DirectionNarrative {
  if (slope === null || slope === undefined || !Number.isFinite(Number(slope)) || Number(slope) === 0) return 'NEUTRAL';
  return Number(slope) > 0 ? 'LONG' : 'SHORT';
}

export function getSessionName(now = new Date(), hours: SessionHours = DEFAULT_SESSION_HOURS): MlSessionName {
  // Audit M fix: unified with getBtcSession — single source of truth for session boundaries.
  const session = getBtcSession(now, hours);
  if (session === 'Europe/US Overlap') return 'EU/US Overlap';
  if (session === 'Asia/Europe Overlap') return 'Asia';  // backward compat with ML training data
  return session;
}

/**
 * Shallow-compare two flat objects.
 * Returns true if any top-level primitive value changed.
 * Object values are compared by reference (skipped if same ref).
 */
export function shallowChanged(
  prev: Record<string, any> | null | undefined,
  next: Record<string, any>
): boolean {
  if (prev === null || prev === undefined) return true;
  const nextKeys = Object.keys(next);
  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i];
    const pv = prev[k];
    const nv = next[k];
    if (pv !== nv) {
      // M1: For plain objects (1 level deep), compare their own keys before declaring changed.
      // This prevents re-renders from new object references when content is identical
      // (e.g. regimeInfo, edge, rec, ml all recreated each poll but often same values).
      if (pv && nv && typeof pv === 'object' && typeof nv === 'object'
          && !Array.isArray(pv) && !Array.isArray(nv)) {
        const pvKeys = Object.keys(pv);
        const nvKeys = Object.keys(nv);
        if (pvKeys.length === nvKeys.length) {
          let objSame = true;
          for (let j = 0; j < nvKeys.length; j++) {
            if (pv[nvKeys[j]] !== nv[nvKeys[j]]) { objSame = false; break; }
          }
          if (objSame) continue; // Objects are content-equal — skip
        }
      }
      return true;
    }
  }
  // Check for removed keys (prev has keys that next doesn't)
  const prevKeys = Object.keys(prev);
  if (prevKeys.length !== nextKeys.length) return true;
  return false;
}

function toNumber(x: unknown): number | null {
  if (x === null || x === undefined || typeof x === 'boolean') return null;
  if (typeof x === 'string' && x.trim() === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/**
 * Best `depth` `[price, size]` levels of one side of a CLOB book, sorted best-first
 * (bids descending, asks ascending). Reused for depth summation and L2 VWAP slippage checks.
 */
function topLevels(levels: unknown, side: 'bid' | 'ask', depth = 5): Array<[number, number]> {
  if (!Array.isArray(levels) || depth <= 0) return [];
  const parsed: Array<[number, number]> = [];
  for (const lvl of levels as Array<{ price?: unknown; size?: unknown }>) {
    const p = toNumber(lvl?.price);
    const s = toNumber(lvl?.size);
    if (p === null || s === null || s <= 0) continue;
    parsed.push([p, s]);
  }
  parsed.sort((a, b) => (side === 'bid' ? b[0] - a[0] : a[0] - b[0]));
  return parsed.slice(0, depth);
}

/**
 * Shares resting on the best `depth` levels of one side of a CLOB book.
 *
 * Polymarket sends both sides worst-first (bids ascending, asks descending),
 * so the first `depth` entries are the 1-5c bids and 95-99c asks. Summing them
 * as-is — what this replaced (found 2026-09-24 from raw frames) — reported deep
 * liquidity far from the market, and the dry-run FOK check almost never
 * rejected. Levels are ordered best-first here, whatever order they arrive in.
 */
function depthNearTop(levels: unknown, side: 'bid' | 'ask', depth = 5): number {
  let liq = 0;
  for (const [, size] of topLevels(levels, side, depth)) liq += size;
  return liq;
}

export { toNumber, topLevels, depthNearTop };

/**
 * ═══ Parse "Price to Beat" from Polymarket market data ═══
 * 
 * Strategy (in priority order):
 * 1. Parse from market question/description (e.g. "$66,500.00")
 * 2. Use market's custom fields (startPrice, referencePrice, etc.)
 * 3. Fall back to klines open price at market start time
 */
// BTC sanity range for PTB validation — prevents wrong parse if format changes
const PTB_MIN_BTC = 10_000;   // BTC unlikely below $10K
const PTB_MAX_BTC = 500_000;  // BTC unlikely above $500K (adjust if needed)

export function parsePriceToBeat(text: unknown): number | null {
  if (!text || typeof text !== 'string') return null;

  // Match dollar amounts like $66,500.00 or $100,000 or $67123.45
  const matches = text.match(/\$[\d,]+(?:\.\d+)?/g);
  if (!matches || matches.length === 0) return null;

  // Iterate all matches — "go up by $1 from $84,500" must skip the $1 and find $84,500
  for (const m of matches) {
    const num = Number(m.replace(/[$,]/g, ''));
    if (Number.isFinite(num) && num >= PTB_MIN_BTC && num <= PTB_MAX_BTC) return num;
  }
  return null;
}

/**
 * Extract Price to Beat from Polymarket market object.
 * Tries multiple fields and strategies.
 */
interface PriceToBeatMarket {
  question?: unknown;
  title?: unknown;
  description?: unknown;
  startPrice?: unknown;
  referencePrice?: unknown;
  strikePrice?: unknown;
  openPrice?: unknown;
  priceToBeat?: unknown;
  targetPrice?: unknown;
  slug?: unknown;
  groupItemTitle?: unknown;
  eventStartTime?: unknown;
  startTime?: unknown;
  startDate?: unknown;
}

interface PriceToBeatCandle {
  openTime: number;
  open: number;
}

export function extractPriceToBeat(
  market: PriceToBeatMarket | null | undefined,
  klines?: PriceToBeatCandle[] | null
): number | null {
  if (!market) return null;

  // 1. Try parsing from question text
  const fromQuestion = parsePriceToBeat(market.question);
  if (fromQuestion !== null) return fromQuestion;

  // 2. Try parsing from title
  const fromTitle = parsePriceToBeat(market.title);
  if (fromTitle !== null) return fromTitle;

  // 3. Try parsing from description
  const fromDesc = parsePriceToBeat(market.description);
  if (fromDesc !== null) return fromDesc;

  // 4. Try dedicated fields that Polymarket might use
  const directFields = [
    market.startPrice,
    market.referencePrice,
    market.strikePrice,
    market.openPrice,
    market.priceToBeat,
    market.targetPrice,
  ];
  for (const val of directFields) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= PTB_MIN_BTC && n <= PTB_MAX_BTC) return n;
  }

  // 5. Try parsing from any string field that contains a BTC-like price
  // parsePriceToBeat already applies BTC range check
  const allStrFields = [market.slug, market.groupItemTitle];
  for (const field of allStrFields) {
    const parsed = parsePriceToBeat(String(field ?? ''));
    if (parsed !== null) return parsed;
  }

  // 6. Fall back to klines: find the candle at market start time, use its open price
  const startTime = market.eventStartTime ?? market.startTime ?? market.startDate;
  if (
    (typeof startTime === 'string' || typeof startTime === 'number' || startTime instanceof Date) &&
    Array.isArray(klines) &&
    klines.length > 0
  ) {
    const startMs = new Date(startTime).getTime();
    if (Number.isFinite(startMs)) {
      // Find closest 1-min candle to market start
      let best: PriceToBeatCandle | null = null;
      let bestDiff = Infinity;
      for (const c of klines) {
        const diff = Math.abs(c.openTime - startMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = c;
        }
      }
      // Only use if within 2 minutes of start time + BTC range check
      if (best && bestDiff < 120_000 && best.open >= PTB_MIN_BTC && best.open <= PTB_MAX_BTC) {
        return best.open;
      }
    }
  }

  return null;
}
