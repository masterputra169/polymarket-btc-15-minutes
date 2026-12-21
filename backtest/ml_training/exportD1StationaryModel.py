#!/usr/bin/env python3
"""Export the verified 24-feature Stationary Zero-Intercept 1 Hz Ridge-Logit Model (D1).

Methodology (strictly zero-leakage):
  1. Chronological market-level split by `slug_timestamp` with 2-market (30-min) purge gaps:
     TRAIN (50%) -> 2-mkt purge -> SELECT (20%) -> 2-mkt purge -> UNTOUCHED VALIDATE (30%).
  2. 24 purely stationary, sign-antisymmetric directional microstructure, cross-exchange lead-lag,
     stale-quote, and locked-TWAP physics features (zero non-stationary level features, zero intercept).
  3. Scale each feature by TRAIN RMS (preserving exact odd symmetry f(-x) = -f(x)), clip to [-6, 6].
  4. Select L2 penalty lambda strictly on TRAIN -> SELECT (minimizing SELECT log-loss with fixed
     base_margin = logit(clip(up_mid, 1e-4, 1 - 1e-4))).
  5. Evaluate TRAIN-only model on untouched VALIDATE, then refit final production weights on
     TRAIN + SELECT using identical per-sample regularization (lam_full = lam * N_tr_sel / N_tr),
     evaluating once on untouched VALIDATE and embedding parity test vectors in the artifact.
  6. Writes `public/ml/d1_stationary_1hz.json` for zero-dependency TypeScript inference in
     `bot/src/ml/d1StationaryModel.ts`.
"""

from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timezone

import numpy as np
import pandas as pd
from scipy.optimize import minimize
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss, roc_auc_score

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
DEFAULT_OUT = os.path.join(ROOT, "public", "ml", "d1_stationary_1hz.json")
EPS = 1e-4
CLIP_Z = 6.0
RNG = np.random.default_rng(20261221)

D1_FEATURE_NAMES: list[str] = [
    "logit_micro_off",
    "imb1_c",
    "imb5_c",
    "ofi1c_3s",
    "ofi5c_3s",
    "ofi1c_10s",
    "ofi5c_10s",
    "hawk_imb_3s",
    "hawk_imb_10s",
    "tf_lr_15s",
    "btc_ret_3s",
    "btc_minus_ora_ret_3s",
    "kf_vel_bps_s",
    "kf_innov_z",
    "logit_lag_3s",
    "logit_lag_5s",
    "logit_since_book",
    "logit_ora_lag_3s",
    "stale_x_theo_dp",
    "logit_twap300_off",
    "logit_twap_t3_off",
    "logit_twap_btc_off",
    "twap_btc_off_x_final",
    "twap_300_off_x_final",
]


def logit(p: np.ndarray, eps: float = EPS) -> np.ndarray:
    c = np.clip(np.asarray(p, dtype=np.float64), eps, 1.0 - eps)
    return np.log(c / (1.0 - c))


def sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(np.asarray(x, dtype=np.float64), -30.0, 30.0)))


def ece_score(y: np.ndarray, p: np.ndarray, n_bins: int = 10) -> float:
    bins = np.linspace(0.0, 1.0, n_bins + 1)
    idx = np.clip(np.digitize(p, bins[1:-1]), 0, n_bins - 1)
    ece = 0.0
    n = len(y)
    for b in range(n_bins):
        m = idx == b
        cnt = int(m.sum())
        if cnt > 0:
            ece += (cnt / n) * abs(float(p[m].mean()) - float(y[m].mean()))
    return float(ece)


def bss_ci(
    y: np.ndarray, p: np.ndarray, p_ref: np.ndarray, slugs: np.ndarray, n_boot: int = 1000
) -> tuple[float, float, float]:
    bp = (p - y) ** 2
    br = (p_ref - y) ** 2
    _, inv = np.unique(slugs, return_inverse=True)
    sp = np.bincount(inv, weights=bp)
    sr = np.bincount(inv, weights=br)
    point = 1.0 - float(sp.sum()) / max(float(sr.sum()), 1e-12)
    idx = RNG.integers(0, len(sp), (n_boot, len(sp)))
    boots = 1.0 - sp[idx].sum(axis=1) / np.maximum(sr[idx].sum(axis=1), 1e-12)
    return point * 100.0, float(np.percentile(boots, 2.5)) * 100.0, float(np.percentile(boots, 97.5)) * 100.0


def eval_preds(y: np.ndarray, p: np.ndarray, p_mid: np.ndarray, slugs: np.ndarray) -> dict[str, object]:
    p_c = np.clip(p, EPS, 1.0 - EPS)
    m_c = np.clip(p_mid, EPS, 1.0 - EPS)
    bss, lo, hi = bss_ci(y, p_c, m_c, slugs)
    return {
        "rows": int(len(y)),
        "mkts": int(len(np.unique(slugs))),
        "brier": round(float(brier_score_loss(y, p_c)), 6),
        "brier_mid": round(float(brier_score_loss(y, m_c)), 6),
        "bss_pct": round(bss, 4),
        "bss_ci95": [round(lo, 4), round(hi, 4)],
        "logloss": round(float(log_loss(y, p_c)), 6),
        "auc": round(float(roc_auc_score(y, p_c)), 4),
        "ece": round(ece_score(y, p_c), 4),
        "acc": round(float(accuracy_score(y, p_c >= 0.5)) * 100.0, 2),
    }


def compute_d1_matrix(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    mid = df["up_mid"].to_numpy(dtype=np.float64)
    mic = df["microprice"].fillna(df["up_mid"]).to_numpy(dtype=np.float64)
    l_mid = logit(mid)
    l_mic = logit(mic)
    secs = df["secs_into"].to_numpy(dtype=np.float64)

    lock_w = np.clip((secs - 810.0) / 90.0, 0.0, 1.0)
    stale_flag = (df["ua_ms"].to_numpy(dtype=np.float64) >= 1500.0).astype(np.float64)
    inv_var = 1.0 / np.maximum(mid * (1.0 - mid), 0.02)

    logit_twap300_off = np.clip(logit(df["p_twap_300"].to_numpy(dtype=np.float64)) - l_mid, -5.0, 5.0)
    logit_twap_t3_off = np.clip(logit(df["p_twap_t3"].to_numpy(dtype=np.float64)) - l_mid, -5.0, 5.0)
    logit_twap_btc_off = np.clip(logit(df["p_twap_btc_lead"].to_numpy(dtype=np.float64)) - l_mid, -5.0, 5.0)

    cols = {
        "logit_micro_off": l_mic - l_mid,
        "imb1_c": df["imb1"].to_numpy(dtype=np.float64) - 0.5,
        "imb5_c": df["imb5"].to_numpy(dtype=np.float64) - 0.5,
        "ofi1c_3s": df["ofi1c_3s"].to_numpy(dtype=np.float64),
        "ofi5c_3s": df["ofi5c_3s"].to_numpy(dtype=np.float64),
        "ofi1c_10s": df["ofi1c_10s"].to_numpy(dtype=np.float64),
        "ofi5c_10s": df["ofi5c_10s"].to_numpy(dtype=np.float64),
        "hawk_imb_3s": df["hawk_imb_3s"].to_numpy(dtype=np.float64),
        "hawk_imb_10s": df["hawk_imb_10s"].to_numpy(dtype=np.float64),
        "tf_lr_15s": df["tf_lr_15s"].to_numpy(dtype=np.float64),
        "btc_ret_3s": df["btc_ret_3s"].to_numpy(dtype=np.float64),
        "btc_minus_ora_ret_3s": df["btc_minus_ora_ret_3s"].to_numpy(dtype=np.float64),
        "kf_vel_bps_s": df["kf_vel_bps_s"].to_numpy(dtype=np.float64),
        "kf_innov_z": df["kf_innov_z"].to_numpy(dtype=np.float64),
        "logit_lag_3s": np.clip(df["implied_clob_lag_3s"].to_numpy(dtype=np.float64) * inv_var, -4.0, 4.0),
        "logit_lag_5s": np.clip(df["implied_clob_lag_5s"].to_numpy(dtype=np.float64) * inv_var, -4.0, 4.0),
        "logit_since_book": np.clip(df["theo_dp_since_book"].to_numpy(dtype=np.float64) * inv_var, -4.0, 4.0),
        "logit_ora_lag_3s": np.clip(df["implied_ora_lag_3s"].to_numpy(dtype=np.float64) * inv_var, -4.0, 4.0),
        "stale_x_theo_dp": stale_flag * df["theo_dp_since_book"].to_numpy(dtype=np.float64),
        "logit_twap300_off": logit_twap300_off,
        "logit_twap_t3_off": logit_twap_t3_off,
        "logit_twap_btc_off": logit_twap_btc_off,
        "twap_btc_off_x_final": logit_twap_btc_off * lock_w,
        "twap_300_off_x_final": logit_twap300_off * lock_w,
    }
    X = np.column_stack([cols[name] for name in D1_FEATURE_NAMES])
    X = np.nan_to_num(X, nan=0.0, posinf=0.0, neginf=0.0)
    return X, l_mid


def fit_ridge_zero_intercept(
    X_fit: np.ndarray, y_fit: np.ndarray, m_fit: np.ndarray, lam: float
) -> tuple[np.ndarray, np.ndarray]:
    rms = np.sqrt(np.mean(X_fit ** 2, axis=0)) + 1e-6
    Z = np.clip(X_fit / rms, -CLIP_Z, CLIP_Z)
    n, d = Z.shape

    def obj(w: np.ndarray) -> tuple[float, np.ndarray]:
        z = m_fit + Z @ w
        ll = float(np.mean(np.logaddexp(0.0, z) - y_fit * z)) + (0.5 * lam / n) * float(np.sum(w ** 2))
        p = sigmoid(z)
        err = (p - y_fit) / n
        grad = Z.T @ err + (lam / n) * w
        return ll, grad

    res = minimize(obj, np.zeros(d, dtype=np.float64), jac=True, method="L-BFGS-B")
    return res.x, rms


def predict_d1(X: np.ndarray, m_mid: np.ndarray, w: np.ndarray, rms: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    Z = np.clip(X / rms, -CLIP_Z, CLIP_Z)
    delta = Z @ w
    return sigmoid(m_mid + delta), delta


def main() -> None:
    ap = argparse.ArgumentParser(description="Train & export D1 Stationary 1 Hz Ridge-Logit JSON")
    ap.add_argument("--input", required=True, help="Path to tape_1hz_features.pkl (or .parquet)")
    ap.add_argument("--split-meta", default=None, help="Optional canonical split_meta.json path")
    ap.add_argument("--output", default=DEFAULT_OUT, help="Output JSON artifact path")
    args = ap.parse_args()

    df = pd.read_pickle(args.input) if args.input.endswith(".pkl") else pd.read_parquet(args.input)
    df = df.sort_values(["slug_timestamp", "secs_into"]).reset_index(drop=True)
    ts = df["slug_timestamp"].to_numpy(dtype=np.int64)
    y = df["label"].to_numpy(dtype=int)
    mid = df["up_mid"].to_numpy(dtype=np.float64)

    if args.split_meta and os.path.exists(args.split_meta):
        with open(args.split_meta, "r", encoding="utf-8") as fh:
            sm = json.load(fh)
        m_tr = (ts >= sm["train_ts_range"][0]) & (ts <= sm["train_ts_range"][1])
        m_sel = (ts >= sm["select_ts_range"][0]) & (ts <= sm["select_ts_range"][1])
        m_val = (ts >= sm["val_ts_range"][0]) & (ts <= sm["val_ts_range"][1])
    else:
        uniq = np.sort(np.unique(ts))
        n = len(uniq)
        purge = 2
        tr_end = int(n * 0.50)
        sel_start = tr_end + purge
        sel_end = sel_start + int(n * 0.20)
        val_start = sel_end + purge
        sm = {
            "n_total_mkts": int(n),
            "purge_mkts": purge,
            "train_n_mkts": int(tr_end),
            "train_ts_range": [int(uniq[0]), int(uniq[tr_end - 1])],
            "select_n_mkts": int(sel_end - sel_start),
            "select_ts_range": [int(uniq[sel_start]), int(uniq[sel_end - 1])],
            "val_n_mkts": int(n - val_start),
            "val_ts_range": [int(uniq[val_start]), int(uniq[-1])],
        }
        m_tr = (ts >= sm["train_ts_range"][0]) & (ts <= sm["train_ts_range"][1])
        m_sel = (ts >= sm["select_ts_range"][0]) & (ts <= sm["select_ts_range"][1])
        m_val = (ts >= sm["val_ts_range"][0]) & (ts <= sm["val_ts_range"][1])

    # Strict disjointness & purge-gap assertions
    assert int(ts[m_tr].max()) + 900 < int(ts[m_sel].min()), "TRAIN->SELECT purge gap violated"
    assert int(ts[m_sel].max()) + 900 < int(ts[m_val].min()), "SELECT->VALIDATE purge gap violated"

    X, l_mid = compute_d1_matrix(df)

    # 1. Select lambda strictly on TRAIN -> SELECT
    best_lam, best_ll, w_tr, rms_tr = None, 1e9, None, None
    for lam in (10.0, 50.0, 200.0, 1000.0, 5000.0):
        w_cand, rms_cand = fit_ridge_zero_intercept(X[m_tr], y[m_tr], l_mid[m_tr], lam)
        p_sel_cand, _ = predict_d1(X[m_sel], l_mid[m_sel], w_cand, rms_cand)
        sll = float(log_loss(y[m_sel], np.clip(p_sel_cand, EPS, 1.0 - EPS)))
        if sll < best_ll:
            best_ll, best_lam, w_tr, rms_tr = sll, lam, w_cand, rms_cand

    p_sel_tr, _ = predict_d1(X[m_sel], l_mid[m_sel], w_tr, rms_tr)
    p_val_tr, _ = predict_d1(X[m_val], l_mid[m_val], w_tr, rms_tr)
    r_tr_sel = eval_preds(y[m_sel], p_sel_tr, mid[m_sel], ts[m_sel])
    r_tr_val = eval_preds(y[m_val], p_val_tr, mid[m_val], ts[m_val])

    # 2. Refit production weights on TRAIN + SELECT (preserving exact per-sample regularization lam / N)
    m_tr_sel = m_tr | m_sel
    lam_full = float(best_lam) * (float(m_tr_sel.sum()) / float(m_tr.sum()))
    w_prod, rms_prod = fit_ridge_zero_intercept(X[m_tr_sel], y[m_tr_sel], l_mid[m_tr_sel], lam_full)
    p_val_prod, delta_val_prod = predict_d1(X[m_val], l_mid[m_val], w_prod, rms_prod)
    r_prod_val = eval_preds(y[m_val], p_val_prod, mid[m_val], ts[m_val])

    # 3. Validate pocket metrics for production weights
    df_v = df[m_val].reset_index(drop=True)
    y_v = y[m_val]
    mid_v = mid[m_val]
    ts_v = ts[m_val]
    dp_v = np.abs(p_val_prod - mid_v)
    pockets = {
        "shock_all": eval_preds(y_v[df_v["sample_type"] == "shock"], p_val_prod[df_v["sample_type"] == "shock"], mid_v[df_v["sample_type"] == "shock"], ts_v[df_v["sample_type"] == "shock"]),
        "extreme_shock_lag8c": eval_preds(y_v[df_v["implied_clob_lag_3s"].abs() >= 0.08], p_val_prod[df_v["implied_clob_lag_3s"].abs() >= 0.08], mid_v[df_v["implied_clob_lag_3s"].abs() >= 0.08], ts_v[df_v["implied_clob_lag_3s"].abs() >= 0.08]),
        "stale_book_theo3c": eval_preds(y_v[df_v["theo_dp_since_book"].abs() >= 0.03], p_val_prod[df_v["theo_dp_since_book"].abs() >= 0.03], mid_v[df_v["theo_dp_since_book"].abs() >= 0.03], ts_v[df_v["theo_dp_since_book"].abs() >= 0.03]),
        "strong_shift_dp5c": eval_preds(y_v[dp_v >= 0.05], p_val_prod[dp_v >= 0.05], mid_v[dp_v >= 0.05], ts_v[dp_v >= 0.05]),
        "final_60s": eval_preds(y_v[df_v["secs_into"] >= 840.0], p_val_prod[df_v["secs_into"] >= 840.0], mid_v[df_v["secs_into"] >= 840.0], ts_v[df_v["secs_into"] >= 840.0]),
    }

    # 4. Build 3 deterministic parity test vectors from VALIDATE (normal, positive shift, negative shift)
    X_val = X[m_val]
    pos_idx = int(np.argmax(delta_val_prod))
    neg_idx = int(np.argmin(delta_val_prod))
    mid_idx = int(len(delta_val_prod) // 2)
    parity_vectors = []
    for tag, idx in [("mid_sample", mid_idx), ("max_pos_shift", pos_idx), ("max_neg_shift", neg_idx)]:
        parity_vectors.append({
            "tag": tag,
            "up_mid": float(mid_v[idx]),
            "features": [float(v) for v in X_val[idx]],
            "expected_logit_delta": float(delta_val_prod[idx]),
            "expected_prob_up": float(p_val_prod[idx]),
        })

    artifact = {
        "schema_version": 1,
        "model_id": "d1-stationary-1hz-20261221",
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "model_type": "zero_intercept_logit_residual",
        "base_margin": "logit_up_mid",
        "logit_eps": EPS,
        "clip_z": CLIP_Z,
        "feature_names": D1_FEATURE_NAMES,
        "rms_scales": [float(v) for v in rms_prod],
        "weights": [float(v) for v in w_prod],
        "intercept": 0.0,
        "regularization_lambda_select": float(best_lam),
        "regularization_lambda_prod": round(lam_full, 4),
        "trained_on": "TRAIN+SELECT",
        "train_select_rows": int(m_tr_sel.sum()),
        "train_select_mkts": int(len(np.unique(ts[m_tr_sel]))),
        "split_meta": sm,
        "metrics": {
            "train_only_on_select": r_tr_sel,
            "train_only_on_validate": r_tr_val,
            "prod_train_select_on_validate": r_prod_val,
            "prod_validate_pockets": pockets,
        },
        "parity_test_vectors": parity_vectors,
    }

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(artifact, fh, indent=2)

    print(f"Exported {args.output} ({len(D1_FEATURE_NAMES)} features, lam_sel={best_lam}, lam_prod={lam_full:.1f})")
    print(f"  TRAIN-only  -> VALIDATE BSS: {r_tr_val['bss_pct']:+.4f}% CI={r_tr_val['bss_ci95']} B={r_tr_val['brier']:.6f}")
    print(f"  TRAIN+SEL   -> VALIDATE BSS: {r_prod_val['bss_pct']:+.4f}% CI={r_prod_val['bss_ci95']} B={r_prod_val['brier']:.6f} LL={r_prod_val['logloss']:.6f} ECE={r_prod_val['ece']:.4f}")
    for k, v in pockets.items():
        print(f"    pocket[{k:20s}]: n={v['rows']:5d} BSS={v['bss_pct']:+.3f}% CI={v['bss_ci95']}")


if __name__ == "__main__":
    main()
