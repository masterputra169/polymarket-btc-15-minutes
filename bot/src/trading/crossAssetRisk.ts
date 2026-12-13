/**
 * Cross-Asset Correlation Risk Budget & Baker-McHale (2013) Kelly Shrinkage.
 *
 * References:
 *  - Baker & McHale (2013), "Optimal Betting Under Parameter Uncertainty: Improving the Kelly Criterion",
 *    Decision Analysis 10(3): optimal Kelly shrinks by mu^2 / (mu^2 + sigma_p^2).
 *  - Multi-asset Markowitz / Kelly portfolio control (Sigma^-1 * mu): empirical 15m settlement
 *    alignment is r = 0.673 (BTC-ETH) and r = 0.599 (BTC-SOL); concurrent same-direction entries
 *    across 3 correlated bots create ~2.3x variance and 3x single-window wipeouts.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface CorrelatedEntry {
  asset: string;
  side: 'UP' | 'DOWN';
  windowTs: number;
  updatedAt: number;
}

export interface CorrelatedGuardResult {
  allow: boolean;
  sizeMult: number;
  sameSideCount: number;
  peers: string[];
  reason: string | null;
}

const STALE_ENTRY_MS = 16 * 60_000;

/**
 * Baker & McHale (2013) parameter-uncertainty Kelly shrinkage factor in [0, 1].
 * Shrinks thin-edge bets heavily while preserving conviction on wide edges.
 */
export function bakerMcHaleShrink(edge: number, sigmaP = 0.06): number {
  if (!Number.isFinite(edge) || edge <= 0) return 0;
  const s = Number.isFinite(sigmaP) && sigmaP > 0 ? sigmaP : 0.06;
  const mu2 = edge * edge;
  return mu2 / (mu2 + s * s);
}

/** Extract trailing 15m window Unix timestamp from slug (e.g. btc-updown-15m-1797058800). */
export function extractWindowTs(marketSlug: string | null | undefined): number | null {
  if (!marketSlug || typeof marketSlug !== 'string') return null;
  const m = marketSlug.match(/-(\d{9,12})$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function resolveStateFile(override?: string | null): string | null {
  const f = override !== undefined ? override : process.env.CROSS_ASSET_STATE_FILE;
  if (!f || !f.trim()) return null;
  return f.trim();
}

function readEntriesSafe(filePath: string, nowMs: number): CorrelatedEntry[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list: unknown[] = Array.isArray(raw?.entries) ? raw.entries : [];
    return list.filter((e): e is CorrelatedEntry => {
      if (!e || typeof e !== 'object') return false;
      const r = e as Record<string, unknown>;
      return (
        typeof r.asset === 'string' &&
        (r.side === 'UP' || r.side === 'DOWN') &&
        typeof r.windowTs === 'number' &&
        typeof r.updatedAt === 'number' &&
        nowMs - r.updatedAt <= STALE_ENTRY_MS
      );
    });
  } catch {
    return [];
  }
}

function writeEntriesSafe(filePath: string, entries: CorrelatedEntry[]): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ entries }), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Total/non-throwing: never crash the trading loop on cross-asset state I/O
  }
}

/** Record an active/filled entry for `asset` in the shared cross-asset window file. */
export function recordCorrelatedEntry(opts: {
  asset: string;
  marketSlug: string | null | undefined;
  side: 'UP' | 'DOWN';
  stateFile?: string | null;
  nowMs?: number;
}): void {
  const filePath = resolveStateFile(opts.stateFile);
  const windowTs = extractWindowTs(opts.marketSlug);
  if (!filePath || windowTs == null) return;
  const nowMs = opts.nowMs ?? Date.now();
  const asset = opts.asset.toUpperCase();
  const existing = readEntriesSafe(filePath, nowMs).filter(
    (e) => !(e.asset === asset && e.windowTs === windowTs),
  );
  existing.push({ asset, side: opts.side, windowTs, updatedAt: nowMs });
  writeEntriesSafe(filePath, existing);
}

/** Clear an entry for `asset` (e.g. on limit cancel without fill). */
export function clearCorrelatedEntry(opts: {
  asset: string;
  marketSlug: string | null | undefined;
  stateFile?: string | null;
  nowMs?: number;
}): void {
  const filePath = resolveStateFile(opts.stateFile);
  const windowTs = extractWindowTs(opts.marketSlug);
  if (!filePath || windowTs == null) return;
  const nowMs = opts.nowMs ?? Date.now();
  const asset = opts.asset.toUpperCase();
  const existing = readEntriesSafe(filePath, nowMs);
  const filtered = existing.filter((e) => !(e.asset === asset && e.windowTs === windowTs));
  if (filtered.length !== existing.length) {
    writeEntriesSafe(filePath, filtered);
  }
}

/**
 * Evaluate correlated same-window exposure before opening a new directional position.
 *
 * - 0 peers in same direction: allow 1.0x.
 * - 1 peer in same direction:
 *     - Dynamic sizing: allow at 0.55x.
 *     - Fixed 5-share floor (cannot shrink shares): require mlConfidence >= 0.60 & netEdge >= 0.11.
 * - 2+ peers in same direction:
 *     - Block 3rd simultaneous correlated entry unless exceptional (mlConfidence >= 0.78 & netEdge >= 0.14),
 *       eliminating 3x single-window wipeouts.
 */
export function checkCorrelatedWindowGuard(opts: {
  asset: string;
  marketSlug: string | null | undefined;
  side: 'UP' | 'DOWN';
  mlConfidence?: number | null;
  netEdge?: number | null;
  fixedShares?: number;
  stateFile?: string | null;
  nowMs?: number;
}): CorrelatedGuardResult {
  const filePath = resolveStateFile(opts.stateFile);
  const windowTs = extractWindowTs(opts.marketSlug);
  if (!filePath || windowTs == null) {
    return { allow: true, sizeMult: 1.0, sameSideCount: 0, peers: [], reason: null };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const asset = opts.asset.toUpperCase();
  const peers = readEntriesSafe(filePath, nowMs)
    .filter((e) => e.windowTs === windowTs && e.side === opts.side && e.asset !== asset)
    .map((e) => e.asset);
  const sameSideCount = peers.length;

  if (sameSideCount === 0) {
    return { allow: true, sizeMult: 1.0, sameSideCount: 0, peers: [], reason: null };
  }

  const conf = opts.mlConfidence ?? 0;
  const edge = opts.netEdge ?? 0;

  if (sameSideCount >= 2) {
    if (conf >= 0.78 && edge >= 0.14) {
      return { allow: true, sizeMult: 0.35, sameSideCount, peers, reason: null };
    }
    return {
      allow: false,
      sizeMult: 0,
      sameSideCount,
      peers,
      reason: `correlated_window_cap_3x (${peers.join('+')} already ${opts.side}; need ML>=78% & edge>=14%)`,
    };
  }

  // sameSideCount === 1
  if ((opts.fixedShares ?? 0) > 0 && (conf < 0.60 || edge < 0.11)) {
    return {
      allow: false,
      sizeMult: 0,
      sameSideCount,
      peers,
      reason: `correlated_2nd_entry_weak (${peers[0]} already ${opts.side}; fixed-share requires ML>=60% & edge>=11%, got ML=${(conf * 100).toFixed(0)}% edge=${(edge * 100).toFixed(1)}%)`,
    };
  }

  return { allow: true, sizeMult: 0.55, sameSideCount, peers, reason: null };
}
