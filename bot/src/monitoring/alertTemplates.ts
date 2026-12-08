/**
 * Alert templates — pure formatters for Telegram/Discord alerts.
 *
 * Rules: dynamic text is HTML-escaped; links are emitted as
 * `<a href="...">Label</a>` so notifier.ts can move them to inline buttons;
 * every formatter is pure and unit-tested.
 */

import { resolveAssetProfile, type AssetCode } from '../../../src/config.ts';

export function formatAssetBadge(asset?: AssetCode | string | null): string {
  const code = resolveAssetProfile(asset).code;
  if (code === 'ETH') return 'Ξ ETH';
  if (code === 'SOL') return '◎ SOL';
  return '₿ BTC';
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '-';
  return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
}

export function fmtPct(n: number | null | undefined, digits = 0): string {
  if (n == null || !Number.isFinite(n)) return '-';
  return (n * 100).toFixed(digits) + '%';
}

function duration(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min)) return '-';
  if (min < 1) return Math.round(min * 60) + 's';
  return min.toFixed(1) + 'm';
}

export function fmtBtcUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '-';
  const abs = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return (n < 0 ? '-$' : '$') + abs;
}

export function fmtSignedBtcDelta(delta: number | null | undefined): string {
  if (delta == null || !Number.isFinite(delta)) return '-';
  const sign = delta >= 0 ? '+' : '-';
  return sign + fmtBtcUsd(Math.abs(delta));
}

export function formatEntryBtcLine(
  btcPrice: number | null | undefined,
  priceToBeat?: number | null | undefined,
  asset?: AssetCode | string | null,
): string | null {
  if (btcPrice == null || !Number.isFinite(btcPrice) || btcPrice <= 0) return null;
  const badge = formatAssetBadge(asset ?? process.env.ASSET);
  if (priceToBeat != null && Number.isFinite(priceToBeat) && priceToBeat > 0) {
    return `${badge} <b>${fmtBtcUsd(btcPrice)}</b> (PTB ${fmtBtcUsd(priceToBeat)}, ${fmtSignedBtcDelta(btcPrice - priceToBeat)})`;
  }
  return `${badge} <b>${fmtBtcUsd(btcPrice)}</b>`;
}

export interface TradeEntryAlert {
  dryRun: boolean;
  side: string;
  price: number;
  shares: number;
  cost: number;
  btcPrice?: number | null;
  priceToBeat?: number | null;
  edge: number | null;
  mlConfidence: number | null;
  mlSide: string | null;
  fillMlConfidence?: number | null;
  fillModel?: string | null;
  timeToFillMs?: number | null;
  jevSummary: string | null;
  bankroll: number | null;
  phase?: string | null;
  timeLeftMin?: number | null;
  regime?: string | null;
  smartFlow?: string | null;
  marketSlug?: string | null;
}

function formatFillTag(fillModel?: string | null, timeToFillMs?: number | null): string {
  if (!fillModel) return '';
  const waitSec = timeToFillMs != null && Number.isFinite(timeToFillMs) && timeToFillMs > 0
    ? ' ' + (timeToFillMs / 1000).toFixed(1) + 's'
    : '';
  if (fillModel === 'maker_join') return ' · maker' + waitSec;
  if (fillModel === 'fok_after_maker_miss') return ' · fok (maker miss)';
  if (fillModel === 'fok_limit' || fillModel === 'fok') return ' · fok';
  return ' · ' + escapeHtml(fillModel);
}

/** Entry alert: one block the operator can scan in two seconds. */
export function tradeEntryAlert(p: TradeEntryAlert): string {
  const arrow = p.side === 'UP' ? '↑' : p.side === 'DOWN' ? '↓' : '↔';
  const title = p.dryRun ? '🧪 <b>DRY ENTRY</b>' : '⚡ <b>ENTRY</b>';
  const btcLine = formatEntryBtcLine(p.btcPrice, p.priceToBeat);
  const fillTag = formatFillTag(p.fillModel, p.timeToFillMs);
  const fillMlDrift = p.mlConfidence != null && p.fillMlConfidence != null
    && Number.isFinite(p.fillMlConfidence)
    && Math.abs(p.fillMlConfidence - p.mlConfidence) >= 0.05
    ? ' (fill ' + fmtPct(p.fillMlConfidence) + ')'
    : '';
  const lines = [
    title + '  ' + arrow + ' <b>' + escapeHtml(p.side) + '</b>  @ <code>' + (p.price * 100).toFixed(1) + 'c</code>',
    '',
    '💵 <b>' + Number(p.shares).toFixed(0) + ' shares</b> · ' + fmtUsd(p.cost) + fillTag,
    btcLine,
    p.edge != null ? '📐 Edge <b>' + (p.edge * 100).toFixed(1) + '%</b>' : null,
    p.mlConfidence != null
      ? '🤖 ML <b>' + fmtPct(p.mlConfidence) + '</b>' + (p.mlSide ? ' (' + escapeHtml(p.mlSide) + ')' : '') + fillMlDrift
      : '🤖 ML off',
    p.jevSummary ? '🧠 ' + escapeHtml(p.jevSummary) : null,
    p.phase || p.timeLeftMin != null
      ? '⏱ ' + (p.phase ? escapeHtml(p.phase) : '-') + (p.timeLeftMin != null ? ' · ' + duration(p.timeLeftMin) + ' left' : '')
      : null,
    p.regime ? '🌊 Regime: ' + escapeHtml(p.regime) : null,
    p.smartFlow && p.smartFlow !== 'NEUTRAL' ? '💸 Flow: ' + escapeHtml(p.smartFlow) : null,
    '🏦 Bankroll ' + fmtUsd(p.bankroll),
    p.marketSlug ? '<a href="https://polymarket.com/event/' + encodeURIComponent(p.marketSlug) + '">View Market</a>' : null,
  ].filter(Boolean);
  return lines.join('\n');
}

export interface StartupAlert {
  dryRun: boolean;
  bankroll: number;
  jevMode: string | null;
  jevProvider: string | null;
  twapMode: string | null;
  clobV2: boolean;
  modelId: string | null;
  version?: string | null;
}

export function startupAlert(p: StartupAlert): string {
  const lines = [
    p.dryRun ? '🧪 <b>BOT STARTED — DRY RUN</b>' : '🚀 <b>BOT STARTED — LIVE</b>',
    '',
    '🏦 Bankroll: <b>' + fmtUsd(p.bankroll) + '</b>',
    '🧠 JEV: ' + escapeHtml(p.jevMode ?? 'off') + (p.jevProvider ? ' · ' + escapeHtml(p.jevProvider) : ''),
    '📡 TWAP feed: ' + escapeHtml(p.twapMode ?? '-'),
    '🔗 CLOB V2: ' + (p.clobV2 ? 'ready' : 'not initialized (dry run)'),
    p.modelId ? '🤖 Model: <code>' + escapeHtml(p.modelId) + '</code>' : null,
    p.version ? '🏷 Version: ' + escapeHtml(p.version) : null,
  ].filter(Boolean);
  return lines.join('\n');
}

export interface FeedAlertView {
  kind: 'ptb' | 'twap' | 'clob';
  level: 'warn' | 'info';
  detail: string;
  slug?: string | null;
}

export function feedAlertMessage(a: FeedAlertView): string {
  const icon = a.kind === 'ptb' ? '🎯' : a.kind === 'twap' ? '📡' : '📉';
  const label = a.kind === 'ptb' ? 'Price-to-beat' : a.kind === 'twap' ? 'Chainlink TWAP feed' : 'CLOB book';
  const head = a.level === 'info' ? '✅ <b>Feed recovered</b>' : '⚠️ <b>Feed alert</b>';
  return [
    head,
    icon + ' ' + label + ': ' + escapeHtml(a.detail),
    a.slug ? '🎫 <code>' + escapeHtml(a.slug) + '</code>' : null,
  ].filter(Boolean).join('\n');
}

export interface EntryAnomalyAlert {
  dryRun: boolean;
  code: string;
  side: string;
  price: number;
  reason: string;
  btcPrice?: number | null;
  priceToBeat?: number | null;
  marketSlug?: string | null;
}

/** Anomaly alert emitted when runtime pre-entry invariants block an abnormal execution. */
export function entryAnomalyAlert(p: EntryAnomalyAlert): string {
  const btcLine = formatEntryBtcLine(p.btcPrice, p.priceToBeat);
  const pxText = Number.isFinite(p.price) ? (p.price * 100).toFixed(1) + 'c' : String(p.price);
  return [
    '🚨 <b>ENTRY BLOCKED (INVARIANT)</b>' + (p.dryRun ? ' [DRY]' : ' [LIVE]'),
    '🧱 Code: <code>' + escapeHtml(p.code) + '</code>',
    '🎯 Side: <b>' + escapeHtml(p.side) + '</b> @ <code>' + escapeHtml(pxText) + '</code>',
    btcLine,
    '⚠️ ' + escapeHtml(p.reason),
    p.marketSlug ? '<a href="https://polymarket.com/event/' + encodeURIComponent(p.marketSlug) + '">View Market</a>' : null,
  ].filter(Boolean).join('\n');
}
