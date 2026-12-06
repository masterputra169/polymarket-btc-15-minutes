/**
 * Shared mutable module state for ML predictor.
 */

import type { FlatForest } from './treeEval.ts';

// Feature counts — adapts to loaded model (v9=54 base, v9a+=59 base)
export let BASE_FEATURES = 54;
export const ENGINEERED_FEATURES = 25;
export let MAX_FEATURES = BASE_FEATURES + ENGINEERED_FEATURES; // 79 (v9) or 84 (v9a+)

export interface MlStateUpdates {
  processedTrees?: any[] | null;
  compiledXgbForest?: FlatForest | null;
  numUsableTrees?: number;
  isLoading?: boolean;
  loadError?: unknown;
  modelMemoryKB?: number;
  modelVersion?: number;
  modelNumFeatures?: number;
  optimalThreshold?: number;
  modelMetrics?: any;
  featureNameToIdx?: Map<string, number> | null;
  plattA?: number;
  plattB?: number;
  plattOnLogits?: boolean;
  lastMlSide?: string | null;
  lastMlProbUp?: number;
  featurePipeline?: number;
  modelId?: string | null;
}

/** Called by model loader when norm_browser.json reveals actual base feature count. */
export function setBaseFeatureCount(count: number): void {
  BASE_FEATURES = count;
  MAX_FEATURES = count + ENGINEERED_FEATURES;
}

// Module state
export let processedTrees: any[] | null = null;
export let compiledXgbForest: FlatForest | null = null;
export let numUsableTrees = 0;
export let isLoading = false;
export let loadError: unknown = null;
export let modelMemoryKB = 0;
export let modelVersion = 1;
export let modelNumFeatures = BASE_FEATURES;
export let optimalThreshold = 0.65;
export let modelMetrics: any = null;
export let featureNameToIdx: Map<string, number> | null = null;
export let plattA = 1.0;
export let plattB = 0.0;
export let plattOnLogits = false; // v9: Platt applied to raw logits (not post-sigmoid)
/**
 * How the loaded model's features were built (norm_browser.json `feature_pipeline`).
 * 1 = legacy hand-mirrored generator; 2 = shared builder in featureInputs.ts.
 * The live bot must feed a model features built the way it was trained.
 */
export let featurePipeline = 1;
/** Registry id of the loaded model (norm_browser.json `model_id`); null for models registered before the id was stamped. */
export let modelId: string | null = null;

// Hysteresis state — prevents mlSide flip-flop at uncertain prices
export let lastMlSide: string | null = null;
export let lastMlProbUp = 0.5;

/** Reset hysteresis on market switch / model unload. */
export function resetHysteresis(): void {
  lastMlSide = null;
  lastMlProbUp = 0.5;
}

// Setters (needed since `let` exports are read-only from outside)
export function setState(updates: MlStateUpdates): void {
  if ('processedTrees' in updates) {
    processedTrees = updates.processedTrees;
    if (!('compiledXgbForest' in updates) && updates.processedTrees == null) {
      compiledXgbForest = null;
    }
  }
  if ('compiledXgbForest' in updates) compiledXgbForest = updates.compiledXgbForest ?? null;
  if ('numUsableTrees' in updates) numUsableTrees = updates.numUsableTrees;
  if ('isLoading' in updates) isLoading = updates.isLoading;
  if ('loadError' in updates) loadError = updates.loadError;
  if ('modelMemoryKB' in updates) modelMemoryKB = updates.modelMemoryKB;
  if ('modelVersion' in updates) modelVersion = updates.modelVersion;
  if ('modelNumFeatures' in updates) modelNumFeatures = updates.modelNumFeatures;
  if ('optimalThreshold' in updates) optimalThreshold = updates.optimalThreshold;
  if ('modelMetrics' in updates) modelMetrics = updates.modelMetrics;
  if ('featureNameToIdx' in updates) featureNameToIdx = updates.featureNameToIdx;
  if ('plattA' in updates) plattA = updates.plattA;
  if ('plattB' in updates) plattB = updates.plattB;
  if ('plattOnLogits' in updates) plattOnLogits = updates.plattOnLogits;
  if ('lastMlSide' in updates) lastMlSide = updates.lastMlSide;
  if ('lastMlProbUp' in updates) lastMlProbUp = updates.lastMlProbUp;
  if ('featurePipeline' in updates) featurePipeline = updates.featurePipeline;
  if ('modelId' in updates) modelId = updates.modelId;
}
