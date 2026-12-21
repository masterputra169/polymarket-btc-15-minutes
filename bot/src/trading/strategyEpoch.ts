/**
 * Strategy Epoch Auto-Archiver
 *
 * Tracks a deterministic SHA-256 fingerprint of all strategy-defining settings
 * (active ML model ID, per-model profile overrides, and strategy/filter/sizing
 * environment flags — explicitly excluding secrets, ports, tokens, and log levels).
 *
 * When a strategy, setting, or config changes in DRY_RUN mode:
 *   1. Archives the previous session's trade_journal, state, audit, feedback,
 *      and signal_perf into an immutable `archive_*` folder via `archiveSessionData()`
 *      (immediately viewable in the dashboard's Journal & Analytics Dataset Switcher).
 *   2. Resets the active paper session cleanly back to the starting bankroll ($100 default)
 *      with 0 trades so WR, PF, equity curve, and Monte Carlo measure the new strategy cleanly.
 *
 * Safety invariants:
 *   - Opt-in via `AUTO_ARCHIVE_ON_CONFIG_CHANGE=true` (zero side-effects in tests).
 *   - NEVER runs in LIVE mode (`dryRun === false`) — real on-chain pUSD bankroll is never overwritten.
 *   - NEVER resets while an open position or active limit order exists (defers cleanly).
 *   - NEVER creates empty 0-trade spam archives when the session hasn't traded or moved bankroll.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { BOT_CONFIG } from '../config.ts';
import { createLogger } from '../logger.ts';
import { archiveSessionData } from './journalAnalytics.ts';

const log = createLogger('StrategyEpoch');

export const FINGERPRINT_FILE = 'strategy_fingerprint.json';

/**
 * Env vars that materially define trading strategy, gates, timing, or sizing.
 * Non-strategy operational vars (ports, tokens, RPC URLs, Telegram, S3, log level)
 * are intentionally omitted so infra tweaks never trigger a bankroll reset.
 */
export const STRATEGY_ENV_KEYS = [
  'ALLOWED_HOURS_UTC',
  'BAKER_MCHALE_SIZING',
  'BLOCKED_HOURS_UTC',
  'BLOCKED_SESSIONS',
  'CROSS_ASSET_MAX_SAME_DIR',
  'CROSS_ASSET_SECOND_SIZE_MULT',
  'CUT_LOSS_ENABLED',
  'CUT_LOSS_MIN_HOLD_SEC',
  'CUT_LOSS_MIN_TOKEN_DROP_PCT',
  'D1_MODEL_ENABLED',
  'D1_SHOCK_TAKER_ENABLED',
  'DISABLE_DIRECTIONAL_MAKER',
  'DRY_RUN_QUEUE_SIM',
  'ENSEMBLE_ML_ONLY',
  'FIXED_SHARE_SIZE',
  'FUNDING_BLACKOUT_ENABLED',
  'HFT_FLOW_TOXIC_ALPHA',
  'KELLY_FRACTION',
  'LATE_TWAP_LOGIT_BLEND',
  'LIMIT_FOK_FALLBACK_MIN_EDGE',
  'LIMIT_MAX_ENTRY_PRICE',
  'LIMIT_MIN_ML_CONFIDENCE',
  'LIMIT_ORDER_ENABLED',
  'MAX_BET_AMOUNT',
  'MAX_PRICE_FOR_BET',
  'MID_VOL_NORM_MAX',
  'MID_VOL_NORM_MIN',
  'MIN_EDGE_EARLY',
  'MIN_EDGE_LATE',
  'MIN_EDGE_MID',
  'ML_CONF_MIN',
  'ML_ONLINE_CALIBRATION_MODE',
  'MONTE_CARLO_ENABLED',
  'PREMARKET_LONG_ENABLED',
  'ROUTER_FOK_MIN_EDGE',
  'SENTIMENT_ENABLED',
  'SKIP_TOP_OF_HOUR',
  'STEP_COMPOUNDING_ENABLED',
  'STOIKOV_MAX_ABS_IMB1',
  'STOIKOV_MIN_MICRO_SKEW',
  'STOIKOV_QUEUE_GATE',
  'TAKE_PROFIT_ENABLED',
  'VENN_ABERS_EDGE_GUARD',
  'VENN_ABERS_MIN_EDGE',
] as const;

export interface StrategySnapshot {
  modelId: string | null;
  profile: Record<string, unknown> | null;
  env: Record<string, string>;
}

export interface StoredStrategyFingerprint {
  hash: string;
  snapshot: StrategySnapshot;
  updatedAt: string;
  trigger: string;
}

export interface AutoArchiveResult {
  archived: boolean;
  reason:
    | 'disabled'
    | 'live_mode_protected'
    | 'open_position'
    | 'initialized'
    | 'unchanged'
    | 'empty_session'
    | 'archived';
  hash: string;
  prevHash?: string | null;
  changedKeys?: string[];
  archiveId?: string;
  newBankroll?: number;
}

/** Recursively sort object keys so JSON serialization & SHA-256 hash are 100% deterministic. */
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalize(v);
  }
  return out;
}

export function buildStrategySnapshot(opts: {
  modelId?: string | null;
  profile?: unknown;
  env?: Record<string, string | undefined>;
}): StrategySnapshot {
  const envSrc = opts.env ?? process.env;
  const envMap: Record<string, string> = {};
  for (const k of STRATEGY_ENV_KEYS) {
    const raw = envSrc[k];
    if (raw != null && String(raw).trim() !== '') {
      envMap[k] = String(raw).trim();
    }
  }
  let profileObj: Record<string, unknown> | null = null;
  if (opts.profile && typeof opts.profile === 'object' && !Array.isArray(opts.profile)) {
    // Strip non-strategy metadata (`updatedAt`, `label`, `notes`) so every restart
    // calling `initModelProfiles()` never triggers a false auto-archive / bankroll reset.
    const { updatedAt: _u, label: _l, notes: _n, ...strategyFields } = opts.profile as Record<string, unknown>;
    profileObj = canonicalize(strategyFields) as Record<string, unknown>;
  }

  return {
    modelId: opts.modelId ?? null,
    profile: profileObj,
    env: envMap,
  };
}

export function hashStrategySnapshot(snapshot: StrategySnapshot): string {
  const canonical = JSON.stringify(canonicalize(snapshot));
  return createHash('sha256').update(canonical).digest('hex');
}

function flattenObject(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (obj === null || typeof obj !== 'object') {
    out[prefix || 'value'] = JSON.stringify(obj);
    return out;
  }
  if (Array.isArray(obj)) {
    out[prefix || 'value'] = JSON.stringify(obj);
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenObject(v, key));
    } else if (v !== undefined) {
      out[key] = JSON.stringify(v);
    }
  }
  return out;
}

export function diffStrategySnapshots(
  prev: StrategySnapshot | null | undefined,
  next: StrategySnapshot,
): string[] {
  if (!prev) return ['initial'];
  const changed: string[] = [];
  if ((prev.modelId ?? null) !== (next.modelId ?? null)) {
    changed.push('modelId');
  }
  const prevEnv = prev.env ?? {};
  const nextEnv = next.env ?? {};
  const envKeys = new Set([...Object.keys(prevEnv), ...Object.keys(nextEnv)]);
  for (const k of [...envKeys].sort()) {
    if (prevEnv[k] !== nextEnv[k]) changed.push(k);
  }
  const prevProf = flattenObject(prev.profile ?? {});
  const nextProf = flattenObject(next.profile ?? {});
  const profKeys = new Set([...Object.keys(prevProf), ...Object.keys(nextProf)]);
  for (const k of [...profKeys].sort()) {
    if (prevProf[k] !== nextProf[k]) changed.push(`profile.${k}`);
  }
  return changed;
}

function readJsonSafe(filePath: string): any {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function writeFingerprint(filePath: string, data: StoredStrategyFingerprint): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function formatArchiveStamp(nowMs: number): { idStamp: string; labelStamp: string } {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  const mm = pad(d.getUTCMonth() + 1);
  const dd = pad(d.getUTCDate());
  const hh = pad(d.getUTCHours());
  const mi = pad(d.getUTCMinutes());
  const ss = pad(d.getUTCSeconds());
  return {
    idStamp: `${yyyy}${mm}${dd}_${hh}${mi}${ss}`,
    labelStamp: `${yyyy}-${mm}-${dd} ${hh}:${mi}Z`,
  };
}

function pickUniqueArchiveId(dataDir: string, baseId: string): string {
  let candidate = baseId;
  let seq = 2;
  while (existsSync(join(dataDir, candidate))) {
    candidate = `${baseId}_${seq++}`;
  }
  return candidate;
}

export interface MaybeAutoArchiveOptions {
  dataDir?: string;
  dryRun?: boolean;
  enabled?: boolean;
  modelId?: string | null;
  profile?: unknown;
  env?: Record<string, string | undefined>;
  resetBankroll?: number;
  trigger?: string;
  hasOpenPosition?: boolean;
  hasActiveLimitOrder?: boolean;
  nowMs?: number;
  /** Invoked right after archiveSessionData succeeds (use to reload in-memory state). */
  onArchived?: () => void;
}

/**
 * Inspect current strategy fingerprint against `strategy_fingerprint.json`.
 * If changed (and session has activity, dry-run is active, and bot is flat),
 * archives the previous session and resets active paper bankroll to starting bankroll.
 */
export function maybeAutoArchiveOnStrategyChange(opts: MaybeAutoArchiveOptions = {}): AutoArchiveResult {
  const envSrc = opts.env ?? process.env;
  const enabled = opts.enabled ?? (envSrc.AUTO_ARCHIVE_ON_CONFIG_CHANGE === 'true');
  const dryRun = opts.dryRun ?? BOT_CONFIG.dryRun;
  const dataDir = opts.dataDir ?? dirname(BOT_CONFIG.journalFile);
  const trigger = opts.trigger ?? 'startup';
  const nowMs = opts.nowMs ?? Date.now();

  const snapshot = buildStrategySnapshot({
    modelId: opts.modelId ?? null,
    profile: opts.profile ?? null,
    env: envSrc,
  });
  const hash = hashStrategySnapshot(snapshot);

  if (!enabled) {
    return { archived: false, reason: 'disabled', hash };
  }
  if (!dryRun) {
    return { archived: false, reason: 'live_mode_protected', hash };
  }

  const configuredReset = Number(envSrc.AUTO_ARCHIVE_RESET_BANKROLL);
  const resetBankroll =
    opts.resetBankroll ??
    (Number.isFinite(configuredReset) && configuredReset > 0 ? configuredReset : BOT_CONFIG.bankroll);

  const fpPath = join(dataDir, FINGERPRINT_FILE);
  const prev = readJsonSafe(fpPath) as StoredStrategyFingerprint | null;

  // First time seeing this dataDir: record current fingerprint as baseline without wiping history.
  if (!prev || typeof prev.hash !== 'string') {
    writeFingerprint(fpPath, {
      hash,
      snapshot,
      updatedAt: new Date(nowMs).toISOString(),
      trigger,
    });
    log.info(`Strategy fingerprint initialized (${hash.slice(0, 8)}) via ${trigger}`);
    return { archived: false, reason: 'initialized', hash, prevHash: null };
  }

  if (prev.hash === hash) {
    return { archived: false, reason: 'unchanged', hash, prevHash: prev.hash };
  }

  // Never reset while an open position or active limit order exists (check both callback & disk state).
  const statePath = join(dataDir, 'state.json');
  const diskState = readJsonSafe(statePath);
  const diskHasPos = diskState?.currentPosition != null && !diskState.currentPosition.settled;
  const diskHasLimit = diskState?.activeLimitOrder != null;
  if (opts.hasOpenPosition || opts.hasActiveLimitOrder || diskHasPos || diskHasLimit) {
    log.warn(
      `Strategy config changed (${prev.hash.slice(0, 8)} → ${hash.slice(0, 8)}) via ${trigger}, ` +
      `but bot has an open position/limit order — deferring auto-archive until flat`,
    );
    return { archived: false, reason: 'open_position', hash, prevHash: prev.hash };
  }

  const changedKeys = diffStrategySnapshots(prev.snapshot, snapshot);

  // Avoid creating empty 0-trade junk archives if nothing happened yet.
  const journalPath = join(dataDir, 'trade_journal.jsonl');
  const journalHasRows = existsSync(journalPath) && statSync(journalPath).size > 0;
  const totalTrades = Number(diskState?.totalTrades ?? 0);
  const curBankroll = typeof diskState?.bankroll === 'number' ? diskState.bankroll : resetBankroll;
  const bankrollMoved = Math.abs(curBankroll - resetBankroll) >= 0.01;

  if (!journalHasRows && totalTrades === 0 && !bankrollMoved) {
    writeFingerprint(fpPath, {
      hash,
      snapshot,
      updatedAt: new Date(nowMs).toISOString(),
      trigger,
    });
    log.info(
      `Strategy config changed (${changedKeys.slice(0, 4).join(', ')}) with 0 trades at $${curBankroll.toFixed(2)} — ` +
      `updated fingerprint (${hash.slice(0, 8)}) without creating empty archive`,
    );
    return { archived: false, reason: 'empty_session', hash, prevHash: prev.hash, changedKeys };
  }

  const { idStamp, labelStamp } = formatArchiveStamp(nowMs);
  const archiveId = pickUniqueArchiveId(dataDir, `archive_${idStamp}_cfg_${prev.hash.slice(0, 8)}`);
  const topChanges = changedKeys.slice(0, 3).join(', ') + (changedKeys.length > 3 ? ` +${changedKeys.length - 3}` : '');
  const label = `Pre-Config ${labelStamp} (${topChanges || 'update'})`;
  const note =
    `Auto-archived (${trigger}) on strategy/config change [${changedKeys.join(', ')}] ` +
    `(${prev.hash.slice(0, 8)} → ${hash.slice(0, 8)})`;

  archiveSessionData({
    dataDir,
    archiveId,
    label,
    note,
    modelId: prev.snapshot?.modelId ?? opts.modelId ?? null,
    newBankroll: resetBankroll,
    suffix: '',
  });

  writeFingerprint(fpPath, {
    hash,
    snapshot,
    updatedAt: new Date(nowMs).toISOString(),
    trigger,
  });

  if (opts.onArchived) opts.onArchived();

  log.info(
    `Auto-archived previous strategy to ${archiveId} (${totalTrades} trades, end=$${curBankroll.toFixed(2)}) ` +
    `and reset paper bankroll to $${resetBankroll.toFixed(2)} — changed: ${changedKeys.join(', ')}`,
  );

  return {
    archived: true,
    reason: 'archived',
    hash,
    prevHash: prev.hash,
    changedKeys,
    archiveId,
    newBankroll: resetBankroll,
  };
}
