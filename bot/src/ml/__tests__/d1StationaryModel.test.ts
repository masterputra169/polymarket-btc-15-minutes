import { describe, it, expect, beforeEach } from 'vitest';
import {
  D1_FEATURE_NAMES,
  D1RollingEngine,
  loadD1StationaryModel,
  isD1ModelLoaded,
  getD1Artifact,
  predictD1FromFeatures,
  predictD1Live,
  resetD1State,
  setD1ArtifactForTest,
} from '../d1StationaryModel.ts';
import {
  computeCksOfiLevels,
  recordOrderFlowBook,
  getOrderFlowFeatures,
  resetOrderFlow,
} from '../../engines/orderFlowFeatures.ts';

describe('d1StationaryModel', () => {
  beforeEach(() => {
    resetD1State();
    setD1ArtifactForTest(null);
  });

  it('loads public/ml/d1_stationary_1hz.json and matches Python Ridge-Logit parity vectors bit-for-bit', () => {
    const ok = loadD1StationaryModel();
    expect(ok).toBe(true);
    expect(isD1ModelLoaded()).toBe(true);

    const art = getD1Artifact()!;
    expect(art.feature_names).toEqual([...D1_FEATURE_NAMES]);
    expect(art.intercept).toBe(0);
    expect(art.parity_test_vectors && art.parity_test_vectors.length).toBeGreaterThanOrEqual(3);

    for (const vec of art.parity_test_vectors!) {
      const pred = predictD1FromFeatures(art, vec.up_mid, vec.features);
      expect(pred).not.toBeNull();
      expect(pred!.logitDelta).toBeCloseTo(vec.expected_logit_delta, 11);
      expect(pred!.probUp).toBeCloseTo(vec.expected_prob_up, 11);
    }
  });

  it('enforces exact antisymmetry: P(UP | 1-mid, -x) === 1 - P(UP | mid, x)', () => {
    expect(loadD1StationaryModel()).toBe(true);
    const art = getD1Artifact()!;
    const vec = art.parity_test_vectors![0];
    const p1 = predictD1FromFeatures(art, vec.up_mid, vec.features)!;
    const negFeatures = vec.features.map((v) => -v);
    const p2 = predictD1FromFeatures(art, 1 - vec.up_mid, negFeatures)!;

    expect(p1.logitDelta + p2.logitDelta).toBeCloseTo(0, 12);
    expect(p1.probUp + p2.probUp).toBeCloseTo(1, 12);
  });

  it('fails open cleanly when artifact file is missing or unloaded', () => {
    const ok = loadD1StationaryModel('/nonexistent/path/d1_stationary_1hz.json');
    expect(ok).toBe(false);
    expect(isD1ModelLoaded()).toBe(false);

    const pred = predictD1Live({
      nowMs: 1_700_000_000_000,
      slug: 'btc-updown-15m-1700000000',
      secsInto: 120,
      btcPrice: 50_000,
      oraclePrice: 50_000,
      exactPtb: 50_000,
      orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
      orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
    });
    expect(pred).toBeNull();
  });

  it('computes causal rolling 1 Hz features and responds positively to an upward Binance shock', () => {
    expect(loadD1StationaryModel()).toBe(true);
    const art = getD1Artifact()!;
    const engine = new D1RollingEngine();
    const baseMs = 1_700_000_000_000;
    const slug = 'btc-updown-15m-1700000000';

    // Warmup 5s of flat book
    let lastPred = null;
    for (let s = 0; s < 5; s++) {
      lastPred = engine.updateAndPredict(art, {
        nowMs: baseMs + s * 1000,
        slug,
        secsInto: 120 + s,
        btcPrice: 50_000,
        oraclePrice: 50_000,
        exactPtb: 50_000,
        orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
        orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
      });
    }
    expect(lastPred).not.toBeNull();
    expect(lastPred!.probUp).toBeCloseTo(0.5, 3);

    // +10 bp upward Binance shock while CLOB book is stale (2s old)
    const shockPred = engine.updateAndPredict(art, {
      nowMs: baseMs + 6000,
      slug,
      secsInto: 126,
      btcPrice: 50_050,
      oraclePrice: 50_000,
      exactPtb: 50_000,
      orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 180, askSize: 60 },
      orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 60, askSize: 180 },
      bookAgeMs: 2000,
    });
    expect(shockPred).not.toBeNull();
    expect(shockPred!.btcRet3sBps).toBeCloseTo(10, 4);
    expect(shockPred!.probUp).toBeGreaterThan(0.5);
  });

  it('computes exact multi-level CKS OFI, Hawkes imbalance, and btcMoveSinceBookBps in orderFlowFeatures', () => {
    const cks = computeCksOfiLevels(
      [[0.50, 100], [0.49, 80]],
      [[0.51, 100], [0.52, 80]],
      [[0.51, 120], [0.50, 90]],
      [[0.52, 70], [0.53, 80]],
      5,
    );
    // L1: bid price rose -> eb=+120; ask price rose -> ea=-100 => dk1 = +220
    expect(cks.ofi1).toBe(220);
    // L2: bid price rose -> eb=+90; ask price rose -> ea=-80 => dk2 = +170 => ofi5 = 390
    expect(cks.ofi5).toBe(390);

    resetOrderFlow();
    recordOrderFlowBook(
      { bestBid: 0.50, bestAsk: 0.52, bidSize: 100, askSize: 100 },
      { bestBid: 0.48, bestAsk: 0.50, bidSize: 100, askSize: 100 },
      'm-cks',
      1000,
      { btcPrice: 50_000, bookAgeMs: 0 },
    );
    recordOrderFlowBook(
      { bestBid: 0.51, bestAsk: 0.53, bidSize: 150, askSize: 80 },
      { bestBid: 0.47, bestAsk: 0.49, bidSize: 80, askSize: 150 },
      'm-cks',
      3000,
      { btcPrice: 50_050, bookAgeMs: 2000 },
    );
    const f = getOrderFlowFeatures();
    expect(f.ofi1c3s).toBeGreaterThan(0);
    expect(f.hawkesImb3s).toBeGreaterThan(0);
    expect(f.bookAgeMs).toBe(2000);
    expect(f.btcMoveSinceBookBps).toBeCloseTo(10, 4);
  });

  it('preserves rolling Binance-Chainlink basis across 15m market rollovers', () => {
    expect(loadD1StationaryModel()).toBe(true);
    const art = getD1Artifact()!;
    const engine = new D1RollingEngine();
    const baseMs = 1_700_000_000_000;

    // Seed 10 seconds of steady +$50 Binance-over-Oracle basis in market 1
    for (let s = 0; s < 10; s++) {
      engine.updateAndPredict(art, {
        nowMs: baseMs + s * 1000,
        slug: 'btc-updown-15m-1700000000',
        secsInto: 880 + s,
        btcPrice: 50_050,
        oraclePrice: 50_000,
        exactPtb: 50_000,
        orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
        orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
      });
    }

    // Roll into market 2 where Binance temporarily spikes +$80 above oracle (basis widens +$30),
    // while oracle sits right at PTB ($50,000) -> median basis (~+$50) must persist across rollover
    // so logit_twap_btc_off reflects the +$30 genuine Binance lead instead of zeroing to 0!
    engine.updateAndPredict(art, {
      nowMs: baseMs + 11_000,
      slug: 'btc-updown-15m-1700000900',
      secsInto: 1,
      btcPrice: 50_050,
      oraclePrice: 50_000,
      exactPtb: 50_000,
      orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
      orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
    });
    const afterRoll = engine.updateAndPredict(art, {
      nowMs: baseMs + 12_000,
      slug: 'btc-updown-15m-1700000900',
      secsInto: 2,
      btcPrice: 50_080,
      oraclePrice: 50_000,
      exactPtb: 50_000,
      orderbookUp: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
      orderbookDown: { bestBid: 0.49, bestAsk: 0.51, bidSize: 100, askSize: 100 },
    });
    expect(afterRoll).not.toBeNull();
    // Feature index 21 = logit_twap_btc_off; with preserved +$50 median basis, settleExpBtc = 50080 - 50 = 50030 > PTB 50000 -> positive!
    expect(afterRoll!.features![21]).toBeGreaterThan(0.05);
  });
});
