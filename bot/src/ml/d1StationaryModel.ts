/**
 * Stationary 1 Hz Zero-Intercept Ridge-Logit Model (`D1`) loader & causal inference engine.
 *
 * Zero external dependencies. Matches `backtest/ml_training/exportD1StationaryModel.py`
 * and `scratch/expC_extract_1hz.py` bit-for-bit:
 *   base_margin = logit(clip(up_mid, logit_eps, 1 - logit_eps))
 *   z_i         = clip((Number.isFinite(x_i) ? x_i : 0) / rms_scales[i], -clip_z, clip_z)
 *   delta       = intercept + dot(weights, z)
 *   probUp      = sigmoid(clip(base_margin + delta, -30, 30))
 *
 * Fail-open: returns null cleanly when artifact is missing, malformed, or warmup is insufficient.
 */

import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { computeCksOfiLevels, type OrderFlowBook, type OrderFlowTrade } from '../engines/orderFlowFeatures.ts';
import { normCdf, studentTCdf, twapVarianceSeconds } from '../engines/twapPhysics.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ARTIFACT_PATH = resolve(__dirname, '..', '..', '..', 'public', 'ml', 'd1_stationary_1hz.json');

export const D1_FEATURE_NAMES = [
  'logit_micro_off',
  'imb1_c',
  'imb5_c',
  'ofi1c_3s',
  'ofi5c_3s',
  'ofi1c_10s',
  'ofi5c_10s',
  'hawk_imb_3s',
  'hawk_imb_10s',
  'tf_lr_15s',
  'btc_ret_3s',
  'btc_minus_ora_ret_3s',
  'kf_vel_bps_s',
  'kf_innov_z',
  'logit_lag_3s',
  'logit_lag_5s',
  'logit_since_book',
  'logit_ora_lag_3s',
  'stale_x_theo_dp',
  'logit_twap300_off',
  'logit_twap_t3_off',
  'logit_twap_btc_off',
  'twap_btc_off_x_final',
  'twap_300_off_x_final',
] as const;

export interface D1ParityVector {
  tag: string;
  up_mid: number;
  features: number[];
  expected_logit_delta: number;
  expected_prob_up: number;
}

export interface D1StationaryArtifact {
  schema_version: number;
  model_id: string;
  logit_eps: number;
  clip_z: number;
  intercept: number;
  feature_names: string[];
  rms_scales: number[];
  weights: number[];
  parity_test_vectors?: D1ParityVector[];
}

export interface D1Prediction {
  probUp: number;
  logitBase: number;
  logitDelta: number;
  modelId: string;
  btcRet3sBps?: number;
  features?: number[];
}

export interface D1LiveSnapshot {
  nowMs: number;
  slug: string;
  secsInto: number;
  btcPrice: number | null;
  oraclePrice: number | null;
  exactPtb: number | null;
  orderbookUp: OrderFlowBook | null;
  orderbookDown: OrderFlowBook | null;
  bookAgeMs?: number | null;
  recentTrades?: ReadonlyArray<OrderFlowTrade> | null;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function d1Logit(p: number, eps = 1e-4): number {
  const c = clamp(p, eps, 1 - eps);
  return Math.log(c / (1 - c));
}

export function d1Sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-clamp(x, -30, 30)));
}

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function validateArtifact(raw: unknown): D1StationaryArtifact | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (!Array.isArray(a.feature_names) || !Array.isArray(a.rms_scales) || !Array.isArray(a.weights)) {
    return null;
  }
  const n = a.feature_names.length;
  if (n !== D1_FEATURE_NAMES.length || a.rms_scales.length !== n || a.weights.length !== n) {
    return null;
  }
  for (let i = 0; i < n; i++) {
    if (a.feature_names[i] !== D1_FEATURE_NAMES[i]) return null;
    if (!Number.isFinite(Number(a.rms_scales[i])) || Number(a.rms_scales[i]) <= 0) return null;
    if (!Number.isFinite(Number(a.weights[i]))) return null;
  }
  return {
    schema_version: Number(a.schema_version ?? 1),
    model_id: String(a.model_id ?? 'd1-stationary-1hz'),
    logit_eps: Number.isFinite(Number(a.logit_eps)) ? Number(a.logit_eps) : 1e-4,
    clip_z: Number.isFinite(Number(a.clip_z)) ? Number(a.clip_z) : 6.0,
    intercept: Number.isFinite(Number(a.intercept)) ? Number(a.intercept) : 0.0,
    feature_names: a.feature_names.map(String),
    rms_scales: a.rms_scales.map(Number),
    weights: a.weights.map(Number),
    parity_test_vectors: Array.isArray(a.parity_test_vectors) ? (a.parity_test_vectors as D1ParityVector[]) : undefined,
  };
}

/**
 * Pure inference from a pre-computed 24-element feature vector.
 * Matches Python `exportD1StationaryModel.py` bit-for-bit.
 */
export function predictD1FromFeatures(
  artifact: D1StationaryArtifact,
  upMid: number,
  features: ReadonlyArray<number>,
): D1Prediction | null {
  if (!Number.isFinite(upMid) || upMid <= 0 || upMid >= 1) return null;
  const n = artifact.weights.length;
  if (features.length !== n) return null;

  const eps = artifact.logit_eps > 0 && artifact.logit_eps < 0.1 ? artifact.logit_eps : 1e-4;
  const clipZ = artifact.clip_z > 0 ? artifact.clip_z : 6.0;
  const logitBase = d1Logit(upMid, eps);

  let logitDelta = artifact.intercept;
  for (let i = 0; i < n; i++) {
    const raw = features[i];
    const x = Number.isFinite(raw) ? raw : 0;
    const z = clamp(x / artifact.rms_scales[i], -clipZ, clipZ);
    logitDelta += artifact.weights[i] * z;
  }

  return {
    probUp: d1Sigmoid(logitBase + logitDelta),
    logitBase,
    logitDelta,
    modelId: artifact.model_id,
  };
}

interface ParsedBook {
  bb: number;
  bq: number;
  ba: number;
  aq: number;
  mid: number;
  micro: number;
  b5: number;
  a5: number;
  bids5: Array<[number, number]>;
  asks5: Array<[number, number]>;
}

function parseLiveBook(book: OrderFlowBook | null): ParsedBook | null {
  if (!book) return null;
  const bb = Number(book.bestBid);
  const ba = Number(book.bestAsk);
  if (!Number.isFinite(bb) || !Number.isFinite(ba) || !(bb > 0 && bb <= ba && ba < 1)) return null;
  if (ba - bb > 0.20) return null;
  const bq = Math.max(0, Number(book.bidSize) || 0);
  const aq = Math.max(0, Number(book.askSize) || 0);
  const mid = 0.5 * (bb + ba);
  const micro = (bq + aq) > 0 ? (bb * aq + ba * bq) / (bq + aq) : mid;
  const bids5: Array<[number, number]> = Array.isArray(book.topBids) && book.topBids.length > 0
    ? book.topBids.slice(0, 5)
    : [[bb, bq]];
  const asks5: Array<[number, number]> = Array.isArray(book.topAsks) && book.topAsks.length > 0
    ? book.topAsks.slice(0, 5)
    : [[ba, aq]];
  const b5 = bids5.length > 1
    ? bids5.reduce((s, lv) => s + lv[1], 0)
    : Math.max(bq, Number(book.bidLiquidity) || 0);
  const a5 = asks5.length > 1
    ? asks5.reduce((s, lv) => s + lv[1], 0)
    : Math.max(aq, Number(book.askLiquidity) || 0);
  return { bb, bq, ba, aq, mid, micro, b5, a5, bids5, asks5 };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

/**
 * Per-slug causal 1 Hz rolling buffer that computes all 24 D1 features live.
 * Cross-slug spot histories (btcHist, oraHist) persist for smooth 1s vol estimation.
 */
export class D1RollingEngine {
  private slug: string | null = null;
  private lastSampleSec = -Infinity;

  // Cross-slug causal spot histories (~400s)
  private btcHist: Array<{ t: number; v: number }> = [];
  private oraHist: Array<{ t: number; v: number }> = [];

  // Per-slug causal microstructure state
  private prevUp: ParsedBook | null = null;
  private prevDn: ParsedBook | null = null;
  private ofiRing: Array<{ t: number; ofi1c: number; ofi5c: number; depth1: number }> = [];
  private midRing: Array<{ t: number; mid: number; micro: number }> = [];
  private basisRing: Array<{ t: number; v: number }> = [];
  private finalMinOra: Array<{ t: number; v: number }> = [];

  // 1D Kinematic Kalman filter on Chainlink spot
  private kfX: number | null = null;
  private kfV = 0;
  private kfP00 = 100;
  private kfP01 = 0;
  private kfP11 = 10;
  private kfLastT: number | null = null;
  private kfInnovZ = 0;

  // Hawkes EMA intensity states (tau = 3s, 10s)
  private hawkUp3 = 0;
  private hawkDn3 = 0;
  private hawkUp10 = 0;
  private hawkDn10 = 0;
  private lastHawkT: number | null = null;
  private lastMidVal: number | null = null;
  private lastBookChangeMs: number | null = null;

  resetAll(): void {
    this.btcHist = [];
    this.oraHist = [];
    this.basisRing = [];
    this.kfX = null;
    this.kfV = 0;
    this.kfP00 = 100;
    this.kfP01 = 0;
    this.kfP11 = 10;
    this.kfLastT = null;
    this.kfInnovZ = 0;
    this.resetMarket(null);
  }

  private resetMarket(nextSlug: string | null): void {
    this.slug = nextSlug;
    this.lastSampleSec = -Infinity;
    this.prevUp = null;
    this.prevDn = null;
    this.ofiRing = [];
    this.midRing = [];
    this.finalMinOra = [];
    this.hawkUp3 = 0;
    this.hawkDn3 = 0;
    this.hawkUp10 = 0;
    this.hawkDn10 = 0;
    this.lastHawkT = null;
    this.lastMidVal = null;
    this.lastBookChangeMs = null;
  }

  private histValAgo(arr: ReadonlyArray<{ t: number; v: number }>, tSec: number, agoSec: number): number | null {
    const target = tSec - agoSec;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].t <= target) return arr[i].v;
    }
    return null;
  }

  private midAgo(tSec: number, agoSec: number): number | null {
    const target = tSec - agoSec;
    for (let i = this.midRing.length - 1; i >= 0; i--) {
      if (this.midRing[i].t <= target) return this.midRing[i].mid;
    }
    return null;
  }

  private spotRms(tSec: number, winSec: number): number | null {
    let ssum = 0;
    let cnt = 0;
    let prevT: number | null = null;
    let prevV = 0;
    const cutoff = tSec - winSec;
    for (let i = 0; i < this.oraHist.length; i++) {
      const { t, v } = this.oraHist[i];
      if (t < cutoff) continue;
      if (prevT != null) {
        const gap = t - prevT;
        if (gap >= 0.2 && gap <= 10.0) {
          const d = v - prevV;
          ssum += (d * d) / gap;
          cnt++;
        }
      }
      prevT = t;
      prevV = v;
    }
    return cnt >= 15 ? Math.sqrt(ssum / cnt) : null;
  }

  /**
   * Ingest a live snapshot (rate-limited internally to ~1 Hz for ring stability,
   * while always evaluating the latest quote causally) and return D1 prediction or null.
   */
  updateAndPredict(artifact: D1StationaryArtifact | null, snap: D1LiveSnapshot): D1Prediction | null {
    if (!artifact) return null;
    if (!snap.slug || !Number.isFinite(snap.nowMs)) return null;
    if (snap.slug !== this.slug) {
      this.resetMarket(snap.slug);
    }

    const tSec = snap.nowMs / 1000;
    const btc = snap.btcPrice != null && Number.isFinite(snap.btcPrice) && snap.btcPrice > 0 ? snap.btcPrice : null;
    const ora = snap.oraclePrice != null && Number.isFinite(snap.oraclePrice) && snap.oraclePrice > 0 ? snap.oraclePrice : btc;
    const uBk = parseLiveBook(snap.orderbookUp);
    const dBk = parseLiveBook(snap.orderbookDown);

    // Rate-limit ring appends to >= 0.4s (matches expC_extract_1hz.py 400ms dedup)
    const shouldAppend = tSec - this.lastSampleSec >= 0.4;
    if (shouldAppend) {
      this.lastSampleSec = tSec;

      if (btc != null) {
        this.btcHist.push({ t: tSec, v: btc });
        while (this.btcHist.length > 400 || (this.btcHist.length > 1 && this.btcHist[0].t < tSec - 400)) {
          this.btcHist.shift();
        }
      }
      if (ora != null) {
        this.oraHist.push({ t: tSec, v: ora });
        while (this.oraHist.length > 400 || (this.oraHist.length > 1 && this.oraHist[0].t < tSec - 400)) {
          this.oraHist.shift();
        }
        if (snap.secsInto >= 840) {
          this.finalMinOra.push({ t: tSec, v: ora });
        }
        // Kinematic Kalman filter update
        if (this.kfX == null || this.kfLastT == null) {
          this.kfX = ora;
          this.kfV = 0;
          this.kfLastT = tSec;
          this.kfInnovZ = 0;
        } else {
          const dtK = clamp(tSec - this.kfLastT, 0.2, 10.0);
          const px = this.kfX + this.kfV * dtK;
          const pv = this.kfV;
          const qVar = 2.0 * dtK;
          const p00 = this.kfP00 + dtK * (2.0 * this.kfP01 + dtK * this.kfP11) + 0.25 * qVar * dtK * dtK;
          const p01 = this.kfP01 + dtK * this.kfP11 + 0.5 * qVar * dtK;
          const p11 = this.kfP11 + qVar;
          const sInn = p00 + 4.0;
          const inn = ora - px;
          this.kfInnovZ = clamp(inn / Math.sqrt(Math.max(sInn, 1e-6)), -10, 10);
          const k0 = p00 / sInn;
          const k1 = p01 / sInn;
          this.kfX = px + k0 * inn;
          this.kfV = pv + k1 * inn;
          this.kfP00 = (1 - k0) * p00;
          this.kfP01 = (1 - k0) * p01;
          this.kfP11 = Math.max(1e-6, p11 - k1 * p01);
          this.kfLastT = tSec;
        }
      }
      if (btc != null && ora != null) {
        this.basisRing.push({ t: tSec, v: btc - ora });
        while (this.basisRing.length > 305 || (this.basisRing.length > 1 && this.basisRing[0].t < tSec - 305)) {
          this.basisRing.shift();
        }
      }

      if (uBk != null) {
        const changed =
          this.prevUp == null ||
          this.prevUp.bb !== uBk.bb ||
          this.prevUp.ba !== uBk.ba ||
          this.prevUp.bq !== uBk.bq ||
          this.prevUp.aq !== uBk.aq;
        if (changed) this.lastBookChangeMs = snap.nowMs;

        if (this.prevUp != null) {
          const uOfi = computeCksOfiLevels(this.prevUp.bids5, this.prevUp.asks5, uBk.bids5, uBk.asks5, 5);
          const dOfi = (dBk != null && this.prevDn != null)
            ? computeCksOfiLevels(this.prevDn.bids5, this.prevDn.asks5, dBk.bids5, dBk.asks5, 5)
            : { ofi1: 0, ofi3: 0, ofi5: 0 };
          this.ofiRing.push({
            t: tSec,
            ofi1c: uOfi.ofi1 - dOfi.ofi1,
            ofi5c: uOfi.ofi5 - dOfi.ofi5,
            depth1: uBk.bq + uBk.aq,
          });
          while (this.ofiRing.length > 40 || (this.ofiRing.length > 1 && this.ofiRing[0].t < tSec - 35)) {
            this.ofiRing.shift();
          }
        }

        if (this.lastHawkT != null) {
          const dtH = Math.max(0, tSec - this.lastHawkT);
          const d3 = Math.exp(-dtH / 3.0);
          const d10 = Math.exp(-dtH / 10.0);
          this.hawkUp3 *= d3;
          this.hawkDn3 *= d3;
          this.hawkUp10 *= d10;
          this.hawkDn10 *= d10;
        }
        if (this.lastMidVal != null) {
          const dm = uBk.mid - this.lastMidVal;
          if (dm > 1e-5) { this.hawkUp3 += 1; this.hawkUp10 += 1; }
          else if (dm < -1e-5) { this.hawkDn3 += 1; this.hawkDn10 += 1; }
        }
        this.lastMidVal = uBk.mid;
        this.lastHawkT = tSec;

        this.midRing.push({ t: tSec, mid: uBk.mid, micro: uBk.micro });
        while (this.midRing.length > 65 || (this.midRing.length > 1 && this.midRing[0].t < tSec - 65)) {
          this.midRing.shift();
        }
        this.prevUp = uBk;
        if (dBk != null) this.prevDn = dBk;
      }
    }

    // Fail-open warmup & validity checks
    const exactPtb = snap.exactPtb;
    if (
      uBk == null ||
      btc == null ||
      ora == null ||
      exactPtb == null ||
      !Number.isFinite(exactPtb) ||
      exactPtb <= 0 ||
      !(uBk.mid > 0.005 && uBk.mid < 0.995) ||
      this.midRing.length < 2
    ) {
      return null;
    }

    const eps = artifact.logit_eps;
    const mid = uBk.mid;
    const micro = uBk.micro;
    const lMid = d1Logit(mid, eps);
    const lMic = d1Logit(micro, eps);

    // 1. logit_micro_off, imb1_c, imb5_c
    const logitMicroOff = lMic - lMid;
    const imb1C = (uBk.bq + uBk.aq > 0 ? uBk.bq / (uBk.bq + uBk.aq) : 0.5) - 0.5;
    const imb5C = (uBk.b5 + uBk.a5 > 0 ? uBk.b5 / (uBk.b5 + uBk.a5) : 0.5) - 0.5;

    // 2. Multi-level combined CKS OFI (3s, 10s)
    let o1c3 = 0, o5c3 = 0, o1c10 = 0, o5c10 = 0, d1Sum = 0, d1Cnt = 0;
    for (let i = 0; i < this.ofiRing.length; i++) {
      const s = this.ofiRing[i];
      const age = tSec - s.t;
      if (age <= 30.0) { d1Sum += s.depth1; d1Cnt++; }
      if (age <= 10.0) { o1c10 += s.ofi1c; o5c10 += s.ofi5c; }
      if (age <= 3.0) { o1c3 += s.ofi1c; o5c3 += s.ofi5c; }
    }
    const normD = Math.max(d1Cnt > 0 ? d1Sum / d1Cnt : Math.max(uBk.bq + uBk.aq, 1), 10);
    const ofi1c3s = o1c3 / normD;
    const ofi5c3s = o5c3 / normD;
    const ofi1c10s = o1c10 / normD;
    const ofi5c10s = o5c10 / normD;

    // 3. Hawkes EMA imbalance
    const hawkImb3s = (this.hawkUp3 - this.hawkDn3) / (this.hawkUp3 + this.hawkDn3 + 0.5);
    const hawkImb10s = (this.hawkUp10 - this.hawkDn10) / (this.hawkUp10 + this.hawkDn10 + 0.5);

    // 4. Lee-Ready trade-flow imbalance over 15s
    let tfLr15 = 0;
    let tfV15 = 0;
    if (Array.isArray(snap.recentTrades)) {
      const cutMs = snap.nowMs - 15_000;
      for (let i = snap.recentTrades.length - 1; i >= 0; i--) {
        const tr = snap.recentTrades[i];
        if (!tr || tr.t < cutMs) break;
        if (tr.t > snap.nowMs) continue;
        const q = Number(tr.size) || 0;
        const p = Number(tr.price);
        if (!(q > 0) || !Number.isFinite(p)) continue;
        const upEqP = tr.token === 'up' ? p : 1 - p;
        const sLr = upEqP > mid + 1e-5 ? 1 : upEqP < mid - 1e-5 ? -1 : 0;
        tfLr15 += sLr * q;
        tfV15 += q;
      }
    }
    const tfLr15s = tfLr15 / (tfV15 + 1.0);

    // 5. Cross-exchange returns & Kalman velocity
    const btc3sAgo = this.histValAgo(this.btcHist, tSec, 3.0);
    const btc5sAgo = this.histValAgo(this.btcHist, tSec, 5.0);
    const ora3sAgo = this.histValAgo(this.oraHist, tSec, 3.0);
    const btcRet3sFrac = btc3sAgo ? (btc - btc3sAgo) / btc3sAgo : 0;
    const oraRet3sFrac = ora3sAgo ? (ora - ora3sAgo) / ora3sAgo : 0;
    const btcRet3sBps = btcRet3sFrac * 1e4;
    const btcMinusOraRet3sBps = (btcRet3sFrac - oraRet3sFrac) * 1e4;
    const kfVelBpsS = ora > 0 ? (this.kfV / ora) * 1e4 : 0;
    const kfInnovZ = this.kfInnovZ;

    // 6. TWAP lock-in physics & delta-hedged CLOB lag
    const sig300 = this.spotRms(tSec, 300.0);
    const sig120 = this.spotRms(tSec, 120.0);
    const sigUse = sig300 ?? sig120 ?? (ora * 0.00012);
    const leftS = Math.max(1.0, 900.0 - snap.secsInto);
    const tEff = twapVarianceSeconds(leftS);

    const medBasis = this.basisRing.length > 0
      ? median(this.basisRing.map((b) => b.v))
      : (btc - ora);
    let settleExp = ora;
    let settleExpBtc = btc - medBasis;
    if (snap.secsInto >= 840.0 && this.finalMinOra.length > 0) {
      let sumOra = 0;
      for (let i = 0; i < this.finalMinOra.length; i++) sumOra += this.finalMinOra[i].v;
      const lockedMean = sumOra / this.finalMinOra.length;
      const wLocked = Math.min(1.0, (snap.secsInto - 840.0) / 60.0);
      settleExp = wLocked * lockedMean + (1 - wLocked) * ora;
      settleExpBtc = wLocked * lockedMean + (1 - wLocked) * (btc - medBasis);
    }

    const denom300 = Math.max(sigUse * Math.sqrt(tEff), 1e-6);
    const zTwap300 = clamp((settleExp - exactPtb) / denom300, -12, 12);
    const zTwapBtcLead = clamp((settleExpBtc - exactPtb) / denom300, -12, 12);
    const pTwap300 = normCdf(zTwap300);
    const pTwapT3 = clamp(studentTCdf(zTwap300, 3), 1e-5, 1 - 1e-5);
    const pTwapBtcLead = normCdf(zTwapBtcLead);

    const wRem = snap.secsInto < 840.0 ? 1.0 : Math.max(0.0, (900.0 - snap.secsInto) / 60.0);
    const deltaProbPerUsd = (normPdf(zTwap300) / denom300) * wRem;

    const m3 = this.midAgo(tSec, 3.0);
    const m5 = this.midAgo(tSec, 5.0);
    const midChg3s = m3 != null ? mid - m3 : 0;
    const midChg5s = m5 != null ? mid - m5 : 0;
    const theoDpBtc3s = clamp(deltaProbPerUsd * (btc3sAgo ? btc - btc3sAgo : 0), -0.5, 0.5);
    const theoDpBtc5s = clamp(deltaProbPerUsd * (btc5sAgo ? btc - btc5sAgo : 0), -0.5, 0.5);
    const theoDpOra3s = clamp(deltaProbPerUsd * (ora3sAgo ? ora - ora3sAgo : 0), -0.5, 0.5);
    const impliedClobLag3s = theoDpBtc3s - midChg3s;
    const impliedClobLag5s = theoDpBtc5s - midChg5s;
    const impliedOraLag3s = theoDpOra3s - midChg3s;

    const uaMs = snap.bookAgeMs != null && Number.isFinite(snap.bookAgeMs)
      ? Math.max(0, snap.bookAgeMs)
      : this.lastBookChangeMs != null
        ? Math.max(0, snap.nowMs - this.lastBookChangeMs)
        : 0;
    const uaSec = clamp(uaMs / 1000, 0, 30);
    const btcAtBook = uaSec >= 0.5 ? (this.histValAgo(this.btcHist, tSec, uaSec) ?? btc) : btc;
    const theoDpSinceBook = clamp(deltaProbPerUsd * (btc - btcAtBook), -0.5, 0.5);

    const invVar = 1.0 / Math.max(mid * (1 - mid), 0.02);
    const logitLag3s = clamp(impliedClobLag3s * invVar, -4, 4);
    const logitLag5s = clamp(impliedClobLag5s * invVar, -4, 4);
    const logitSinceBook = clamp(theoDpSinceBook * invVar, -4, 4);
    const logitOraLag3s = clamp(impliedOraLag3s * invVar, -4, 4);
    const staleXTheoDp = (uaMs >= 1500 ? 1 : 0) * theoDpSinceBook;

    const logitTwap300Off = clamp(d1Logit(pTwap300, eps) - lMid, -5, 5);
    const logitTwapT3Off = clamp(d1Logit(pTwapT3, eps) - lMid, -5, 5);
    const logitTwapBtcOff = clamp(d1Logit(pTwapBtcLead, eps) - lMid, -5, 5);
    const lockW = clamp((snap.secsInto - 810.0) / 90.0, 0, 1);
    const twapBtcOffXFinal = logitTwapBtcOff * lockW;
    const twap300OffXFinal = logitTwap300Off * lockW;

    const features = [
      logitMicroOff,
      imb1C,
      imb5C,
      ofi1c3s,
      ofi5c3s,
      ofi1c10s,
      ofi5c10s,
      hawkImb3s,
      hawkImb10s,
      tfLr15s,
      btcRet3sBps,
      btcMinusOraRet3sBps,
      kfVelBpsS,
      kfInnovZ,
      logitLag3s,
      logitLag5s,
      logitSinceBook,
      logitOraLag3s,
      staleXTheoDp,
      logitTwap300Off,
      logitTwapT3Off,
      logitTwapBtcOff,
      twapBtcOffXFinal,
      twap300OffXFinal,
    ];

    const pred = predictD1FromFeatures(artifact, mid, features);
    if (!pred) return null;
    return { ...pred, btcRet3sBps, features };
  }
}

// ── Module-level singleton ──
let _artifact: D1StationaryArtifact | null = null;
const _engine = new D1RollingEngine();

export function loadD1StationaryModel(filePath = DEFAULT_ARTIFACT_PATH): boolean {
  try {
    if (!existsSync(filePath)) {
      _artifact = null;
      return false;
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const valid = validateArtifact(raw);
    _artifact = valid;
    return valid != null;
  } catch {
    _artifact = null;
    return false;
  }
}

export function isD1ModelLoaded(): boolean {
  return _artifact != null;
}

export function getD1Artifact(): D1StationaryArtifact | null {
  return _artifact;
}

export function setD1ArtifactForTest(artifact: D1StationaryArtifact | null): void {
  _artifact = artifact;
}

export function resetD1State(): void {
  _engine.resetAll();
}

export function predictD1Live(snap: D1LiveSnapshot): D1Prediction | null {
  return _engine.updateAndPredict(_artifact, snap);
}
