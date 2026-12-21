import { describe, expect, test, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildStrategySnapshot,
  diffStrategySnapshots,
  hashStrategySnapshot,
  maybeAutoArchiveOnStrategyChange,
} from '../strategyEpoch.ts';

const tmpDirs: string[] = [];

function makeTempDataDir(seed?: {
  bankroll?: number;
  totalTrades?: number;
  wins?: number;
  losses?: number;
  currentPosition?: unknown;
  journalLines?: string[];
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'poly-epoch-'));
  tmpDirs.push(dir);
  writeFileSync(
    join(dir, 'state.json'),
    JSON.stringify({
      bankroll: seed?.bankroll ?? 91.5,
      peakBankroll: 105,
      startOfDayBankroll: 100,
      dayStartMs: Date.now(),
      currentPosition: seed?.currentPosition ?? null,
      pendingCost: 0,
      consecutiveLosses: 2,
      totalTrades: seed?.totalTrades ?? 10,
      wins: seed?.wins ?? 5,
      losses: seed?.losses ?? 5,
      trades: [],
    }),
  );
  const lines = seed?.journalLines ?? [
    JSON.stringify({ entry: { side: 'UP', tokenPrice: 0.55 }, analysis: { outcome: 'LOSS', pnl: -2.75 }, _ts: Date.now() }),
  ];
  writeFileSync(join(dir, 'trade_journal.jsonl'), lines.length ? lines.join('\n') + '\n' : '');
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Strategy Epoch Auto-Archiver', () => {
  test('fingerprint ignores non-strategy env vars (ports, tokens, log level) and key order', () => {
    const s1 = buildStrategySnapshot({
      modelId: 'm-1',
      profile: { filters: { hardMlFloor: 0.45, baseHardCap: 0.62 } },
      env: { STOIKOV_QUEUE_GATE: 'true', STATUS_PORT: '3099', LOG_LEVEL: 'info', TELEGRAM_TOKEN: 'aaa' },
    });
    const s2 = buildStrategySnapshot({
      modelId: 'm-1',
      profile: { filters: { baseHardCap: 0.62, hardMlFloor: 0.45 } },
      env: { STOIKOV_QUEUE_GATE: 'true', STATUS_PORT: '3199', LOG_LEVEL: 'debug', TELEGRAM_TOKEN: 'bbb' },
    });
    expect(hashStrategySnapshot(s1)).toBe(hashStrategySnapshot(s2));
    expect(diffStrategySnapshots(s1, s2)).toEqual([]);
  });

  test('initializes baseline without wiping existing data, then auto-archives and resets to $100 on config change', () => {
    const dir = makeTempDataDir({ bankroll: 88.4, totalTrades: 14, wins: 6, losses: 8 });
    let reloaded = false;

    // 1. First run initializes fingerprint without wiping
    const init = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      modelId: 'm-1',
      profile: { filters: { hardMlFloor: 0.30 } },
      env: { STOIKOV_QUEUE_GATE: 'false' },
      resetBankroll: 100,
    });
    expect(init.archived).toBe(false);
    expect(init.reason).toBe('initialized');

    // 2. Identical config -> unchanged
    const same = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      modelId: 'm-1',
      profile: { filters: { hardMlFloor: 0.30 } },
      env: { STOIKOV_QUEUE_GATE: 'false' },
      resetBankroll: 100,
    });
    expect(same.archived).toBe(false);
    expect(same.reason).toBe('unchanged');

    // 3. New strategy setting -> archives old session cleanly & resets bankroll to $100
    const rolled = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      modelId: 'm-1',
      profile: { filters: { hardMlFloor: 0.45 } },
      env: { STOIKOV_QUEUE_GATE: 'true' },
      resetBankroll: 100,
      trigger: 'saveModelProfile',
      onArchived: () => { reloaded = true; },
    });

    expect(rolled.archived).toBe(true);
    expect(rolled.reason).toBe('archived');
    expect(rolled.newBankroll).toBe(100);
    expect(rolled.changedKeys).toEqual(['STOIKOV_QUEUE_GATE', 'profile.filters.hardMlFloor']);
    expect(reloaded).toBe(true);

    // Active state is cleanly reset to $100 and 0 trades
    const newState = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    expect(newState.bankroll).toBe(100);
    expect(newState.peakBankroll).toBe(100);
    expect(newState.totalTrades).toBe(0);
    expect(readFileSync(join(dir, 'trade_journal.jsonl'), 'utf8')).toBe('');

    // Archived folder preserves old state, journal, and descriptive metadata
    const archiveDir = join(dir, rolled.archiveId!);
    expect(existsSync(join(archiveDir, 'trade_journal.jsonl'))).toBe(true);
    expect(existsSync(join(archiveDir, 'state.json'))).toBe(true);
    const meta = JSON.parse(readFileSync(join(archiveDir, 'archive_meta.json'), 'utf8'));
    expect(meta.endBankroll).toBe(88.4);
    expect(meta.totalTrades).toBe(14);
    expect(meta.note).toContain('STOIKOV_QUEUE_GATE');
    expect(meta.note).toContain('profile.filters.hardMlFloor');
  });

  test('never resets in LIVE mode or while an open position exists', () => {
    const dir = makeTempDataDir({ bankroll: 82.0, totalTrades: 5 });
    maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      env: { STOIKOV_QUEUE_GATE: 'false' },
    });

    // Live mode -> protected
    const liveRes = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: false,
      enabled: true,
      env: { STOIKOV_QUEUE_GATE: 'true' },
    });
    expect(liveRes.archived).toBe(false);
    expect(liveRes.reason).toBe('live_mode_protected');

    // Open position -> deferred cleanly, state untouched
    const openRes = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      hasOpenPosition: true,
      env: { STOIKOV_QUEUE_GATE: 'true' },
    });
    expect(openRes.archived).toBe(false);
    expect(openRes.reason).toBe('open_position');
    expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).bankroll).toBe(82.0);
  });

  test('skips creating empty archive when session has 0 trades and bankroll is already $100', () => {
    const dir = makeTempDataDir({ bankroll: 100, totalTrades: 0, wins: 0, losses: 0, journalLines: [] });
    maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      env: { STOIKOV_QUEUE_GATE: 'false' },
      resetBankroll: 100,
    });
    const res = maybeAutoArchiveOnStrategyChange({
      dataDir: dir,
      dryRun: true,
      enabled: true,
      env: { STOIKOV_QUEUE_GATE: 'true' },
      resetBankroll: 100,
    });
    expect(res.archived).toBe(false);
    expect(res.reason).toBe('empty_session');
  });

  test('ignores non-strategy profile metadata (updatedAt, label, notes) so restarts never reset bankroll', () => {
    const s1 = buildStrategySnapshot({
      modelId: 'm-1',
      profile: { updatedAt: '2026-12-21T10:00:00.000Z', label: 'A', notes: 'n1', filters: { hardMlFloor: 0.35 } },
      env: { D1_MODEL_ENABLED: 'true' },
    });
    const s2 = buildStrategySnapshot({
      modelId: 'm-1',
      profile: { updatedAt: '2026-12-21T15:17:14.000Z', label: 'B', notes: 'n2', filters: { hardMlFloor: 0.35 } },
      env: { D1_MODEL_ENABLED: 'true' },
    });
    expect(hashStrategySnapshot(s1)).toBe(hashStrategySnapshot(s2));
    expect(diffStrategySnapshots(s1, s2)).toEqual([]);
  });
});
