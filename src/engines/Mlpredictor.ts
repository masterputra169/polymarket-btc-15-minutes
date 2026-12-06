/**
 * ═══ ML Predictor (Browser) — XGBoost + LightGBM Ensemble v6 ═══
 *
 * Thin facade re-exporting the same public API from split modules.
 * Internal modules: ml/state, ml/featureMap, ml/featureExtract,
 *   ml/treeEval, ml/ensemble, ml/calibration, ml/lgbPredictor
 *
 * v6: Adds LightGBM as ensemble partner. Averages XGB and LGB
 * calibrated probabilities using trained weights. Falls back to
 * XGB-only if LGB model is not available.
 */

import { ML_CONFIDENCE } from '../config.ts';
import * as S from './ml/state.ts';
import { BASE_FEATURES, setBaseFeatureCount, resetHysteresis } from './ml/state.ts';
import { compileForest, indexTree, predictXGBoost } from './ml/treeEval.ts';
import { FI, resolveFeatureIdx } from './ml/featureMap.ts';
import { calibrate, calibrateLogit, parsePlattByPhase, setPlattByPhase } from './ml/calibration.ts';
import { featureBuf, extractLiveFeaturesInPlace, getDataQualityScore } from './ml/featureExtract.ts';
import { ensemblePrediction } from './ml/ensemble.ts';
import { loadLgbModel, isLgbReady, predictLgb, unloadLgbModel } from './ml/lgbPredictor.ts';
import {
  applyHybridResidual,
  loadHybridResidualFromData,
  unloadHybridResidual,
  type HybridResidualInputs,
} from './ml/hybridResidual.ts';

const IS_DEV = typeof process !== 'undefined' && process.env?.NODE_ENV === 'development';

type MlModelJson = {
  version?: number;
  num_features?: number;
  optimal_threshold?: number;
  metrics?: any;
  platt_a?: number;
  platt_b?: number;
  platt_on_logits?: boolean;
  platt_by_phase?: Record<string, { a: number; b: number; theta?: number }>;
  feature_names?: string[];
  trees: any[];
  best_iteration?: number;
};

type NormBrowserJson = {
  ensemble_weights?: {
    xgb?: number;
    lgb?: number;
  };
  signal_modifiers?: Record<string, number>;
  phase_thresholds?: Record<string, any>;
  feature_pipeline?: number;
};

// Audit v4 M10: Current regime for adaptive hysteresis band
let currentRegime = 'moderate';

// Ensemble weights (loaded from norm_browser.json or model metadata)
let ensembleWeightXgb = 0.5;
let ensembleWeightLgb = 0.5;

// Calibrated params from training (audit H2/H3)
let trainedSignalModifiers = null;   // { ptbDistance: 1.2, momentum: 0.8, ... }
let calibratedPhaseThresholds = null; // { EARLY: { minEdge, minProb }, ... }

/** Audit v4 M10: Set current regime for adaptive hysteresis. */
export function setCurrentRegime(regime) {
  if (typeof regime === 'string') currentRegime = regime;
}

/** Set ensemble weights (used by bot's disk-based loader). */
export function setEnsembleWeights(xgb, lgb) {
  ensembleWeightXgb = xgb;
  ensembleWeightLgb = lgb;
}

/** Set calibrated params (used by bot's disk-based loader). */
export function setCalibratedParams(signalMods, phaseThresholds) {
  if (signalMods && typeof signalMods === 'object') trainedSignalModifiers = signalMods;
  if (phaseThresholds && typeof phaseThresholds === 'object') calibratedPhaseThresholds = phaseThresholds;
}

/** Get trained signal modifiers for merging with live feedback modifiers. */
export function getTrainedSignalModifiers() {
  return trainedSignalModifiers;
}

/** Get calibrated phase thresholds for edge.js decide(). */
export function getCalibratedPhaseThresholds() {
  return calibratedPhaseThresholds;
}

// ═══ Public API ═══

export async function loadMLModel(
  modelPath = '/ml/xgboost_model.json',
) {
  if (S.processedTrees) return true;
  if (S.isLoading) return false;

  S.setState({ isLoading: true, loadError: null });

  try {
    const modelResp = await fetch(modelPath);
    if (!modelResp.ok) throw new Error(`Model fetch failed: ${modelResp.status}`);

    const rawModel = await modelResp.json() as MlModelJson;

    const version = rawModel.version ?? 1;
    const numFeatures = rawModel.num_features ?? BASE_FEATURES;
    const threshold = Math.max(rawModel.optimal_threshold ?? 0.65, 0.52);

    // Determine base feature count from model: total features minus 25 engineered
    const baseCount = numFeatures - S.ENGINEERED_FEATURES;
    if (baseCount >= 54 && baseCount <= 68) setBaseFeatureCount(baseCount);

    S.setState({
      modelVersion: version,
      modelNumFeatures: numFeatures,
      optimalThreshold: threshold,
      modelMetrics: rawModel.metrics || null,
      plattA: rawModel.platt_a ?? 1.0,
      plattB: rawModel.platt_b ?? 0.0,
      plattOnLogits: rawModel.platt_on_logits ?? false,
    });
    setPlattByPhase(parsePlattByPhase(rawModel.platt_by_phase));

    // Build feature name → index lookup
    if (rawModel.feature_names && rawModel.feature_names.length > 0) {
      const map = new Map();
      for (let i = 0; i < rawModel.feature_names.length; i++) {
        map.set(rawModel.feature_names[i], i);
      }
      S.setState({ featureNameToIdx: map });
    }

    // Pre-index trees (only up to best_iteration)
    const totalTrees = rawModel.trees.length;
    const bestIter = rawModel.best_iteration;
    const usable = (bestIter != null && bestIter < totalTrees) ? bestIter + 1 : totalTrees;

    const trees = new Array(usable);
    for (let i = 0; i < usable; i++) {
      trees[i] = indexTree(rawModel.trees[i]);
    }

    let totalNodes = 0;
    for (let i = 0; i < usable; i++) totalNodes += trees[i].size;
    const memKB = Math.round((totalNodes * 80) / 1024);

    S.setState({
      processedTrees: trees,
      compiledXgbForest: compileForest(trees),
      numUsableTrees: usable,
      modelMemoryKB: memKB,
      isLoading: false,
    });

    console.log(
      `[ML] XGBoost v${version} loaded: ${usable}/${totalTrees} trees (best_iter=${bestIter}), ${numFeatures} features, ~${memKB}KB`
    );
    if (rawModel.metrics) {
      console.log(
        `[ML] Metrics: ${(rawModel.metrics.accuracy * 100).toFixed(1)}% acc, ` +
        `${((rawModel.metrics.high_conf_accuracy || 0) * 100).toFixed(1)}% high-conf ` +
        `(threshold=${threshold})`
      );
    }

    // M13: Pre-load ensemble weights BEFORE LGB loads (prevents race with predictions)
    try {
      const normResp = await fetch('/ml/norm_browser.json');
      const norm = await normResp.json() as NormBrowserJson;
      S.setState({
        featurePipeline: Number.isInteger(norm.feature_pipeline) && norm.feature_pipeline >= 1 ? norm.feature_pipeline : 1,
      });
      if (norm.ensemble_weights) {
        ensembleWeightXgb = norm.ensemble_weights.xgb ?? 0.5;
        ensembleWeightLgb = norm.ensemble_weights.lgb ?? 0.5;
        console.log(`[ML] Ensemble weights: XGB=${ensembleWeightXgb} LGB=${ensembleWeightLgb}`);
      }
      // Load calibrated signal modifiers (audit H2) and phase thresholds (audit H3)
      if (norm.signal_modifiers && typeof norm.signal_modifiers === 'object') {
        trainedSignalModifiers = norm.signal_modifiers;
        console.log(`[ML] Trained signal modifiers loaded: ${Object.keys(trainedSignalModifiers).length} signals`);
      }
      if (norm.phase_thresholds && typeof norm.phase_thresholds === 'object') {
        calibratedPhaseThresholds = norm.phase_thresholds;
        console.log(`[ML] Calibrated phase thresholds loaded: ${Object.keys(calibratedPhaseThresholds).join(', ')}`);
      }
    } catch { /* use defaults */ }

    // Load LightGBM + optional Hybrid Residual v4 overlay (non-blocking, graceful degradation)
    loadLgbModel().then(ok => {
      if (ok) console.log(`[ML] LightGBM ready, ensemble: XGB=${ensembleWeightXgb} LGB=${ensembleWeightLgb}`);
    });
    fetch('/ml/hybrid_residual_v4.json')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data && loadHybridResidualFromData(data)) {
          console.log('[ML] Pipeline v4 Hybrid Residual overlay loaded');
        }
      })
      .catch(() => { /* optional overlay */ });

    return true;
  } catch (err) {
    console.warn('[ML] Failed to load model:', err.message);
    S.setState({ loadError: err.message, isLoading: false });
    return false;
  }
}

export function isMLReady() {
  return S.processedTrees !== null;
}

export function getMLStatus() {
  if (S.processedTrees) {
    return {
      status: 'ready',
      version: S.modelVersion,
      trees: S.numUsableTrees,
      features: S.modelNumFeatures,
      threshold: S.optimalThreshold,
      memoryKB: S.modelMemoryKB,
      metrics: S.modelMetrics,
      error: null,
      lgbReady: isLgbReady(),
    };
  }
  if (S.isLoading) return { status: 'loading', version: 0, trees: 0, features: 0, threshold: 0.65, memoryKB: 0, metrics: null, error: null, lgbReady: false };
  if (S.loadError) return { status: 'error', version: 0, trees: 0, features: 0, threshold: 0.65, memoryKB: 0, metrics: null, error: S.loadError, lgbReady: false };
  return { status: 'not_loaded', version: 0, trees: 0, features: 0, threshold: 0.65, memoryKB: 0, metrics: null, error: null, lgbReady: false };
}

export function unloadMLModel() {
  S.setState({
    processedTrees: null,
    numUsableTrees: 0,
    featureNameToIdx: null,
    modelMemoryKB: 0,
    modelVersion: 1,
    modelNumFeatures: BASE_FEATURES,
    modelMetrics: null,
    plattA: 1.0,
    plattB: 0.0,
    plattOnLogits: false,
    featurePipeline: 1,
    modelId: null,
  });
  setPlattByPhase(null);
  ensembleWeightXgb = 0.5;
  ensembleWeightLgb = 0.5;
  trainedSignalModifiers = null;
  calibratedPhaseThresholds = null;
  resetHysteresis();
  unloadLgbModel();
  unloadHybridResidual();
  if (IS_DEV) console.log('[ML] Models unloaded');
}

export function predictML(features, hybridInputs: HybridResidualInputs | null = null) {
  if (!S.processedTrees) return null;

  // XGBoost prediction — predictXGBoost returns raw logit (v9+)
  const xgbLogit = predictXGBoost(features);
  if (xgbLogit === null) return null;

  // Apply calibration: Platt-on-logits (v9, with optional per-phase scaling) or legacy double-sigmoid (v2)
  const mlIdx = resolveFeatureIdx('minutes_left_norm');
  const mlNorm = features[mlIdx >= 0 ? mlIdx : FI.minutes_left_norm];
  let xgbProb;
  if (S.plattOnLogits) {
    xgbProb = calibrateLogit(xgbLogit, mlNorm);
  } else {
    // Legacy: convert logit → prob first, then apply Platt on prob
    const rawProb = 1 / (1 + Math.exp(-xgbLogit));
    xgbProb = calibrate(rawProb);
  }

  // LightGBM prediction (if available)
  let baseProbUp;
  if (isLgbReady()) {
    const lgbProb = predictLgb(features);
    if (lgbProb !== null) {
      // Weighted ensemble
      baseProbUp = ensembleWeightXgb * xgbProb + ensembleWeightLgb * lgbProb;
    } else {
      baseProbUp = xgbProb;
    }
  } else {
    baseProbUp = xgbProb;
  }

  // Pipeline v4 Hybrid Residual overlay (adjusts 395d v2 logits using Chainlink-native/TWAP/L2 signals)
  const hyb = applyHybridResidual(baseProbUp, hybridInputs, S.modelId);
  const probUp = hyb.probUp;

  const confidence = Math.abs(probUp - 0.5) * 2;

  // Audit v4 M10: Regime-adaptive hysteresis — wider band in choppy (more noise), tighter in trending (clearer signals)
  const HYSTERESIS_BAND = currentRegime === 'choppy' ? 0.05 : currentRegime === 'trending' ? 0.02 : 0.03;
  let side;
  if (S.lastMlSide === null) {
    side = probUp >= 0.5 ? 'UP' : 'DOWN';
  } else if (S.lastMlSide === 'UP') {
    side = probUp < (0.5 - HYSTERESIS_BAND) ? 'DOWN' : 'UP';
  } else {
    side = probUp > (0.5 + HYSTERESIS_BAND) ? 'UP' : 'DOWN';
  }
  S.setState({ lastMlSide: side, lastMlProbUp: probUp });

  const isHighConfidence = probUp > S.optimalThreshold || probUp < (1 - S.optimalThreshold);

  return {
    probUp,
    confidence,
    side,
    isHighConfidence,
    threshold: S.optimalThreshold,
    baseProbUp,
    hybridDeltaProb: hyb.deltaProb,
    hybridActive: hyb.active,
    hybridId: hyb.id,
  };
}

// Backward compat export
export function extractLiveFeatures(params: any) {
  return extractLiveFeaturesInPlace(params);
}

// Re-export ensemble
export { ensemblePrediction } from './ml/ensemble.ts';

/**
 * Full Pipeline: Extract -> Engineer -> Predict -> Ensemble
 */
/** Feature pipeline of the loaded model (see state.ts `featurePipeline`). */
export function getFeaturePipeline(): number {
  return S.featurePipeline;
}

/** Registry id of the loaded model, or null (see ml_registry/). */
export function getModelId(): string | null {
  return S.modelId;
}

/**
 * @param ruleProbUp - the live rule probability, blended with the ML output.
 * @param opts.featureRuleProbUp - the rule probability that goes INTO the
 *   feature vector, when it must be built differently from the blend input
 *   (feature pipeline v2 builds it with neutral live-only inputs, as training does).
 */
export function getMLPrediction(
  marketState: any,
  ruleProbUp: any,
  regime: any,
  opts: { featureRuleProbUp?: number; hybridInputs?: HybridResidualInputs | null } = {},
) {
  // Audit v4 M10: Update regime for adaptive hysteresis before prediction
  if (regime) currentRegime = regime;

  if (!isMLReady()) {
    return {
      available: false,
      ensembleProbUp: ruleProbUp,
      mlProbUp: null,
      mlConfidence: null,
      mlSide: null,
      isHighConfidence: false,
      alpha: 0,
      source: 'Rule-only (ML not loaded)',
      modelVersion: 0,
      baseMlProbUp: null,
      hybridDeltaProb: 0,
      hybridActive: false,
      hybridId: null,
    };
  }

  const featureRuleProbUp = Number.isFinite(opts.featureRuleProbUp) ? opts.featureRuleProbUp : ruleProbUp;
  extractLiveFeaturesInPlace({
    ...marketState,
    ruleProbUp: featureRuleProbUp,
    ruleConfidence: Math.abs(featureRuleProbUp - 0.5) * 2,
  });

  // H5: Get data quality score from feature extraction
  const dataQuality = getDataQualityScore();

  const mlResult = predictML(featureBuf, opts.hybridInputs ?? null);
  if (!mlResult) {
    return {
      available: false,
      ensembleProbUp: ruleProbUp,
      mlProbUp: null,
      mlConfidence: null,
      mlSide: null,
      isHighConfidence: false,
      alpha: 0,
      source: 'Rule-only (ML failed)',
      modelVersion: S.modelVersion,
      dataQuality,
      baseMlProbUp: null,
      hybridDeltaProb: 0,
      hybridActive: false,
      hybridId: null,
    };
  }

  const ensemble = ensemblePrediction(
    mlResult.probUp, mlResult.confidence, ruleProbUp, mlResult.isHighConfidence
  );

  return {
    available: true,
    ensembleProbUp: ensemble.ensembleProbUp,
    mlProbUp: mlResult.probUp,
    mlConfidence: mlResult.confidence,
    mlSide: mlResult.side,
    isHighConfidence: mlResult.isHighConfidence,
    alpha: ensemble.alpha,
    source: mlResult.hybridActive ? `${ensemble.source}+v4Hyb` : ensemble.source,
    modelVersion: S.modelVersion,
    dataQuality,
    baseMlProbUp: mlResult.baseProbUp,
    hybridDeltaProb: mlResult.hybridDeltaProb,
    hybridActive: mlResult.hybridActive,
    hybridId: mlResult.hybridId,
  };
}
