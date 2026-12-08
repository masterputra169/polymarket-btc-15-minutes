/**
 * Trade journal — comprehensive post-trade analysis logging.
 *
 * Captures a full snapshot of ALL indicators, ML state, regime, and decision
 * context at entry AND exit for every trade, enabling post-mortem analysis.
 *
 * Output: bot/data/trade_journal.jsonl (append-only, one JSON object per line)
 */

import * as MlState from '../../../src/engines/ml/state.ts';
import { appendFileSync, readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync, renameSync } from 'fs';
import { dirname } from 'path';
import { BOT_CONFIG } from '../config.ts';
import { createLogger } from '../logger.ts';
import { notify } from '../monitoring/notifier.ts';
import { resolveAssetProfile } from '../../../src/config.ts';
import { escapeHtml, formatAssetBadge } from '../monitoring/alertTemplates.ts';
import { mirrorTradeJournalRecord } from '../services/runtimeIntegrations.ts';
import { getBankroll } from './positionTracker.ts';
import { getJevSummary } from '../ai/jevAdvisor.ts';
import { startMarkoutTracking, finalizeMarkout, clearActiveMarkout } from '../monitoring/markoutTracker.ts';

const log = createLogger('Journal');

// In-memory entry snapshot (stored between entry and exit)
let entrySnapshot = null;

// Cache of recent journal entries (avoids re-reading file on every broadcast)
let recentCache = null;

// ── Daily trade counter (resets at midnight ET) ──
let _dailyDate = null;   // 'YYYY-MM-DD' of current tracking day (ET)
let _dailyCount = 0;     // trades today
let _dailyWins = 0;
let _dailyPnl = 0;
let _dailySummaryTimer = null;

const MAX_MARKETS_PER_DAY = 96; // 24h × 4 markets/hour (15-min markets)

/** Get today's date string in ET timezone (America/New_York, DST-aware). */
function getTodayET() {
  // H6 FIX: Use Intl API for proper DST handling (EDT=UTC-4, EST=UTC-5).
  // Previously used hardcoded -5h offset which was wrong during EDT (April-November).
  // en-CA locale formats as YYYY-MM-DD which matches our logging format.
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

/** Reset daily counters for a new trading day. */
function resetDailyCounters() {
  _dailyDate = getTodayET();
  _dailyCount = 0;
  _dailyWins = 0;
  _dailyPnl = 0;
}

/** Increment daily counters after a real trade settles. */
function incrementDailyCounters(outcome, pnl) {
  const today = getTodayET();
  if (_dailyDate !== today) resetDailyCounters();
  _dailyCount++;
  if (outcome === 'WIN' || outcome === 'TAKE_PROFIT') _dailyWins++;
  _dailyPnl += pnl ?? 0;
}

/** Send the daily trade summary to Telegram (called at midnight ET). */
export async function sendDailySummary() {
  const date = _dailyDate ?? getTodayET();
  const count = _dailyCount;
  const wins = _dailyWins;
  const losses = count - wins;
  const pnl = _dailyPnl;
  const wrPct = count > 0 ? Math.round(wins / count * 100) : 0;
  const pnlStr = pnl >= 0 ? `+$${pnl.toFixed(2)}` : `-$${Math.abs(pnl).toFixed(2)}`;

  const lines = [
    `📊 <b>Daily Trade Summary</b> — ${date}`,
    ``,
    `📈 Trades: <b>${count}/${MAX_MARKETS_PER_DAY}</b> markets`,
    `✅ Wins: ${wins}   ❌ Losses: ${losses}   WR: ${wrPct}%`,
    `💰 P&amp;L Today: <b>${pnlStr}</b>`,
  ];

  await notify('info', lines.join('\n'), { key: `daily_summary:${date}` });
  log.info(`Daily summary sent: ${count}/${MAX_MARKETS_PER_DAY} trades, WR=${wrPct}%, P&L=${pnlStr}`);

  // Reset for the new day
  resetDailyCounters();
}

/**
 * Schedule daily summary to fire at midnight ET every day.
 * Called once from index.ts on startup.
 */
export function scheduleDailySummary() {
  function msUntilMidnightET() {
    // M21: DST-aware midnight calculation using Intl API.
    // Old: hardcoded UTC-5 (05:00 UTC) — wrong during EDT (April-November, UTC-4 = 04:00 UTC).
    // New: use Intl.DateTimeFormat to get current ET offset dynamically.
    const now = Date.now();
    const etFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const parts = etFormatter.formatToParts(new Date(now));
    const get = (type) => parseInt(parts.find(p => p.type === type).value, 10);
    const etHour = get('hour') === 24 ? 0 : get('hour');
    const etMin = get('minute');
    const etSec = get('second');
    // Milliseconds until midnight ET = (24h - current ET time) in ms
    const secUntilMidnight = (24 * 3600) - (etHour * 3600 + etMin * 60 + etSec);
    return secUntilMidnight * 1000;
  }

  function scheduleNext() {
    const ms = msUntilMidnightET();
    log.info(`Daily summary scheduled in ${Math.round(ms / 60000)}min`);
    _dailySummaryTimer = setTimeout(async () => {
      await sendDailySummary();
      scheduleNext(); // re-schedule for next midnight
    }, ms);
  }

  scheduleNext();
}

/** Stop daily summary scheduler (called on shutdown). */
export function stopDailySummary() {
  if (_dailySummaryTimer) { clearTimeout(_dailySummaryTimer); _dailySummaryTimer = null; }
}

/**
 * RC1 Fix: Load entry snapshot from disk if it exists (survives bot restarts).
 * Called at startup (index.ts) and lazily from writeJournalEntry.
 */
export function loadEntrySnapshotFromDisk() {
  try {
    if (!BOT_CONFIG.entrySnapshotFile || !existsSync(BOT_CONFIG.entrySnapshotFile)) return false;
    const raw = readFileSync(BOT_CONFIG.entrySnapshotFile, 'utf-8');
    const snap = JSON.parse(raw);
    if (snap && snap.side && snap.marketSlug) {
      entrySnapshot = snap;
      if ((snap.side === 'UP' || snap.side === 'DOWN') && Number.isFinite(snap.tokenPrice) && snap.tokenPrice > 0 && snap.tokenPrice < 1) {
        startMarkoutTracking({
          marketSlug: snap.marketSlug,
          side: snap.side,
          fillPrice: snap.tokenPrice,
          fillModel: snap.fillModel ?? null,
          isMaker: Boolean(snap.isMaker),
          filledAt: snap.enteredAt ?? Date.now(),
        });
      }
      log.info(`[RC1] Entry snapshot restored from disk: ${snap.side} on ${snap.marketSlug} (entered ${new Date(snap.enteredAt).toISOString()})`);
      return true;
    }
  } catch (err) {
    log.debug(`[RC1] No entry snapshot to restore: ${err.message}`);
  }
  return false;
}

/**
 * Capture a full snapshot at trade entry. Stored in-memory AND on disk until settlement.
 */
export function captureEntrySnapshot(data) {
  entrySnapshot = {
    ...data,
    // Stamped at decision time so a simulated row can never pass as real money:
    // dryRunReport, driftDetector and the reconciler all key on this flag.
    dryRun: BOT_CONFIG.dryRun === true,
    // Which model made the call — ml_registry/ id and feature pipeline — so
    // live results can be compared model by model (dryRunReport "by model").
    modelId: MlState.modelId,
    featurePipeline: MlState.featurePipeline,
    enteredAt: Date.now(),
  };
  // RC1 Fix: persist to disk — survives bot restarts
  if (data?.marketSlug && (data.side === 'UP' || data.side === 'DOWN') && Number.isFinite(data.tokenPrice) && data.tokenPrice > 0 && data.tokenPrice < 1) {
    startMarkoutTracking({
      marketSlug: data.marketSlug,
      side: data.side,
      fillPrice: data.tokenPrice,
      fillModel: data.fillModel ?? null,
      isMaker: Boolean(data.isMaker),
      filledAt: entrySnapshot.enteredAt,
    });
  }
  try {
    const dir = dirname(BOT_CONFIG.entrySnapshotFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // tmp + rename: a crash mid-write must not leave a truncated snapshot for the open position
    const snapTmp = `${BOT_CONFIG.entrySnapshotFile}.tmp`;
    writeFileSync(snapTmp, JSON.stringify(entrySnapshot));
    renameSync(snapTmp, BOT_CONFIG.entrySnapshotFile);
  } catch (err) {
    log.warn(`[RC1] Failed to persist entry snapshot: ${err.message}`);
  }
  log.debug(`Entry snapshot captured: ${data.side} @ BTC $${data.btcPrice?.toFixed(0)}`);
}

/**
 * Write a complete journal entry (entry + exit + analysis) to JSONL file.
 * DRY_RUN rows are written too (flagged entry.dryRun) — they are the only
 * evidence a dry run produces — but never mirrored to Postgres, which is the
 * record of real trades. Sends a Telegram alert for every row.
 */
export function writeJournalEntry({ outcome, pnl, exitData }) {
  // RC1 Fix: if in-memory snapshot was lost (bot restart), try loading from disk
  if (!entrySnapshot) {
    loadEntrySnapshotFromDisk();
  }
  if (!entrySnapshot) {
    log.debug('No entry snapshot — skipping journal write');
    return;
  }

  // Measured 2026-09-07: five days of DRY_RUN and an empty journal, because this
  // function used to return early here. The dry run's whole output is this row.
  // The flag stamped at entry is authoritative: a bot restarted in DRY_RUN with a
  // real position still open must still mirror that real trade when it settles.
  const isDryRun = entrySnapshot.dryRun === true;

  const exit = {
    ...exitData,
    exitedAt: Date.now(),
  };

  const analysis = computeAnalysis(entrySnapshot, exit, outcome, pnl);
  const markout = finalizeMarkout(entrySnapshot.marketSlug);
  if (markout) analysis.markout = markout;

  const record = {
    entry: entrySnapshot,
    exit,
    analysis,
    _ts: Date.now(),
  };

  try {
    const dir = dirname(BOT_CONFIG.journalFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(BOT_CONFIG.journalFile, JSON.stringify(record) + '\n');
    log.info(
      `Journal${isDryRun ? ' [DRY]' : ''}: ${outcome} | P&L: ${pnl >= 0 ? '+' : ''}$${pnl?.toFixed(2) ?? '?'} | ` +
      `${entrySnapshot.side} | edge=${((entrySnapshot.bestEdge ?? 0) * 100).toFixed(1)}%`
    );
  } catch (err) {
    log.warn(`Journal write failed: ${err.message}`);
  }

  if (!isDryRun) {
    mirrorTradeJournalRecord(record).catch(e => log.debug(`PostgreSQL journal mirror skipped: ${e.message}`));
  }

  // Update cache
  if (recentCache === null) recentCache = [];
  recentCache.unshift(record);
  if (recentCache.length > 20) recentCache.length = 20;

  // Update daily counters
  incrementDailyCounters(outcome, pnl ?? 0);

  // ── Telegram trade alert ──
  _sendTradeAlert(record).catch(e => log.debug(`Trade alert send failed: ${e.message}`));

  // Clear entry snapshot after writing
  entrySnapshot = null;
}

/** Build and send a Telegram alert for a completed trade. */
async function _sendTradeAlert(record) {
  const { entry, analysis } = record;
  const outcome = analysis.outcome ?? 'UNKNOWN';
  const pnl = analysis.pnl ?? 0;
  const side = entry?.side ?? '?';
  const btcEntry = entry?.btcPrice;
  const tokenEntry = entry?.tokenPrice;
  const edge = entry?.bestEdge;
  const mlConf = entry?.mlConfidence;
  const holdSec = analysis?.holdDurationSec;
  const meBoost = entry?.meBoost === true;

  // Outcome emoji
  const isWin = outcome === 'WIN' || outcome === 'TAKE_PROFIT';
  const isNeutral = outcome === 'DRY_RUN' || outcome === 'UNWIND' || outcome === 'REJECTED';
  const emoji = isWin ? '✅' : isNeutral ? '➖' : '❌';

  const outcomeLabel = {
    WIN: 'WIN', LOSS: 'LOSS', TAKE_PROFIT: 'TAKE PROFIT',
    CUT_LOSS: 'CUT LOSS', EMERGENCY_CUT: 'EMERGENCY CUT',
    SMART_SELL_FIRST: 'SMART SELL', UNWIND: 'UNWIND', REJECTED: 'REJECTED',
  }[outcome] ?? outcome;

  const pnlStr = pnl >= 0 ? `+$${pnl.toFixed(2)}` : `-$${Math.abs(pnl).toFixed(2)}`;
  const holdText = holdSec != null
    ? holdSec < 60 ? `${holdSec}s`
    : `${Math.floor(holdSec / 60)}m ${holdSec % 60}s`
    : '-';

  // Current bankroll after settlement
  let bankrollStr = null;
  try {
    const br = getBankroll();
    if (br != null && br > 0) bankrollStr = `$${br.toFixed(2)}`;
  } catch (_) { /* non-critical */ }

  // Daily progress
  const today = getTodayET();
  if (_dailyDate !== today) resetDailyCounters();
  const todayStr = `${_dailyCount}/${MAX_MARKETS_PER_DAY}`;

  const lines = [
    `${emoji} <b>${outcomeLabel}</b>${entry?.dryRun ? ' [DRY]' : ''} | ${side === 'UP' ? '↑ UP' : '↓ DOWN'}${meBoost ? ' 🧠 ME↑' : ''}`,
    ``,
    `💰 P&amp;L: <b>${pnlStr}</b>`,
    bankrollStr != null ? `🏦 Bankroll: <b>${bankrollStr}</b>` : null,
    btcEntry != null ? `${formatAssetBadge(resolveAssetProfile(process.env.ASSET).code)} Entry: $${btcEntry.toFixed(resolveAssetProfile(process.env.ASSET).code === 'BTC' ? 0 : 2)}` : null,
    tokenEntry != null ? `🎯 Token: @${tokenEntry.toFixed(3)}c` : null,
    `⏱ Hold: ${holdText}`,
    edge != null ? `📐 Edge: ${(edge * 100).toFixed(1)}%` : null,
    mlConf != null ? `🤖 ML: ${(mlConf * 100).toFixed(0)}%` : null,
    ``,
    entry?.marketSlug ? getJevSummary(entry.marketSlug) ? `🧠 ${escapeHtml(getJevSummary(entry.marketSlug))}` : null : null,
    `📊 Today: <b>${todayStr}</b> trades`,
    entry?.marketSlug ? `<a href="https://polymarket.com/event/${encodeURIComponent(entry.marketSlug)}">View Market</a>` : null,
  ].filter(Boolean);

  await notify('info', lines.join('\n'), { key: `trade:journal:${record._ts}` });
}

/**
 * Clear entry snapshot without writing (e.g. position unwound, no settlement).
 */
/**
 * Get the current entry snapshot (for take-profit entry-relative comparison).
 * Returns null if no active position.
 */
export function getEntrySnapshot() {
  return entrySnapshot;
}

export function clearEntrySnapshot() {
  entrySnapshot = null;
  clearActiveMarkout();
  // RC1 Fix: delete disk file too
  try {
    if (BOT_CONFIG.entrySnapshotFile && existsSync(BOT_CONFIG.entrySnapshotFile)) {
      unlinkSync(BOT_CONFIG.entrySnapshotFile);
    }
  } catch (err) {
    log.debug(`[RC1] Entry snapshot file cleanup failed: ${err.message}`);
  }
}

/**
 * Get the last N journal entries for dashboard display.
 * Uses in-memory cache; loads from disk only on first call.
 */
export function getRecentJournal(n = 5) {
  if (recentCache !== null) return recentCache.slice(0, n);

  // Load from disk on first call
  try {
    if (!existsSync(BOT_CONFIG.journalFile)) { recentCache = []; return []; }
    const lines = readFileSync(BOT_CONFIG.journalFile, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean);

    recentCache = lines.slice(-20).map(line => {
      try { return JSON.parse(line); }
      catch { return null; }
    }).filter(Boolean).reverse(); // Most recent first

    return recentCache.slice(0, n);
  } catch {
    recentCache = [];
    return [];
  }
}

/**
 * Every journal row, oldest first. Torn (partially written) lines are skipped.
 */
export function readJournalRows(): Record<string, any>[] {
  try {
    if (!existsSync(BOT_CONFIG.journalFile)) return [];
    return readFileSync(BOT_CONFIG.journalFile, 'utf-8')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch (err) {
    log.warn(`Journal read failed: ${err.message}`);
    return [];
  }
}

/**
 * Replace the first row matching `match` with `update(row)`. The file is
 * rewritten atomically (temp file + rename) and the recent-rows cache dropped.
 * Used by the fallback verifier to correct a settlement after the fact.
 * Returns false (and writes nothing) when no row matches.
 */
export function rewriteJournalRow(
  match: (row: Record<string, any>) => boolean,
  update: (row: Record<string, any>) => Record<string, any>,
): boolean {
  let lines: string[];
  try {
    if (!existsSync(BOT_CONFIG.journalFile)) return false;
    lines = readFileSync(BOT_CONFIG.journalFile, 'utf-8').split('\n');
  } catch (err) {
    log.warn(`Journal read failed: ${err.message}`);
    return false;
  }

  let replaced = false;
  const out = lines.map(line => {
    if (replaced) return line;
    const trimmed = line.trim();
    if (!trimmed) return line;
    let row: Record<string, any>;
    try { row = JSON.parse(trimmed); } catch { return line; }
    if (!match(row)) return line;
    replaced = true;
    return JSON.stringify(update(row));
  });
  if (!replaced) return false;

  try {
    const tmp = `${BOT_CONFIG.journalFile}.tmp`;
    writeFileSync(tmp, out.join('\n'));
    renameSync(tmp, BOT_CONFIG.journalFile);
  } catch (err) {
    log.warn(`Journal rewrite failed: ${err.message}`);
    return false;
  }
  recentCache = null;
  return true;
}

/** Test hook: forget the recent-rows cache. */
export function _resetJournalCacheForTest(): void {
  recentCache = null;
}

/**
 * Compute derived analysis fields from entry + exit snapshots.
 */
function computeAnalysis(entry, exit, outcome, pnl) {
  const a: Record<string, any> = { outcome, pnl };

  // Hold duration (clamped to [0, 86400] to guard against clock skew)
  if (entry.enteredAt && exit.exitedAt) {
    const raw = Math.round((exit.exitedAt - entry.enteredAt) / 1000);
    a.holdDurationSec = Math.max(0, Math.min(raw, 86400));
  }

  // Price movements
  if (entry.btcPrice && exit.btcPrice) {
    a.btcMovePct = ((exit.btcPrice - entry.btcPrice) / entry.btcPrice) * 100;
  }
  if (entry.tokenPrice && exit.tokenPrice) {
    a.tokenMovePct = ((exit.tokenPrice - entry.tokenPrice) / entry.tokenPrice) * 100;
  }
  if (exit.btcPrice && exit.priceToBeat) {
    a.btcVsPtb = exit.btcPrice - exit.priceToBeat;
  }

  // Was the model right?
  const actualOutcome = exit.btcPrice && exit.priceToBeat
    ? (exit.btcPrice >= exit.priceToBeat ? 'UP' : 'DOWN')
    : null;

  if (actualOutcome) {
    a.actualOutcome = actualOutcome;
    if (entry.mlSide) a.mlWasRight = entry.mlSide === actualOutcome;
    if (entry.ruleUp != null) {
      const ruleSide = entry.ruleUp >= 0.5 ? 'UP' : 'DOWN';
      a.ruleWasRight = ruleSide === actualOutcome;
    }
    a.edgeWasReal = outcome === 'WIN';
  }

  // Regime analysis
  if (entry.regime && exit.regime) {
    a.regimeChanged = entry.regime !== exit.regime;
    a.entryRegime = entry.regime;
    a.exitRegime = exit.regime;
  }

  // Cut-loss specifics
  if (outcome === 'CUT_LOSS') {
    if (exit.cutLossDropPct != null) a.cutLossDropPct = exit.cutLossDropPct;
    if (exit.cutLossRecovered != null) a.cutLossRecovered = exit.cutLossRecovered;
    if (entry.cost != null && pnl != null) {
      a.cutLossSaved = entry.cost - Math.abs(pnl);
    }
  }

  return a;
}
