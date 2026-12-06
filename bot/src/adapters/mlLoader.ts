/**
 * ML model loader for Node.js bot.
 * Reads model files from disk instead of HTTP fetch.
 * After loading into shared state, all inference functions work unchanged.
 */

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { BOT_CONFIG } from '../config.ts';
import { createLogger } from '../logger.ts';

// Import ML internals to populate shared state
import * as S from '../../../src/engines/ml/state.ts';
import { setBaseFeatureCount } from '../../../src/engines/ml/state.ts';
import { compileForest, indexTree } from '../../../src/engines/ml/treeEval.ts';
import { loadLgbModelFromData, isLgbReady } from '../../../src/engines/ml/lgbPredictor.ts';
import { parsePlattByPhase, setPlattByPhase } from '../../../src/engines/ml/calibration.ts';
import {
  getHybridResidualInfo,
  isHybridResidualReady,
  loadHybridResidualFromData,
  setHybridResidualEnabled,
} from '../../../src/engines/ml/hybridResidual.ts';

// Re-export all inference functions — they work unchanged after state is loaded
export {
  getMLPrediction,
  isMLReady,
  getMLStatus,
  predictML,
  getTrainedSignalModifiers,
  getCalibratedPhaseThresholds,
  getFeaturePipeline,
} from '../../../src/engines/Mlpredictor.ts';

import { setEnsembleWeights, setCalibratedParams, unloadMLModel } from '../../../src/engines/Mlpredictor.ts';

const log = createLogger('ML');

/** Active registry model id currently loaded in memory (or null). */
export function getModelId(): string | null {
  return S.modelId;
}

export function getHybridResidualStatus() {
  return getHybridResidualInfo(S.modelId);
}

export { isHybridResidualReady };

/**
 * Load XGBoost + LightGBM models from disk into shared ML state.
 * Same logic as Mlpredictor.js loadMLModel() but uses fs.readFileSync().
 * When `force` is true, validates files on disk before unloading the active model
 * so a failed hot-swap cannot leave the bot without a predictor.
 */
export function loadMLModelFromDisk(force = false): boolean {
  if (!force && S.processedTrees) return true;

  try {
    const rawModel = JSON.parse(readFileSync(BOT_CONFIG.modelPath, 'utf-8'));
    const rawNorm = JSON.parse(readFileSync(BOT_CONFIG.normPath, 'utf-8'));
    if (!Array.isArray(rawModel?.trees) || rawModel.trees.length === 0) {
      throw new Error('xgboost_model.json missing trees array');
    }

    const lgbPath = join(dirname(BOT_CONFIG.modelPath), 'lightgbm_model.json');
    let lgbData: Record<string, any> | null = null;
    if (existsSync(lgbPath)) {
      try {
        lgbData = JSON.parse(readFileSync(lgbPath, 'utf-8'));
      } catch (lgbErr: any) {
        log.warn(`LightGBM pre-read failed: ${lgbErr.message}`);
      }
    }

    if (force && S.processedTrees) {
      unloadMLModel();
    }

    const version = rawModel.version || 1;
    const numFeatures = rawModel.num_features || S.BASE_FEATURES;
    const threshold = Math.max(rawModel.optimal_threshold || 0.65, 0.60);

    // Determine base feature count: total - 25 engineered
    const baseCount = numFeatures - S.ENGINEERED_FEATURES;
    if (baseCount >= 54 && baseCount <= 68) setBaseFeatureCount(baseCount);

    // A model trained on the shared feature builder says so; anything else is
    // fed the legacy way it was trained on. Never guess upward.
    const featurePipeline = Number.isInteger(rawNorm.feature_pipeline) && rawNorm.feature_pipeline >= 1
      ? rawNorm.feature_pipeline : 1;

    S.setState({
      modelVersion: version,
      modelNumFeatures: numFeatures,
      optimalThreshold: threshold,
      modelMetrics: rawModel.metrics || null,
      plattA: rawModel.platt_a ?? 1.0,
      plattB: rawModel.platt_b ?? 0.0,
      plattOnLogits: rawModel.platt_on_logits ?? false,
      featurePipeline,
      modelId: typeof rawNorm.model_id === 'string' ? rawNorm.model_id : null,
      loadError: null,
    });
    const phaseCal = parsePlattByPhase(rawModel.platt_by_phase);
    setPlattByPhase(phaseCal);
    if (phaseCal) {
      log.info(`Per-phase Platt calibration loaded: ${Object.keys(phaseCal).join(', ')}`);
    }
    log.info(`Feature pipeline: v${featurePipeline}${featurePipeline >= 2 ? ' (shared live/training builder)' : ' (legacy)'}`);
    log.info(`Model id: ${typeof rawNorm.model_id === 'string' ? rawNorm.model_id : '(none — predates the model registry)'}`);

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

    log.info(
      `XGBoost v${version} loaded: ${usable}/${totalTrees} trees (best_iter=${bestIter}), ${numFeatures} features, ~${memKB}KB`
    );
    if (rawModel.metrics && rawModel.metrics.accuracy != null) {
      log.info(
        `Metrics: ${(rawModel.metrics.accuracy * 100).toFixed(1)}% acc, ` +
        `${((rawModel.metrics.high_conf_accuracy || 0) * 100).toFixed(1)}% high-conf ` +
        `(threshold=${threshold})`
      );
    }

    // Load LightGBM model if available
    if (lgbData) {
      try {
        loadLgbModelFromData(lgbData);
        log.info(`LightGBM loaded: ${lgbData.num_trees} trees`);

        // Load ensemble weights from norm
        if (rawNorm.ensemble_weights) {
          setEnsembleWeights(rawNorm.ensemble_weights.xgb ?? 0.5, rawNorm.ensemble_weights.lgb ?? 0.5);
          log.info(`Ensemble weights: XGB=${rawNorm.ensemble_weights.xgb} LGB=${rawNorm.ensemble_weights.lgb}`);
        }
      } catch (lgbErr: any) {
        log.warn(`LightGBM not loaded: ${lgbErr.message}`);
      }
    }

    // Load calibrated signal modifiers (H2) and phase thresholds (H3) from norm
    if (rawNorm.signal_modifiers || rawNorm.phase_thresholds) {
      setCalibratedParams(rawNorm.signal_modifiers, rawNorm.phase_thresholds);
      if (rawNorm.signal_modifiers) log.info(`Signal modifiers loaded: ${Object.keys(rawNorm.signal_modifiers).length} signals`);
      if (rawNorm.phase_thresholds) log.info(`Phase thresholds loaded: ${Object.keys(rawNorm.phase_thresholds).join(', ')}`);
    }

    // Load Pipeline v4 Hybrid Residual overlay (Chainlink-native/TWAP/L2 correction anchored on v2 base_margin)
    setHybridResidualEnabled(BOT_CONFIG.hybridResidual.enabled);
    if (BOT_CONFIG.hybridResidual.enabled && existsSync(BOT_CONFIG.hybridResidual.path)) {
      try {
        const hybRaw = JSON.parse(readFileSync(BOT_CONFIG.hybridResidual.path, 'utf-8'));
        if (loadHybridResidualFromData(hybRaw)) {
          const info = getHybridResidualInfo(S.modelId);
          if (info.active) {
            log.info(`Hybrid Residual v4 ACTIVE (${info.id}): ${info.trees} depth-2 trees anchored on ${info.requiresBaseModelId}`);
          } else {
            log.info(`Hybrid Residual v4 loaded on standby (requires ${info.requiresBaseModelId}, active base=${S.modelId ?? 'none'})`);
          }
        }
      } catch (hybErr: any) {
        log.warn(`Hybrid Residual v4 not loaded: ${hybErr.message}`);
      }
    }

    return true;
  } catch (err: any) {
    log.error(`Failed to load model: ${err.message}`);
    if (!force || !S.processedTrees) {
      S.setState({ loadError: err.message, isLoading: false });
    }
    return false;
  }
}

/** Force-reload ML model files from BOT_CONFIG paths (used after model switching). */
export function reloadMLModelFromDisk(): boolean {
  return loadMLModelFromDisk(true);
}
