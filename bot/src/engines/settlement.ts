/**
 * Position settlement — handles market expiry, switch, and stale positions.
 *
 * Stateless module: receives all dependencies via params/actions callbacks.
 * Side effects (trade recording, notifications) are performed by the caller
 * through the `actions` object (dependency injection).
 *
 * Extracted from loop.js lines 273-322, 418-489, 643-732, 736-808.
 */

import { createLogger } from '../logger.ts';
import { CONFIG } from '../config.ts';
import { notify } from '../monitoring/notifier.ts';
import { formatAssetBadge } from '../monitoring/alertTemplates.ts';
import { fetchGammaMarketBySlug, outcomeFromMarket } from './marketResolution.ts';
import { computeSettlementPnl, isProvisionalSource, takerFee } from './settlementMath.ts';

const log = createLogger('Settlement');

type SettlementOpts = {
  signal?: AbortSignal;
  /**
   * The window's settlement price: Chainlink's 60 s TWAP stamped at its end, which is
   * what the market resolves on (since 2026-08-07). When it is there, the price
   * fallback compares IT with the price to beat instead of the spot price at expiry.
   */
  getCloseTwap?: () => Promise<number | null>;
};

type OracleMarketResponse = {
  closed?: boolean;
  tokens?: any[];
};

// RC5: Track last settlement source so loop.js can trigger fast reconcile after price_fallback.
let _lastSettlementSource = null;
export function getLastSettlementSource() { return _lastSettlementSource; }
export function clearLastSettlementSource() { _lastSettlementSource = null; }

/** Abortable sleep — resolves immediately if signal is already aborted or fires. */
function abortableSleep(ms, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * Settle a position using Polymarket oracle resolution.
 * Polls up to 7 attempts with exponential backoff, then falls back to BTC price comparison.
 * Supports abort signal — when aborted (e.g. market switch), immediately falls through to price_fallback.
 *
 * @param {Object} pos - Position with { side, marketSlug, ... }
 * @param {string|null} conditionId - Polymarket condition ID for oracle query
 * @param {number|null} fallbackBtcPrice - BTC price for legacy fallback
 * @param {number|null} ptbValue - Price-to-beat for legacy fallback
 * @param {Object} [opts] - Options: { signal: AbortSignal }
 * @returns {Promise<{ won: boolean, outcome: string|null, source: string }>}
 */
export async function settleViaOracle(pos, conditionId, fallbackBtcPrice, ptbValue, opts: SettlementOpts = {}) {
  const { signal } = opts;
  // 7 retries, ~83s total — oracle typically closes 1-2 min after expiry.
  // Delays: 3, 5, 8, 12, 15, 20, 20 = 83s before falling back to Gamma API / price_fallback.
  // Abortable: market switch aborts retries → immediate price_fallback (saves ~80s blocking).
  if (conditionId) {
    const MAX_RETRIES = 7;
    const RETRY_DELAYS_MS = [3000, 5000, 8000, 12000, 15000, 20000, 20000];
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal?.aborted) {
        log.info('Oracle retries aborted (market switched) — falling back to price comparison');
        break;
      }
      try {
        const url = `${CONFIG.clobBaseUrl}/markets/${conditionId}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (res.ok) {
          const market = await res.json() as OracleMarketResponse;
          if (market.closed) {
            const tokens = Array.isArray(market.tokens) ? market.tokens : [];
            const winner = tokens.find(t => t.winner === true);
            if (winner) {
              const outcome = winner.outcome.toUpperCase();
              const won = pos.side === outcome;
              log.info(`Oracle (CLOB): ${outcome} — ${won ? 'WIN' : 'LOSS'} (attempt ${attempt + 1})`);
              return { won, outcome, source: 'oracle' };
            }
          }
          // Market not closed yet — retry after delay
          if (attempt < MAX_RETRIES) {
            const delayMs = RETRY_DELAYS_MS[attempt] ?? 30000;
            log.debug(`Oracle: market not closed yet (attempt ${attempt + 1}/${MAX_RETRIES + 1}) — retrying after ${delayMs / 1000}s`);
            await abortableSleep(delayMs, signal);
            continue;
          }
          break; // All retries exhausted, market still not closed
        }
      } catch (err) {
        if (signal?.aborted) break;
        log.debug(`Oracle fetch attempt ${attempt + 1}/${MAX_RETRIES + 1} failed: ${err.message}`);
        if (attempt < MAX_RETRIES) {
          const delayMs = RETRY_DELAYS_MS[attempt] ?? 30000;
          await abortableSleep(delayMs, signal);
        }
      }
    }
    if (signal?.aborted) {
      log.info('Settlement aborted — skipping Gamma API, using price_fallback');
    } else {
      log.warn('Oracle (CLOB): retries exhausted — trying Gamma API oracle');

      // ── Gamma API as secondary oracle ──
      // Gamma often has the resolution while the CLOB is still lagging. Looked up
      // by slug via /markets/slug/<slug> — the ?slug= list form returns [] for the
      // 15-minute markets (measured 2026-09-08), so it never resolved anything.
      if (pos.marketSlug) {
        const gm = await fetchGammaMarketBySlug(pos.marketSlug);
        const outcome = outcomeFromMarket(gm);
        if (outcome) {
          const won = pos.side === outcome;
          log.info(`Oracle (Gamma): ${outcome} — ${won ? 'WIN' : 'LOSS'}`);
          return { won, outcome, source: 'gamma_oracle' };
        }
        if (gm?.closed === true) log.warn('Gamma API: market closed but no winner found in tokens/outcomePrices');
        else log.debug(`Gamma API: market not closed yet (closed=${gm?.closed})`);
      }

      log.warn('Oracle (CLOB + Gamma): both exhausted — falling back to BTC price comparison');
    } // end !aborted
  }

  // 3. Fallback: the settlement TWAP against the price to beat (spot only without it).
  // Still labelled price_fallback: provisional until fallbackVerifier confirms it.
  // Waited for (≤3 s) even after an abort: the closing tick IS the next market's price
  // to beat, and entries on the next market wait for that same tick anyway, so this
  // holds settlementPending no longer than trading is already held.
  let closeTwap: number | null = null;
  try { closeTwap = opts.getCloseTwap ? await opts.getCloseTwap() : null; } catch { closeTwap = null; }
  const closePrice = closeTwap ?? fallbackBtcPrice;
  if (closePrice != null && ptbValue != null) {
    const outcome = closePrice >= ptbValue ? 'UP' : 'DOWN';
    return {
      won: pos.side === outcome, outcome, source: 'price_fallback',
      closePrice, closePriceSource: closeTwap != null ? 'twap_close' : 'spot',
    };
  }

  // 4. Last resort: unknown — settle as loss
  return { won: false, outcome: null, source: 'unknown' };
}

/**
 * Settle a regular (non-ARB) position with full side-effect handling.
 * Shared logic used by handleExpiry, handleSwitch, and handleStalePosition.
 *
 * @param {Object} pos - The position to settle
 * @param {string|null} conditionId - Oracle condition ID
 * @param {number} btcPrice - Current BTC price
 * @param {number|null} ptbValue - Price-to-beat (null if stale)
 * @param {string} priceSource - Source of BTC price ('oracle'|'binance'|'none'; TWAP close overrides)
 * @param {string} context - Label for logging ('expired'|'switched'|'stale')
 * @param {Object} actions - Side-effect callbacks
 * @returns {Promise<{ won: boolean, pnl: number, outcome: string|null, source: string }>}
 */
async function settleRegularPosition(pos, conditionId, btcPrice, ptbValue, priceSource, context, actions, opts = {}) {
  const settled: any = await settleViaOracle(pos, conditionId, btcPrice, ptbValue, opts);
  const { won, outcome, source } = settled;
  if (settled.closePrice != null) {
    btcPrice = settled.closePrice;
    priceSource = settled.closePriceSource;
  }

  const closeAssetLabel = `${formatAssetBadge(process.env.ASSET)} Close`;
  if (source === 'price_fallback' && ptbValue != null && btcPrice != null) {
    const dec = ptbValue < 500 ? 4 : 2;
    const pctFromPtb = Math.abs(btcPrice - ptbValue) / ptbValue;
    const gapPct = (pctFromPtb * 100).toFixed(3);
    const diffUsd = btcPrice - ptbValue;
    const diffStr = `${diffUsd >= 0 ? '+' : '-'}$${Math.abs(diffUsd).toFixed(dec)}`;
    const isTwapClose = priceSource === 'twap_close';
    if (isTwapClose && pctFromPtb >= 0.0005) {
      log.info(`Settlement twap_close: ${closeAssetLabel} $${btcPrice.toFixed(dec)} vs PTB $${ptbValue.toFixed(dec)} (${diffStr}, ${gapPct}% gap) — awaiting oracle verify`);
    } else if (isTwapClose) {
      log.info(`Settlement provisional twap_close (tight gap): ${closeAssetLabel} $${btcPrice.toFixed(dec)} vs PTB $${ptbValue.toFixed(dec)} (${diffStr}, ${gapPct}% gap) — awaiting oracle verify`);
      notify('info', [
        `⏱ Settlement sementara (<b>twap_close</b> · gap tipis)`,
        `Pindah window — pakai Chainlink 60s TWAP resmi/terkalibrasi, tunggu verifikasi oracle`,
        ``,
        `Sisi: <b>${pos.side}</b> | Sementara: <b>${won ? 'WIN' : 'LOSS'}</b>`,
        `${closeAssetLabel}: $${btcPrice.toFixed(dec)} vs PTB: $${ptbValue.toFixed(dec)} (${diffStr}, ${gapPct}%)`,
        ``,
        `<i>fallbackVerifier cek oracle resmi ~5 menit (auto-koreksi jika beda)</i>`,
        pos.marketSlug ? `<a href="https://polymarket.com/event/${encodeURIComponent(pos.marketSlug)}">View Market</a>` : null,
      ].filter(Boolean).join('\n'), { key: `fallback:${pos.marketSlug ?? conditionId}` }).catch(e => log.debug(`Notify fallback settle: ${e.message}`));
    } else {
      const riskLabel = pctFromPtb < 0.001 ? '🔴 Gap sangat tipis (&lt;0.1%)' :
                        pctFromPtb < 0.005 ? '🟠 Gap tipis (&lt;0.5%)' :
                        pctFromPtb < 0.01  ? '🟡 Gap sedang (&lt;1%)' : '🟢 Gap cukup aman';
      log.warn(`Settlement price_fallback: ${closeAssetLabel} $${btcPrice.toFixed(dec)} vs PTB $${ptbValue.toFixed(dec)} (${diffStr}, ${gapPct}% gap, ${priceSource}) | ${riskLabel}`);
      notify('warn', [
        `⚠️ Settlement sementara (<b>${priceSource}</b> fallback)`,
        `TWAP close / oracle belum tersedia saat pindah window`,
        ``,
        `Sisi: <b>${pos.side}</b> | Sementara: <b>${won ? 'WIN' : 'LOSS'}</b>`,
        `${closeAssetLabel}: $${btcPrice.toFixed(dec)} vs PTB: $${ptbValue.toFixed(dec)} (${diffStr}, ${gapPct}%)`,
        `${riskLabel}`,
        ``,
        `<i>fallbackVerifier cek oracle resmi ~5 menit (auto-koreksi jika beda)</i>`,
        pos.marketSlug ? `<a href="https://polymarket.com/event/${encodeURIComponent(pos.marketSlug)}">View Market</a>` : null,
      ].filter(Boolean).join('\n'), { key: `fallback:${pos.marketSlug ?? conditionId}` }).catch(e => log.debug(`Notify fallback settle: ${e.message}`));
    }
  }

  // FINTECH: Round P&L to cents, net of the taker entry fee (matches positionTracker math).
  // Shared with the fallback verifier so a later correction re-books the same numbers.
  const pnl = computeSettlementPnl({
    won, size: pos.size, cost: pos.cost, price: pos?.price, isMaker: !!pos.isMaker,
  });
  _lastSettlementSource = source; // RC5: track for fast reconcile trigger
  log.info(`Position ${context} — ${outcome ?? '?'} → ${won ? 'WIN' : 'LOSS'} (${source})`);
  actions.settleTrade(won);
  actions.invalidateUsdcSync();
  // Fix: writeJournalEntry BEFORE clearEntrySnapshot — journal checks entrySnapshot in memory.
  // Calling clearEntrySnapshot first sets it to null + deletes disk file, causing writeJournalEntry
  // to find no snapshot and return early → no journal entry, no Telegram WIN/LOSS alert.
  actions.writeJournalEntry({
    outcome: won ? 'WIN' : 'LOSS',
    pnl,
    exitData: { outcome, source, btcPrice, priceToBeat: ptbValue, priceSource },
  });
  actions.clearEntrySnapshot(); // Deletes disk file; memory already cleared by writeJournalEntry
  if (!won) actions.recordLoss();
  if (outcome) actions.settlePrediction(pos.marketSlug, outcome);
  // A price_fallback / unknown result is provisional: hand the market to the
  // fallback verifier, which re-checks it against the real resolution and
  // corrects the journal row (and, in dry run, the bankroll) if Polymarket disagreed.
  if (isProvisionalSource(source) && pos.marketSlug) {
    actions.onFallbackSettled?.({ marketSlug: pos.marketSlug, conditionId: conditionId ?? null });
  }
  // Note: Telegram notification handled by tradeJournal._sendTradeAlert (called inside writeJournalEntry above).
  // Removed duplicate notifyTrade here — journal sends richer format with bankroll + MetEngine info.
  return { won, pnl, outcome, source };
}

/**
 * Settle an ARB position (guaranteed win).
 */
function settleArbPosition(pos, btcPrice, ptbValue, context, actions) {
  // Both legs were bought as a taker, and the entry fee (shares × 0.07 × p × (1−p)
  // per leg) is owed whichever leg wins — the same number positionTracker books.
  const legPrice = (legCost) => (legCost != null && pos.size > 0 ? legCost / pos.size : pos?.price);
  const fee = pos.arbUpCost != null && pos.arbDownCost != null
    ? Math.round((takerFee(pos.size, legPrice(pos.arbUpCost)) + takerFee(pos.size, legPrice(pos.arbDownCost))) * 100) / 100
    : takerFee(pos.size, pos?.price);
  const arbPnl = Math.round((pos.size - pos.cost - fee) * 100) / 100; // FINTECH: net of fee
  log.info(`ARB position settled (${context}) — guaranteed WIN | P&L: +$${arbPnl.toFixed(2)} (fee $${fee.toFixed(2)})`);
  actions.settleTrade(true);
  actions.invalidateUsdcSync();
  // Fix: writeJournalEntry BEFORE clearEntrySnapshot (same bug as settleRegularPosition).
  actions.writeJournalEntry({
    outcome: 'WIN', pnl: arbPnl,
    exitData: { btcPrice, priceToBeat: ptbValue },
  });
  actions.clearEntrySnapshot(); // Deletes disk file; memory already cleared by writeJournalEntry
  // Note: Telegram notification handled by tradeJournal._sendTradeAlert (called inside writeJournalEntry above).
  return { won: true, pnl: arbPnl, outcome: 'ARB_WIN', source: 'arb' };
}

/**
 * Resolve BTC price + price-to-beat for settlement.
 * @returns {{ btcPrice: number, priceSource: string, ptbValue: number|null, ptbRaw: number|null }}
 */
function resolveSettlementPrices(pos, slug, priceToBeat, getOraclePrice, getBinancePrice) {
  const oraclePrice = getOraclePrice();
  const wsPrice = getBinancePrice();
  // Never fall back to `pos.price`: that is the TOKEN's entry price (0-1), not a BTC price.
  // Compared with a ~$100k price-to-beat it always reads "BTC below the PTB" and would
  // book every UP as a loss and every DOWN as a win. With no BTC price at all the
  // fallback stays empty and the row is booked 'unknown' (provisional, re-verified).
  const btcPrice = oraclePrice || wsPrice || null;
  const priceSource = oraclePrice ? 'oracle' : wsPrice ? 'binance' : 'none';
  const ptbValue = priceToBeat.value;
  const ptbFresh = ptbValue != null && priceToBeat.slug === slug;
  return { btcPrice, priceSource, ptbValue: ptbFresh ? ptbValue : null, ptbRaw: ptbValue };
}

/**
 * Check double-settlement guard.
 * @returns {boolean} true if settlement should be skipped
 */
function isDoubleSettlement(pos, now, getLastSettled) {
  const ls = getLastSettled();
  return pos.marketSlug === ls.slug && (now - ls.ts) < 30_000;
}

/**
 * Handle market expiry.
 * @param {Object} params - { pos, currentMarketSlug, currentConditionId, priceToBeat, now }
 * @param {Object} deps - { getLastSettled, setLastSettled, getOraclePrice, getBinancePrice }
 * @param {Object} actions - Side-effect callbacks
 */
export async function handleExpiry({ pos, currentMarketSlug, currentConditionId, priceToBeat, now }, deps, actions, opts = {}) {
  if (isDoubleSettlement(pos, now, deps.getLastSettled)) {
    log.warn(`Double settlement prevented for ${pos.marketSlug} (settled ${((now - deps.getLastSettled().ts) / 1000).toFixed(0)}s ago)`);
    if (!pos.settled) actions.unwindPosition();
    return;
  }

  if (pos.marketSlug !== currentMarketSlug) return;

  const { btcPrice, priceSource, ptbValue, ptbRaw } = resolveSettlementPrices(
    pos, currentMarketSlug, priceToBeat, deps.getOraclePrice, deps.getBinancePrice
  );
  const conditionId = pos.conditionId ?? currentConditionId;

  if (pos.side === 'ARB') {
    settleArbPosition(pos, btcPrice, ptbRaw, 'expired', actions);
  } else {
    await settleRegularPosition(pos, conditionId, btcPrice, ptbValue, priceSource, 'expired', actions, opts);
  }
  deps.setLastSettled(pos.marketSlug, Date.now());
}

/**
 * Handle market switch settlement.
 * @param {Object} params - { pos, oldSlug, currentConditionId, priceToBeat, now }
 * @param {Object} deps - { getLastSettled, setLastSettled, getOraclePrice, getBinancePrice }
 * @param {Object} actions - Side-effect callbacks
 * @param {Object} [opts] - Options: { signal: AbortSignal }
 */
export async function handleSwitch({ pos, oldSlug, currentConditionId, priceToBeat, now }, deps, actions, opts = {}) {
  if (isDoubleSettlement(pos, now, deps.getLastSettled)) {
    log.warn(`Double settlement prevented on switch for ${pos.marketSlug} (settled ${((now - deps.getLastSettled().ts) / 1000).toFixed(0)}s ago)`);
    if (!pos.settled) actions.unwindPosition();
    return;
  }

  if (pos.marketSlug !== oldSlug) return;

  const { btcPrice, priceSource, ptbValue, ptbRaw } = resolveSettlementPrices(
    pos, oldSlug, priceToBeat, deps.getOraclePrice, deps.getBinancePrice
  );
  const conditionId = pos.conditionId ?? currentConditionId;

  if (pos.side === 'ARB') {
    settleArbPosition(pos, btcPrice, ptbRaw, 'switched', actions);
  } else {
    await settleRegularPosition(pos, conditionId, btcPrice, ptbValue, priceSource, 'switched', actions, opts);
  }
  deps.setLastSettled(pos.marketSlug, Date.now());
}

/**
 * Handle stale position recovery (bot restart with position from past market).
 * @param {Object} params - { pos, currentMarketSlug }
 * @param {Object} deps - { getOraclePrice, getBinancePrice }
 * @param {Object} actions - Side-effect callbacks including setLastSettled
 * @param {Object} [opts] - Options: { signal: AbortSignal }
 */
export async function handleStalePosition({ pos, currentMarketSlug, now }, deps, actions, opts = {}) {
  // Double-settlement guard
  if (now && deps.getLastSettled && isDoubleSettlement(pos, now ?? Date.now(), deps.getLastSettled)) {
    log.warn(`Double settlement prevented for stale ${pos.marketSlug}`);
    if (!pos.settled) actions.unwindPosition();
    return;
  }

  log.warn(`STALE POSITION detected: ${pos.side} on ${pos.marketSlug} (current market: ${currentMarketSlug})`);

  // An ARB holds both tokens, so it never goes through the oracle's UP/DOWN comparison
  // (side 'ARB' equals neither outcome and would be booked as a loss). Settle it the
  // same way expiry does.
  if (pos.side === 'ARB') {
    settleArbPosition(pos, null, null, 'stale', actions);
    actions.setLastSettled(pos.marketSlug, Date.now());
    return;
  }

  const oracleCondId = pos.conditionId;
  if (oracleCondId) {
    // Has conditionId → try oracle settlement
    const oraclePrice = deps.getOraclePrice();
    const btcPrice = oraclePrice || deps.getBinancePrice();
    const { won, outcome, source } = await settleViaOracle(pos, oracleCondId, btcPrice, null, opts);
    log.info(`Stale position settled: ${outcome ?? '?'} → ${won ? 'WIN' : 'LOSS'} (${source})`);
    // H7: same fee math as settleRegularPosition (shared with the fallback verifier).
    const stalePnl = computeSettlementPnl({
      won, size: pos.size, cost: pos.cost, price: pos?.price, isMaker: !!pos.isMaker,
    });
    actions.settleTrade(won);
    actions.invalidateUsdcSync();
    // Fix: writeJournalEntry BEFORE clearEntrySnapshot (same bug as settleRegularPosition).
    actions.writeJournalEntry({
      outcome: won ? 'WIN' : 'LOSS',
      pnl: stalePnl,
      exitData: { outcome, source, staleRecovery: true },
    });
    actions.clearEntrySnapshot(); // Deletes disk file; memory already cleared by writeJournalEntry
    if (!won) actions.recordLoss();
    if (outcome) actions.settlePrediction(pos.marketSlug, outcome);
    // No PTB for a stale position, so an unresolved oracle books it as an evidence-free
    // LOSS ('unknown'): provisional, hand it to the verifier like price_fallback.
    if (isProvisionalSource(source) && pos.marketSlug) {
      actions.onFallbackSettled?.({ marketSlug: pos.marketSlug, conditionId: oracleCondId });
    }
    actions.setLastSettled(pos.marketSlug, Date.now());
    return;
  }

  if (!pos.fillConfirmed) {
    // No conditionId + fill never confirmed → order likely never filled → unwind
    log.warn('Stale position has no conditionId and fill was never confirmed — unwinding (returning $' + pos.cost.toFixed(2) + ')');
    actions.unwindPosition();
    actions.invalidateUsdcSync();
    actions.clearEntrySnapshot();
    actions.writeJournalEntry({ outcome: 'UNWIND', pnl: 0, exitData: { staleRecovery: true, reason: 'no_conditionId_no_fill' } });
    return;
  }

  // Fill confirmed but no conditionId — try Gamma API lookup by slug
  log.warn('Stale position has no conditionId but fill confirmed — attempting Gamma API lookup');
  const gammaMarket = await fetchGammaMarketBySlug(pos.marketSlug, { timeoutMs: 5000 });
  const fetchedConditionId = gammaMarket?.conditionId ?? gammaMarket?.condition_id ?? null;
  if (fetchedConditionId) log.info(`Gamma API found conditionId for stale position: ${fetchedConditionId}`);

  if (fetchedConditionId) {
    const oraclePrice = deps.getOraclePrice();
    const btcPrice = oraclePrice || deps.getBinancePrice();
    const { won, outcome, source } = await settleViaOracle(pos, fetchedConditionId, btcPrice, null, opts);
    // H7: same fee math as settleRegularPosition (shared with the fallback verifier).
    const gammaPnl = computeSettlementPnl({
      won, size: pos.size, cost: pos.cost, price: pos?.price, isMaker: !!pos.isMaker,
    });
    log.info(`Stale position (Gamma lookup) settled: ${outcome ?? '?'} → ${won ? 'WIN' : 'LOSS'} (${source})`);
    actions.settleTrade(won);
    actions.invalidateUsdcSync();
    // writeJournalEntry BEFORE clearEntrySnapshot — the journal reads the in-memory
    // snapshot, so clearing first silently dropped the row (same bug as settleRegularPosition).
    actions.writeJournalEntry({
      outcome: won ? 'WIN' : 'LOSS',
      pnl: gammaPnl,
      exitData: { outcome, source, staleRecovery: true, reason: 'gamma_lookup' },
    });
    actions.clearEntrySnapshot();
    if (!won) actions.recordLoss();
    if (outcome) actions.settlePrediction(pos.marketSlug, outcome);
    if (isProvisionalSource(source) && pos.marketSlug) {
      actions.onFallbackSettled?.({ marketSlug: pos.marketSlug, conditionId: fetchedConditionId });
    }
  } else {
    // Truly no conditionId available → settle as LOSS (conservative)
    log.warn('Stale position: Gamma API lookup failed — settling as LOSS (conservative)');
    actions.settleTrade(false);
    actions.invalidateUsdcSync();
    actions.writeJournalEntry({
      outcome: 'LOSS', pnl: Math.round(-pos.cost * 100) / 100,
      exitData: { outcome: null, source: 'unknown', staleRecovery: true, reason: 'no_conditionId_fill_confirmed' },
    });
    actions.clearEntrySnapshot();
    actions.recordLoss();
    if (pos.marketSlug) actions.onFallbackSettled?.({ marketSlug: pos.marketSlug, conditionId: null });
  }
  actions.setLastSettled(pos.marketSlug, Date.now());
}
