/**
 * Sub-second event-driven shock evaluator for the stationary 1 Hz D1 model.
 *
 * Enforces Taker FOK execution ONLY — never passive `postOnly` Maker on
 * directional shocks (verified -6.81% to -7.75% ROI from adverse selection).
 * Supports best-side underdog signals and true L1 full-fill depth checks.
 */

export interface ShockTriggerInput {
  /** D1 model predicted P(UP) in (0, 1), or null if unavailable. */
  probUp: number | null;
  /** Live CLOB best ask for UP token in (0, 1). */
  upAsk: number | null;
  /** Live CLOB best ask for DOWN token in (0, 1). */
  dnAsk: number | null;
  /** Live CLOB L1 ask depth (shares) for UP token. */
  upAskSize: number | null;
  /** Live CLOB L1 ask depth (shares) for DOWN token. */
  dnAskSize: number | null;
  /** Binance 3-second return in basis points (signed). */
  btcRet3sBps: number;
  /** CLOB V2 taker fee rate (default 0.05 for BTC 15m). */
  takerFeeRate?: number;
  /** Minimum fee-adjusted net edge to fire (default 0.03 = 3 cents; applies to underdogs when favoriteMinEdge is set). */
  minEdge?: number;
  /** Optional higher minimum fee-adjusted net edge for favorites (P >= 0.5). Defaults to `minEdge`. */
  favoriteMinEdge?: number;
  /** Minimum absolute 3s BTC shock in bps (default 4 bp). */
  minShockBps?: number;
  /** Target USD stake for TRUE L1 full-fill depth check (default $10). */
  stakeUsd?: number;
  /** Minimum order size in shares (default 5 shares). */
  minShares?: number;
  /** Tradable ask bounds (default [0.15, 0.85]). */
  priceMin?: number;
  priceMax?: number;
}

export interface ShockTriggerDecision {
  fire: boolean;
  side: 'UP' | 'DOWN' | null;
  /** Fee-adjusted net edge on the selected side (prob - ask - fee). */
  edge: number;
  /** True when buying the market underdog (model P < 0.5 for UP, or P > 0.5 for DOWN? No: side prob < 0.5). */
  isUnderdog: boolean;
  /** Always 'FOK' — passive postOnly Maker is strictly forbidden on directional shocks. */
  executionMode: 'FOK';
  ask: number | null;
  reqShares: number;
  reason: string;
}

function takerBreakEven(ask: number, feeRate: number): number {
  return ask + feeRate * ask * (1 - ask);
}

export function evaluateShockTrigger(input: ShockTriggerInput): ShockTriggerDecision {
  const takerFeeRate = input.takerFeeRate ?? 0.05;
  const minEdge = input.minEdge ?? 0.03;
  const favoriteMinEdge = input.favoriteMinEdge ?? minEdge;
  const minShockBps = input.minShockBps ?? 4;
  const stakeUsd = input.stakeUsd ?? 10;
  const minShares = input.minShares ?? 5;
  const priceMin = input.priceMin ?? 0.15;
  const priceMax = input.priceMax ?? 0.85;

  const noFire = (reason: string, side: 'UP' | 'DOWN' | null = null, edge = 0, isUnderdog = false, ask: number | null = null, reqShares = 0): ShockTriggerDecision => ({
    fire: false,
    side,
    edge,
    isUnderdog,
    executionMode: 'FOK',
    ask,
    reqShares,
    reason,
  });

  if (input.probUp == null || !Number.isFinite(input.probUp) || input.probUp <= 0 || input.probUp >= 1) {
    return noFire('invalid_prob');
  }
  if (!Number.isFinite(input.btcRet3sBps) || Math.abs(input.btcRet3sBps) < minShockBps) {
    return noFire('shock_below_threshold');
  }

  const pUp = input.probUp;
  const pDn = 1 - pUp;

  type Candidate = {
    side: 'UP' | 'DOWN';
    prob: number;
    ask: number;
    askSize: number;
    edge: number;
    isUnderdog: boolean;
  };
  const candidates: Candidate[] = [];

  if (
    input.upAsk != null &&
    Number.isFinite(input.upAsk) &&
    input.upAsk >= priceMin &&
    input.upAsk <= priceMax
  ) {
    const be = takerBreakEven(input.upAsk, takerFeeRate);
    candidates.push({
      side: 'UP',
      prob: pUp,
      ask: input.upAsk,
      askSize: input.upAskSize != null && Number.isFinite(input.upAskSize) ? input.upAskSize : 0,
      edge: pUp - be,
      isUnderdog: pUp < 0.5,
    });
  }

  if (
    input.dnAsk != null &&
    Number.isFinite(input.dnAsk) &&
    input.dnAsk >= priceMin &&
    input.dnAsk <= priceMax
  ) {
    const be = takerBreakEven(input.dnAsk, takerFeeRate);
    candidates.push({
      side: 'DOWN',
      prob: pDn,
      ask: input.dnAsk,
      askSize: input.dnAskSize != null && Number.isFinite(input.dnAskSize) ? input.dnAskSize : 0,
      edge: pDn - be,
      isUnderdog: pDn < 0.5,
    });
  }

  if (candidates.length === 0) {
    return noFire('ask_out_of_bounds');
  }

  // Best-side selection (supports stale underdog asks as well as favorites).
  candidates.sort((a, b) => b.edge - a.edge);
  const best = candidates[0];

  const reqEdge = best.isUnderdog ? minEdge : favoriteMinEdge;
  if (best.edge < reqEdge) {
    return noFire('edge_below_min', best.side, best.edge, best.isUnderdog, best.ask, 0);
  }

  // TRUE L1 full-fill depth check: require full stake shares (at least minShares) at L1 ask.
  const reqShares = Math.max(minShares, stakeUsd / Math.max(best.ask, 0.05));
  if (best.askSize < reqShares) {
    return noFire('insufficient_l1_depth', best.side, best.edge, best.isUnderdog, best.ask, reqShares);
  }

  return {
    fire: true,
    side: best.side,
    edge: best.edge,
    isUnderdog: best.isUnderdog,
    executionMode: 'FOK',
    ask: best.ask,
    reqShares,
    reason: best.isUnderdog ? 'shock_fok_underdog' : 'shock_fok_favorite',
  };
}
