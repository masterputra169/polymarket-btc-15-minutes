/**
 * XGBoost tree indexing and evaluation.
 */

import * as S from './state.ts';
import { resolveFeatureIdx } from './featureMap.ts';

export interface RawTreeNode {
  nodeid: number;
  leaf?: number;
  split?: string;
  split_condition?: number;
  yes?: number;
  no?: number;
  missing?: number;
  children?: RawTreeNode[];
}

export type IndexedTreeNode =
  | { leaf: number }
  | { featureIdx: number; threshold: number; yes: number; no: number; missing: number };

export type IndexedTree = Map<number, IndexedTreeNode>;

/**
 * Contiguous TypedArray forest for cache-friendly zero-allocation tree traversal.
 * Slot 0 is a sentinel 0-leaf returned whenever a child/root nodeId is absent.
 * Convention: `featureIdx[i] === -1` denotes a leaf (`thresholdOrLeaf[i]`),
 * while `featureIdx[i] === -2` denotes an unresolved split name (follows `missing`).
 */
export interface FlatForest {
  treeCount: number;
  roots: Int32Array;
  featureIdx: Int32Array;
  yes: Int32Array;
  no: Int32Array;
  missing: Int32Array;
  thresholdOrLeaf: Float64Array;
}

export function compileForest(trees: readonly IndexedTree[]): FlatForest {
  const treeCount = trees.length;
  let totalNodes = 1; // index 0 = sentinel leaf returning 0
  for (let t = 0; t < treeCount; t++) totalNodes += trees[t].size;

  const roots = new Int32Array(treeCount);
  const featureIdx = new Int32Array(totalNodes);
  const yes = new Int32Array(totalNodes);
  const no = new Int32Array(totalNodes);
  const missing = new Int32Array(totalNodes);
  const thresholdOrLeaf = new Float64Array(totalNodes);

  featureIdx[0] = -1; // sentinel leaf = 0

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
      if ('leaf' in node) {
        featureIdx[slot] = -1;
        thresholdOrLeaf[slot] = node.leaf;
      } else {
        featureIdx[slot] = node.featureIdx >= 0 ? node.featureIdx : -2;
        thresholdOrLeaf[slot] = node.threshold;
        yes[slot] = idToFlat.get(node.yes) ?? 0;
        no[slot] = idToFlat.get(node.no) ?? 0;
        missing[slot] = idToFlat.get(node.missing) ?? 0;
      }
    }
  }

  return { treeCount, roots, featureIdx, yes, no, missing, thresholdOrLeaf };
}

export function evaluateFlatForest(
  forest: FlatForest,
  features: ArrayLike<number>,
  numTrees: number = forest.treeCount,
): number {
  const { roots, featureIdx, yes, no, missing, thresholdOrLeaf } = forest;
  const len = Math.min(numTrees, forest.treeCount);
  const fLen = features.length;
  let sum = 0;

  for (let t = 0; t < len; t++) {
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
      ptr = val < thresholdOrLeaf[ptr] ? yes[ptr] : no[ptr];
    }
  }

  return sum;
}

export function indexTree(
  rawTree: RawTreeNode,
  resolveSplit: (splitName: string) => number = resolveFeatureIdx,
): IndexedTree {
  const nodeMap: IndexedTree = new Map();

  function walk(node: RawTreeNode): void {
    if (node.leaf !== undefined) {
      nodeMap.set(node.nodeid, { leaf: node.leaf });
      return;
    }
    const featureIdx = resolveSplit(node.split ?? '');
    nodeMap.set(node.nodeid, {
      featureIdx,
      threshold: node.split_condition ?? 0,
      yes: node.yes ?? node.nodeid,
      no: node.no ?? node.nodeid,
      missing: node.missing ?? node.yes,
    });
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) walk(node.children[i]);
    }
  }

  walk(rawTree);
  return nodeMap;
}

export function evaluateTreeFast(nodeMap: IndexedTree, features: ArrayLike<number>): number {
  let nodeId = 0;
  for (let depth = 0; depth < 200; depth++) {
    const node = nodeMap.get(nodeId);
    if (!node) return 0;
    if ('leaf' in node) return node.leaf;
    const idx = node.featureIdx;
    if (idx < 0 || idx >= features.length) { nodeId = node.missing; continue; }
    const val = features[idx];
    if (val !== val || val === undefined) { nodeId = node.missing; continue; }
    nodeId = val < node.threshold ? node.yes : node.no;
  }
  return 0; // safety: max depth exceeded
}

/**
 * Returns raw logit (sum of leaf values). Caller applies sigmoid + Platt.
 * v9: Changed from returning probability to returning logit for proper Platt-on-logits.
 */
export function predictXGBoost(features: ArrayLike<number>): number | null {
  if (S.compiledXgbForest) {
    return evaluateFlatForest(S.compiledXgbForest, features, S.numUsableTrees);
  }
  if (!S.processedTrees) return null;

  let logit = 0;
  const trees = S.processedTrees;
  const len = S.numUsableTrees;
  for (let i = 0; i < len; i++) {
    logit += evaluateTreeFast(trees[i], features);
  }

  return logit;
}
