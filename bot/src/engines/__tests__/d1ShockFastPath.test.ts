import { describe, test, expect, vi } from 'vitest';
import { executeDirectionalTrade } from '../tradePipeline.ts';

describe('D1 shock FOK fast-path in executeDirectionalTrade', () => {
  test('executes immediately on d1Shock.fire without multi-poll stability hold or legacy applyTradeFilters block', async () => {
    const applyTradeFilters = vi.fn(() => ({ pass: false, reasons: ['Thin edge: 3.5% < 6.0% min'], sessionQuality: 1 }));
    const isSignalStable = vi.fn(() => false);
    const recordTrade = vi.fn();
    const captureEntrySnapshot = vi.fn();

    const executed = await executeDirectionalTrade({
      rec: { action: 'ENTER', side: 'UP', confidence: 'SHOCK_FOK', phase: 'MID', reason: 'D1 shock FOK', edge: 0.042 },
      betSide: 'UP',
      betMarketPrice: 0.42,
      betEnsembleProb: 0.48,
      betSizing: { shouldBet: true, betAmount: 3.0, kellyPct: 0.03, rationale: 'D1 shock FOK' },
      edge: { edgeUp: 0.042, edgeDown: -0.042, bestEdge: 0.042, spreadPenaltyUp: 0, spreadPenaltyDown: 0 },
      ensembleUp: 0.48,
      timeAware: { adjustedUp: 0.48 },
      mlResult: { available: true, mlProbUp: 0.48, mlConfidence: 0.04, mlSide: 'DOWN' },
      mlAgreesWithRules: false,
      regimeInfo: { regime: 'moderate' },
      poly: { tokens: { upTokenId: 'tok-up', downTokenId: 'tok-dn' } },
      marketSlug: 'btc-updown-15m-1797854400',
      currentConditionId: 'cond-1',
      priceToBeat: { value: 45000, source: 'chainlink_twap' },
      lastPrice: 45020,
      settlePrice: 45015,
      timeLeftMin: 8.0,
      dryRun: true,
      signalConfirmCount: 0,
      recentFlipCount: 0,
      tiltMarketsLeft: 0,
      tiltMlConfMin: 0.5,
      rsiNow: 50, rsiSlope: 0, macd: null, vwapDist: 0, vwapSlope: 0,
      bb: null, atr: null, stochRsi: null, emaCross: null, volDelta: null,
      consec: { color: 'green', count: 1 }, delta1m: 0, delta3m: 0, orderbookSignal: null,
      orderbookUp: {
        bestBid: 0.41, bestAsk: 0.42, spread: 0.01,
        bidLiquidity: 200, askLiquidity: 200,
        bidSize: 200, askSize: 200,
        topAsks: [[0.42, 200]],
      },
      orderbookDown: {
        bestBid: 0.57, bestAsk: 0.58, spread: 0.01,
        bidLiquidity: 200, askLiquidity: 200,
        bidSize: 200, askSize: 200,
        topAsks: [[0.58, 200]],
      },
      marketUp: 0.42,
      marketDown: 0.58,
      obFlow: null,
      smartFlowSignal: null,
      mcResult: { pUp: 0.2, pDown: 0.8, currentDistance: 0, totalSigma: 0.01, tailRisk: { pBigUp: 0.5, pBigDown: 0.5 } },
      d1Shock: {
        fire: true,
        side: 'UP',
        edge: 0.042,
        isUnderdog: true,
        executionMode: 'FOK',
        ask: 0.42,
        reqShares: 23.8,
        reason: 'shock_fok',
      },
    }, {
      updateConfirmation: vi.fn(),
      isSignalStable,
      getInstabilityReasons: vi.fn(() => ['confirm 1/20']),
      applyTradeFilters,
      checkFlowAlignment: vi.fn(() => ({ aligned: true, multiplier: 1 })),
      validatePrice: vi.fn(() => ({ valid: true })),
      validateTrade: vi.fn(() => ({ valid: true })),
      getBankroll: () => 100,
      getPeakBankroll: () => 100,
      getAvailableBankroll: () => 100,
      getConsecutiveLosses: () => 0,
      hasOpenPosition: () => false,
      setPendingCost: vi.fn(),
      placeBuyOrder: vi.fn(),
      recordTrade,
      confirmFill: vi.fn(),
      trackOrderPlacement: vi.fn(),
      recordTradeForMarket: vi.fn(),
      captureEntrySnapshot,
      recordPrediction: vi.fn(),
      recordTradeTimestamp: vi.fn(),
      setEntryRegime: vi.fn(),
      notifyTrade: null,
      updateConditionalApproval: null,
      querySmartMoney: null,
      getLastBookQuoteMs: () => Date.now(),
    });

    expect(executed).toBe(true);
    expect(isSignalStable).not.toHaveBeenCalled();
    expect(applyTradeFilters).not.toHaveBeenCalled();
    expect(recordTrade).toHaveBeenCalledTimes(1);
    expect(recordTrade.mock.calls[0][0]).toMatchObject({ side: 'UP', isMaker: false });
    expect(captureEntrySnapshot.mock.calls[0][0]).toMatchObject({
      d1Shock: true,
      d1ShockNetEdge: 0.042,
      d1ShockUnderdog: true,
      fillModel: 'fok_limit',
    });
  });
});
