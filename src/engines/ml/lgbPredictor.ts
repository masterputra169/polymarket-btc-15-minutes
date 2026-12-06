/**
 * LightGBM browser-side inference.
 *
 * Loads lightgbm_model.json exported by trainXGBoost_v3.py,
 * traverses trees iteratively, sums leaf values + init_score,
 * applies sigmoid → Platt calibration.
 */

import { FI, resolveFeatureIdx } from './featureMap.ts';
import { calibrateLogitWith, parsePlattByPhase, type PlattByPhaseMap } from './calibration.ts';

interface FlatLgbForest {
  treeCount: number;
  roots: Int32Array;
  featureIdx: Int32Array;
  yes: Int32Array;
  no: Int32Array;
  missing: Int32Array;
  thresholdOrLeaf: Float64Array;
}

// ═══ Module state ═══
let lgbTrees = null;       // Array of pre-indexed tree Maps
let compiledLgbForest: FlatLgbForest | null = null;
let lgbNumTrees = 0;
let lgbInitScore = 0;
let lgbPlattA = 1.0;
let lgbPlattB = 0.0;
let lgbPlattOnLogits = false; // v9: Platt on raw logits
let lgbPlattByPhase: PlattByPhaseMap | null = null;
let lgbMinutesLeftNormIdx = -1;
let lgbLoading = false;
let lgbError = null;

type LgbModelJson = {
  metrics?: {
    accuracy?: number;
    auc?: number;
  };
  [key: string]: any;
};

/**
 * Pre-index a LightGBM tree for fast iterative traversal.
 * Assigns integer nodeIds and flattens into a Map.
 */
function indexLgbTree(treeStructure) {
  const nodeMap = new Map();
  let nextId = 0;

  function walk(node) {
    const id = nextId++;

    if (node.leaf_value !== undefined) {
      nodeMap.set(id, { leaf: node.leaf_value });
      return id;
    }

    const leftId = walk(node.left_child);
    const rightId = walk(node.right_child);

    nodeMap.set(id, {
      featureIdx: node.split_feature,
      threshold: node.threshold,
      defaultLeft: node.default_left === true, // strict: undefined → false (safer than !== false)
      yes: leftId,   // <= threshold
      no: rightId,   // > threshold
    });

    return id;
  }

  walk(treeStructure);
  return nodeMap;
}

/**
 * Evaluate a single LightGBM tree.
 */
function evaluateLgbTree(nodeMap, features) {
  let nodeId = 0;
  for (let depth = 0; depth < 200; depth++) {
    const node = nodeMap.get(nodeId);
    if (!node) return 0;
    if (node.leaf !== undefined) return node.leaf;

    const idx = node.featureIdx;
    if (idx < 0 || idx >= features.length) {
      nodeId = node.defaultLeft ? node.yes : node.no;
      continue;
    }

    const val = features[idx];
    if (val !== val || val === undefined) {
      // NaN or undefined → follow default direction
      nodeId = node.defaultLeft ? node.yes : node.no;
      continue;
    }

    nodeId = val <= node.threshold ? node.yes : node.no;
  }
  return 0;
}

function compileLgbForest(trees: Map<number, any>[]): FlatLgbForest {
  const treeCount = trees.length;
  let totalNodes = 1; // index 0 = sentinel leaf 0
  for (let t = 0; t < treeCount; t++) totalNodes += trees[t].size;

  const roots = new Int32Array(treeCount);
  const featureIdx = new Int32Array(totalNodes);
  const yes = new Int32Array(totalNodes);
  const no = new Int32Array(totalNodes);
  const missing = new Int32Array(totalNodes);
  const thresholdOrLeaf = new Float64Array(totalNodes);

  featureIdx[0] = -1;

  let cursor = 1;
  for (let t = 0; t < treeCount; t++) {
    const nodeMap = trees[t];
    if (!nodeMap || !nodeMap.has(0)) {
      roots[t] = 0;
      continue;
    }
    const idToFlat = new Map<number, number>();
    for (const nodeId of nodeMap.keys()) {
      idToFlat.set(nodeId, cursor++);
    }
    roots[t] = idToFlat.get(0) ?? 0;

    for (const [nodeId, node] of nodeMap) {
      const slot = idToFlat.get(nodeId)!;
      if (node.leaf !== undefined) {
        featureIdx[slot] = -1;
        thresholdOrLeaf[slot] = node.leaf;
      } else {
        featureIdx[slot] = node.featureIdx >= 0 ? node.featureIdx : -2;
        thresholdOrLeaf[slot] = node.threshold;
        const y = idToFlat.get(node.yes) ?? 0;
        const n = idToFlat.get(node.no) ?? 0;
        yes[slot] = y;
        no[slot] = n;
        missing[slot] = node.defaultLeft ? y : n;
      }
    }
  }

  return { treeCount, roots, featureIdx, yes, no, missing, thresholdOrLeaf };
}

function evaluateFlatLgbForest(forest: FlatLgbForest, features: ArrayLike<number>): number {
  const { roots, featureIdx, yes, no, missing, thresholdOrLeaf, treeCount } = forest;
  const fLen = features.length;
  let sum = 0;

  for (let t = 0; t < treeCount; t++) {
    let ptr = roots[t];
    for (let depth = 0; depth < 200; depth++) {
      const idx = featureIdx[ptr];
      if (idx === -1) {
        sum += thresholdOrLeaf[ptr];
        break;
      }
      if (idx < 0 || idx >= fLen) {
        ptr = missing[ptr];
        continue;
      }
      const val = features[idx];
      if (val !== val || val === undefined) {
        ptr = missing[ptr];
        continue;
      }
      ptr = val <= thresholdOrLeaf[ptr] ? yes[ptr] : no[ptr];
    }
  }

  return sum;
}

/**
 * Initialize LightGBM from a pre-parsed JSON object (for Node.js bot).
 * @param {object} raw - parsed lightgbm_model.json
 * @returns {boolean}
 */
export function loadLgbModelFromData(raw) {
  if (lgbTrees) return true;

  lgbInitScore = raw.init_score ?? 0;
  lgbPlattA = raw.platt_a ?? 1.0;
  lgbPlattB = raw.platt_b ?? 0.0;
  lgbPlattOnLogits = raw.platt_on_logits ?? false;
  lgbPlattByPhase = parsePlattByPhase(raw.platt_by_phase);
  const mlIdx = resolveFeatureIdx('minutes_left_norm');
  lgbMinutesLeftNormIdx = mlIdx >= 0 ? mlIdx : FI.minutes_left_norm;

  const treeInfos = raw.tree_info || [];
  const numTrees = Math.min(raw.num_trees ?? treeInfos.length, treeInfos.length);

  const trees = new Array(numTrees);
  for (let i = 0; i < numTrees; i++) {
    trees[i] = indexLgbTree(treeInfos[i].tree_structure);
  }

  lgbTrees = trees;
  compiledLgbForest = compileLgbForest(trees);
  lgbNumTrees = numTrees;
  return true;
}

/**
 * Load LightGBM model from JSON via HTTP fetch (for browser).
 * @param {string} modelPath - URL to lightgbm_model.json
 * @returns {Promise<boolean>}
 */
export async function loadLgbModel(modelPath = '/ml/lightgbm_model.json') {
  if (lgbTrees) return true;
  if (lgbLoading) return false;

  lgbLoading = true;
  lgbError = null;

  try {
    const resp = await fetch(modelPath);
    if (!resp.ok) throw new Error(`LGB fetch failed: ${resp.status}`);

    const raw = await resp.json() as LgbModelJson;
    loadLgbModelFromData(raw);
    lgbLoading = false;

    const numTrees = lgbNumTrees;
    let totalNodes = 0;
    for (let i = 0; i < numTrees; i++) totalNodes += lgbTrees[i].size;
    const memKB = Math.round((totalNodes * 64) / 1024);

    console.log(
      `[ML] LightGBM loaded: ${numTrees} trees, ~${memKB}KB`
    );
    if (raw.metrics) {
      console.log(
        `[ML] LGB metrics: ${(raw.metrics.accuracy * 100).toFixed(1)}% acc, AUC=${raw.metrics.auc?.toFixed(4)}`
      );
    }

    return true;
  } catch (err) {
    console.warn('[ML] LightGBM not available:', err.message);
    lgbError = err.message;
    lgbLoading = false;
    return false;
  }
}

/**
 * Check if LightGBM model is loaded and ready.
 */
export function isLgbReady() {
  return lgbTrees !== null;
}

/**
 * Run LightGBM inference on feature buffer.
 * @param {Float64Array} features - normalized feature vector
 * @returns {number|null} - calibrated probability of UP
 */
export function predictLgb(features) {
  if (!lgbTrees) return null;

  let logit = lgbInitScore;
  if (compiledLgbForest) {
    logit += evaluateFlatLgbForest(compiledLgbForest, features);
  } else {
    for (let i = 0; i < lgbNumTrees; i++) {
      logit += evaluateLgbTree(lgbTrees[i], features);
    }
  }

  let prob;
  if (lgbPlattOnLogits) {
    // v9: Platt on raw logits — sigmoid(A*logit + B), with optional per-phase scaling
    const mlIdx = lgbMinutesLeftNormIdx >= 0 ? lgbMinutesLeftNormIdx : FI.minutes_left_norm;
    const mlNorm = features[mlIdx];
    prob = calibrateLogitWith(logit, lgbPlattA, lgbPlattB, lgbPlattByPhase, mlNorm);
  } else {
    // Legacy: sigmoid first, then Platt on probability (double-sigmoid)
    prob = 1 / (1 + Math.exp(-logit));
    if (lgbPlattA !== 1.0 || lgbPlattB !== 0.0) {
      prob = 1 / (1 + Math.exp(-(lgbPlattA * prob + lgbPlattB)));
    }
  }

  return prob;
}

/**
 * Unload LightGBM model to free memory.
 */
export function unloadLgbModel() {
  lgbTrees = null;
  compiledLgbForest = null;
  lgbNumTrees = 0;
  lgbInitScore = 0;
  lgbPlattA = 1.0;
  lgbPlattB = 0.0;
  lgbPlattOnLogits = false;
  lgbPlattByPhase = null;
  lgbMinutesLeftNormIdx = -1;
}
