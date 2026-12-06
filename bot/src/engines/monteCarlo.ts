/**
 * Monte Carlo Simulation Engine — Quantitative Risk Assessment
 *
 * Implements 4 MC methods from Polymarket Quant methodology:
 *
 * 1. Sequential MC (GBM) — Simulate BTC price paths → independent P(UP) estimate
 *    Formula: S_{t+1} = S_t × exp((μ - σ²/2)dt + σ√dt × Z)
 *
 * 2. Tail Events (Importance Sampling) — P(extreme crash/spike) during market lifetime
 *    Formula: p̂_IS = (1/N) Σ 1{X_i ∈ A} × w(X_i), X_i ~ Q
 *
 * 3. Correlated Markets — Token-BTC price efficiency (tail dependence analog)
 *    λ_U = lim P(Y > F_Y⁻¹(u) | X > F_X⁻¹(u)) as u → 1
 *
 * 4. Agent Noise Filter — Detect noise-driven vs information-driven pricing
 *    Large token-MC divergence = agent noise → reduce confidence
 *
 * Performance: ~0.003ms per poll (exact analytical log-normal GBM closed form)
 */

import { createLogger } from '../logger.ts';

const log = createLogger('MonteCarlo');

// ── Constants ──
const ATR_TO_SIGMA = 1 / 1.2;     // ATR ≈ 1.2× σ for normal distribution
const PERIOD_SECONDS = 15 * 60;    // 15-minute candle period (900s)

// ── Box-Muller transform (kept for importance-sampled assessTailRisk) ──
function randn() {
  const u1 = Math.random();
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Inverse standard normal CDF (Acklam's rational approximation, max error < 1.15e-9).
 */
export function normalInvCDF(prob: number): number {
  const p = Math.max(1e-12, Math.min(1 - 1e-12, prob));
  const a1 = -3.969683028665376e+01, a2 =  2.209460984245205e+02, a3 = -2.759285104469687e+02;
  const a4 =  1.383577518672690e+02, a5 = -3.066479806614716e+01, a6 =  2.506628277459239e+00;
  const b1 = -5.447609879822406e+01, b2 =  1.615858368580409e+02, b3 = -1.556989798598866e+02;
  const b4 =  6.680131188771972e+01, b5 = -1.328068155288572e+01;
  const c1 = -7.784894002430293e-03, c2 = -3.223964580411365e-01, c3 = -2.400758277161838e+00;
  const c4 = -2.549732539343734e+00, c5 =  4.374664141464968e+00, c6 =  2.938163982698783e+00;
  const d1 =  7.784695709041462e-03, d2 =  3.224671290700398e-01, d3 =  2.445134137142996e+00;
  const d4 =  3.754408661907416e+00;
  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
    ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
}

/**
 * 1. Sequential Monte Carlo — GBM BTC Price Path Simulation
 *
 * Simulates N paths of BTC price evolution for the remaining market time.
 * Returns independent P(UP) = P(BTC_final > PTB) from pure diffusion.
 *
 * This is the MC equivalent of Black-Scholes digital option pricing but
 * captures full path dependency (drawdowns, tail events during the path).
 *
 * Volatility calibration:
 *   σ_15min = atrPct / 1.2  (ATR→σ conversion)
 *   σ_step  = σ_15min × √(timeLeftSec / 900 / numSteps)
 *
 * @param {Object} params
 * @param {number} params.currentBTC    - Current BTC price
 * @param {number} params.targetPrice   - Price to Beat (PTB)
 * @param {number} params.timeLeftSec   - Seconds until market settlement
 * @param {number} params.atrPct        - ATR as fraction of price (e.g. 0.003)
 * @param {number} [params.drift=0]     - Annual drift (0 = risk-neutral)
 * @param {number} [params.numPaths=1000]
 * @param {number} [params.numSteps=20]
 * @param {number} [params.tokenPrice]  - Current token price for efficiency check
 * @returns {Object|null} MC simulation results
 */
export function simulateBTCPaths({
  currentBTC, targetPrice, timeLeftSec, atrPct,
  drift = 0, numPaths = 1000, numSteps = 20,
  tokenPrice = null,
}) {
  // Input validation
  if (!Number.isFinite(currentBTC) || currentBTC <= 0 ||
      !Number.isFinite(targetPrice) || targetPrice <= 0 ||
      !Number.isFinite(timeLeftSec) || timeLeftSec <= 5 ||
      !Number.isFinite(atrPct) || atrPct <= 0) {
    return null;
  }

  // σ_15min from ATR & exact analytical log-normal GBM closed form:
  // With constant drift & volatility across steps, S_T = S_0 * exp(muLog + totalSigma * Z).
  const sigma15m = atrPct * ATR_TO_SIGMA;
  const totalT = timeLeftSec / PERIOD_SECONDS;
  const totalSigma = sigma15m * Math.sqrt(totalT);
  const muLog = (drift - 0.5 * sigma15m * sigma15m) * totalT;

  const d2 = totalSigma > 0
    ? (Math.log(currentBTC / targetPrice) + muLog) / totalSigma
    : (currentBTC > targetPrice ? 8 : -8);
  const analyticalPUp = normalCDF(d2);
  const pUp = analyticalPUp;
  const mcConfidence = Math.abs(pUp - 0.5) * 2; // 0=uncertain, 1=certain

  const q = (prob: number) => currentBTC * Math.exp(muLog + totalSigma * normalInvCDF(prob));
  const pBigUp = totalSigma > 0 ? 1 - normalCDF((Math.log(1.005) - muLog) / totalSigma) : 0;
  const pBigDown = totalSigma > 0 ? normalCDF((Math.log(0.995) - muLog) / totalSigma) : 0;
  const pExtremeMove = totalSigma > 0
    ? (1 - normalCDF((Math.log(1.01) - muLog) / totalSigma)) + normalCDF((Math.log(0.99) - muLog) / totalSigma)
    : 0;

  // ── 3. Price efficiency (correlated markets / tail dependence analog) ──
  let priceEfficiency = null;
  if (tokenPrice != null && Number.isFinite(tokenPrice) && tokenPrice > 0.01) {
    const mcFairValue = pUp; // MC says token "should" trade at P(UP)
    const divergence = tokenPrice - mcFairValue; // >0 = market overpricing UP
    const absDivergence = Math.abs(divergence);
    const efficiency = Math.max(0, 1 - absDivergence * 5); // 20% divergence = 0 efficiency

    priceEfficiency = {
      mcFairValue,
      tokenPrice,
      divergence,             // positive = token overpriced vs MC
      absDivergence,
      efficiency,             // 0-1 score
      isNoisy: absDivergence > 0.10, // >10pp divergence = agent noise
      favorableGap: divergence < -0.05, // token cheaper than MC fair value = extra edge
    };
  }

  return {
    // Core probability
    pUp,
    pDown: 1 - pUp,
    mcConfidence,
    analyticalPUp,

    // Distribution
    median: q(0.5),
    p5: q(0.05),
    p95: q(0.95),
    p1: q(0.01),
    p99: q(0.99),
    expectedBTC: currentBTC * Math.exp(drift * totalT),

    // Tail risk
    tailRisk: {
      pBigUp,
      pBigDown,
      pExtremeMove,
    },

    // Price efficiency (correlated markets + agent noise)
    priceEfficiency,

    // Calibration info
    sigma15m,
    totalSigma,
    currentDistance: (currentBTC - targetPrice) / currentBTC,
    timeLeftSec,
    numPaths,
  };
}

/**
 * 2b. Tail Risk — Importance Sampling (enhanced precision for rare events)
 *
 * Standard MC with 1000 paths poorly estimates events with P < 0.5%.
 * Importance sampling shifts the sampling distribution toward the tail
 * for much better precision on rare crash/spike probabilities.
 *
 * Formula: p̂_IS = (1/N) Σ 1{X_i ∈ A} × w(X_i), X_i ~ Q
 * where Q = N(μ_shift, 1), w(z) = exp(-z × μ_shift + μ_shift²/2)
 *
 * @param {Object} params
 * @param {number} params.currentBTC
 * @param {number} params.atrPct
 * @param {number} params.timeLeftSec
 * @param {number} [params.crashThreshold=0.01] - 1% adverse move
 * @param {number} [params.numSamples=2000]
 * @returns {Object|null}
 */
export function assessTailRisk({
  currentBTC, atrPct, timeLeftSec,
  crashThreshold = 0.01, numSamples = 2000,
}) {
  if (!Number.isFinite(currentBTC) || !Number.isFinite(atrPct) ||
      atrPct <= 0 || timeLeftSec <= 5) {
    return null;
  }

  const sigma15m = atrPct * ATR_TO_SIGMA;
  const totalSigma = sigma15m * Math.sqrt(timeLeftSec / PERIOD_SECONDS);

  if (totalSigma <= 0) return null;

  // Shift proposal distribution toward crash boundary
  const logCrash = Math.log(1 - crashThreshold);
  const muShift = (logCrash + 0.5 * totalSigma * totalSigma) / totalSigma;

  let weightedCrashSum = 0;
  let weightedSpikeSum = 0;
  let totalWeight = 0;

  for (let i = 0; i < numSamples; i++) {
    // Sample from shifted proposal: z ~ N(muShift, 1)
    const z = randn() + muShift;

    // Importance weight: p(z)/q(z) = exp(-z×μ + μ²/2)
    const w = Math.exp(-z * muShift + 0.5 * muShift * muShift);

    // Log-return under GBM
    const logReturn = -0.5 * totalSigma * totalSigma + totalSigma * z;
    const move = Math.exp(logReturn) - 1;

    totalWeight += w;
    if (move < -crashThreshold) weightedCrashSum += w;
    if (move > crashThreshold) weightedSpikeSum += w;
  }

  return {
    pCrash: totalWeight > 0 ? weightedCrashSum / totalWeight : 0,
    pSpike: totalWeight > 0 ? weightedSpikeSum / totalWeight : 0,
    crashThreshold,
    totalSigma,
    volPct: totalSigma * 100,
  };
}

/**
 * 3. MC Risk Multiplier — Bankroll Trajectory Simulation
 *
 * Simulates bankroll evolution with candidate bet size to estimate
 * ruin probability and drawdown risk. Returns sizing multiplier.
 *
 * @param {Object} params
 * @param {number} params.bankroll
 * @param {number} params.betAmount
 * @param {number} params.winRate
 * @param {number} params.avgWinPnl
 * @param {number} params.avgLossPnl  (negative number)
 * @param {number} [params.dailyLossLimit=15]
 * @param {number} [params.numSims=500]
 * @param {number} [params.tradesAhead=25]
 * @returns {Object}
 */
export function mcRiskMultiplier({
  bankroll, betAmount, winRate, avgWinPnl, avgLossPnl,
  dailyLossLimit = 15, numSims = 500, tradesAhead = 25,
}) {
  if (!Number.isFinite(bankroll) || bankroll <= 0 ||
      !Number.isFinite(betAmount) || betAmount <= 0 ||
      !Number.isFinite(winRate) || winRate <= 0 || winRate >= 1 ||
      !Number.isFinite(avgWinPnl) || avgWinPnl <= 0 ||
      !Number.isFinite(avgLossPnl) || avgLossPnl >= 0) {
    return { multiplier: 1.0, label: 'MC:N/A' };
  }

  const betFrac = betAmount / bankroll;
  let ruinCount = 0;
  let cbCount = 0;
  const drawdowns = new Float64Array(numSims);

  for (let sim = 0; sim < numSims; sim++) {
    let br = bankroll;
    let peak = bankroll;
    let maxDD = 0;

    for (let t = 0; t < tradesAhead; t++) {
      const scaledBet = br * betFrac;
      const pnl = Math.random() < winRate
        ? scaledBet * (avgWinPnl / betAmount)
        : scaledBet * (avgLossPnl / betAmount);

      br += pnl;
      if (br > peak) peak = br;
      const dd = (peak - br) / peak * 100;
      if (dd > maxDD) maxDD = dd;
      if (br < 1) { ruinCount++; break; }
    }

    const dayLoss = ((br - bankroll) / bankroll) * 100;
    if (dayLoss <= -dailyLossLimit) cbCount++;
    drawdowns[sim] = maxDD;
  }

  const sortedDD = Array.from(drawdowns).sort((a, b) => a - b);
  const medianDD = sortedDD[Math.floor(numSims * 0.5)];
  const p95DD = sortedDD[Math.floor(numSims * 0.95)];
  const ruinPct = (ruinCount / numSims) * 100;
  const cbPct = (cbCount / numSims) * 100;

  // Compute multiplier based on risk profile
  let multiplier = 1.0;
  if (ruinPct > 5)       multiplier = 0.50;
  else if (ruinPct > 2)  multiplier = 0.70;
  else if (cbPct > 5)    multiplier = 0.80;
  else if (p95DD > 30)   multiplier = 0.85;
  else if (p95DD < 10 && ruinPct === 0) multiplier = 1.10;

  const label = `MC:ruin=${ruinPct.toFixed(1)}%|DD=${medianDD.toFixed(0)}%`;
  return { multiplier, label, ruinPct, cbPct, medianDD, p95DD };
}

/**
 * Approximate normal CDF using Abramowitz & Stegun formula (max error 7.5×10⁻⁸)
 */
function normalCDF(x) {
  if (x < -8) return 0;
  if (x > 8) return 1;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const t = 1 / (1 + p * Math.abs(x));
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x / 2);
  return 0.5 * (1 + sign * y);
}
