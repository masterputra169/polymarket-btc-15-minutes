#!/usr/bin/env python3
"""Empirical Final-Minute (15-45s left) Alpha & Microstructure Study.

Evaluates whether the 75-day Market Tape supports a profitable secondary strategy
in the final minute (secs_into in [855, 870, 885] => 45s, 30s, 15s remaining)
under real CLOB L2 asks, live spreads, and CLOB V2 taker fees (0.07 * (1 - ask)).
"""

from __future__ import annotations

import argparse
import json
import math
import os
from datetime import UTC, datetime

import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.metrics import accuracy_score, brier_score_loss, roc_auc_score

from mltrain.features import engineer_features
from mltrain.metrics import calibration_summary, deflated_sharpe_ratio

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
RNG = np.random.default_rng(2026)

META_EXCLUDE_COLS = {
    "slug_timestamp",
    "secs_into",
    "label",
    "ptb_exact",
    "v2_prob_up",
    "up_mid",
    "up_bid",
    "up_ask",
    "dn_bid",
    "dn_ask",
    "microprice",
    "imb1",
    "imb5",
    "spread_up",
    "live_basis_usd",
    "cross_feed_skew_usd",
    "binance_dist_pct",
    "oracle_dist_pct",
    "twap_p",
}

FINAL_SECS = (855, 870, 885)


def logit(p: np.ndarray | float, eps: float = 1e-4) -> np.ndarray:
    arr = np.clip(np.asarray(p, dtype=float), eps, 1.0 - eps)
    return np.log(arr / (1.0 - arr))


def sigmoid(x: np.ndarray | float) -> np.ndarray:
    arr = np.clip(np.asarray(x, dtype=float), -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-arr))


def norm_cdf(z: np.ndarray) -> np.ndarray:
    return 0.5 * (1.0 + np.vectorize(math.erf)(np.asarray(z, dtype=float) / math.sqrt(2.0)))


def fee_per_dollar(ask: np.ndarray | float) -> np.ndarray | float:
    return 0.07 * (1.0 - ask)


def eval_tree_vec(node: dict, X: np.ndarray, name_to_idx: dict[str, int]) -> np.ndarray:
    if "leaf" in node:
        return np.full(len(X), float(node["leaf"]), dtype=np.float64)
    idx = name_to_idx.get(node.get("split", ""), -1)
    thresh = float(np.float32(node.get("split_condition", 0.0)))
    children = {int(c["nodeid"]): c for c in node.get("children", [])}
    yes_node = children.get(int(node["yes"]))
    no_node = children.get(int(node["no"]))
    miss_node = children.get(int(node.get("missing")))
    if idx < 0 or idx >= X.shape[1] or yes_node is None or no_node is None:
        return np.zeros(len(X), dtype=np.float64)
    col = X[:, idx].astype(np.float32)
    nan_mask = np.isnan(col)
    go_yes = col < thresh
    out = np.empty(len(X), dtype=np.float64)
    if np.any(nan_mask) and miss_node is not None:
        out[nan_mask] = eval_tree_vec(miss_node, X[nan_mask], name_to_idx)
    valid = ~nan_mask
    ym = valid & go_yes
    nm = valid & (~go_yes)
    if np.any(ym):
        out[ym] = eval_tree_vec(yes_node, X[ym], name_to_idx)
    if np.any(nm):
        out[nm] = eval_tree_vec(no_node, X[nm], name_to_idx)
    return out


def score_hybrid_overlay(hyb_path: str, df: pd.DataFrame) -> np.ndarray:
    with open(hyb_path, encoding="utf-8") as fh:
        payload = json.load(fh)
    feat_names = payload["feature_names"]
    base_cols = df[feat_names[:-1]].to_numpy(dtype=np.float32)
    v2_minus_mkt = (logit(df["v2_prob_up"].to_numpy()) - logit(df["up_mid"].to_numpy())).astype(
        np.float32
    )
    X = np.column_stack([base_cols, v2_minus_mkt])
    name_to_idx = {n: i for i, n in enumerate(feat_names)}
    margin = logit(df["v2_prob_up"].to_numpy(), eps=float(payload.get("logit_eps", 1e-4)))
    leaf_sum = np.zeros(len(df), dtype=np.float64)
    for t in payload["trees"]:
        leaf_sum += eval_tree_vec(t, X, name_to_idx)
    return sigmoid(margin + leaf_sum)


def market_block_skill_ci(
    y: np.ndarray, p: np.ndarray, m: np.ndarray, slugs: np.ndarray, n_boot: int = 1500
) -> tuple[float, float, float]:
    bp = (p - y) ** 2
    bm = (m - y) ** 2
    _, inv = np.unique(slugs, return_inverse=True)
    sp = np.bincount(inv, weights=bp)
    sm = np.bincount(inv, weights=bm)
    point = float(1.0 - sp.sum() / max(sm.sum(), 1e-9))
    idx = RNG.integers(0, len(sp), (n_boot, len(sp)))
    boots = 1.0 - sp[idx].sum(axis=1) / np.maximum(sm[idx].sum(axis=1), 1e-9)
    return point, float(np.percentile(boots, 2.5)), float(np.percentile(boots, 97.5))


def eval_probs(df_sub: pd.DataFrame, col: str) -> dict[str, object]:
    y = df_sub["label"].to_numpy(dtype=int)
    p = np.clip(df_sub[col].to_numpy(dtype=float), 1e-4, 1.0 - 1e-4)
    mkt = np.clip(df_sub["up_mid"].to_numpy(dtype=float), 1e-4, 1.0 - 1e-4)
    slugs = df_sub["slug_timestamp"].to_numpy(dtype=int)
    cal = calibration_summary(y, p, bins=10)
    sk, lo, hi = market_block_skill_ci(y, p, mkt, slugs)
    return {
        "rows": len(df_sub),
        "mkts": int(df_sub["slug_timestamp"].nunique()),
        "acc": round(float(accuracy_score(y, p >= 0.5)) * 100.0, 2),
        "auc": round(float(roc_auc_score(y, p)), 4),
        "brier": round(float(brier_score_loss(y, p)), 4),
        "ece": round(float(cal["ece"]), 4),
        "skill": round(sk * 100.0, 2),
        "ci95": [round(lo * 100.0, 2), round(hi * 100.0, 2)],
    }


def simulate_final_sweep(
    df_fin: pd.DataFrame,
    col: str,
    price_cap: float,
    min_edge: float,
    stake_usd: float = 2.0,
    n_trials: int = 36,
) -> dict[str, object]:
    sub = df_fin.sort_values(["slug_timestamp", "secs_into"])
    p_up = np.clip(sub[col].to_numpy(dtype=float), 1e-4, 1.0 - 1e-4)
    side_up = p_up >= 0.5
    prob_side = np.where(side_up, p_up, 1.0 - p_up)
    ask = np.where(
        side_up,
        sub["up_ask"].to_numpy(dtype=float),
        sub["dn_ask"].to_numpy(dtype=float),
    )
    fee = fee_per_dollar(ask)
    edge = prob_side - ask - fee
    cand = (ask >= 0.40) & (ask <= price_cap) & (edge >= min_edge)
    kept = sub[cand].groupby("slug_timestamp", as_index=False).first()
    if len(kept) == 0:
        return {
            "trades": 0,
            "wr": None,
            "be": None,
            "margin": None,
            "pnl": 0.0,
            "roi": 0.0,
            "pf": None,
            "maxdd": 0.0,
            "sr": None,
            "dsr": None,
        }
    k_up = kept[col].to_numpy(dtype=float) >= 0.5
    k_y = kept["label"].to_numpy(dtype=int)
    k_win = np.where(k_up, k_y == 1, k_y == 0)
    k_ask = np.where(
        k_up, kept["up_ask"].to_numpy(dtype=float), kept["dn_ask"].to_numpy(dtype=float)
    )
    k_fee = fee_per_dollar(k_ask)
    ret = np.where(k_win, (1.0 / k_ask - 1.0), -1.0) - k_fee
    pnl_arr = ret * stake_usd
    cum = np.cumsum(pnl_arr)
    peaks = np.maximum.accumulate(np.insert(cum, 0, 0.0))[1:]
    max_dd = float(np.max(np.maximum(0.0, peaks - cum)))
    gw = float(pnl_arr[pnl_arr > 0].sum())
    gl = float(np.abs(pnl_arr[pnl_arr < 0].sum()))
    be = float(np.mean(k_ask + 0.07 * k_ask * (1.0 - k_ask))) * 100.0
    wr = float(np.mean(k_win)) * 100.0
    pnl_sum = float(pnl_arr.sum())
    dsr = deflated_sharpe_ratio(ret, n_trials=n_trials)
    return {
        "trades": len(kept),
        "wr": round(wr, 2),
        "be": round(be, 2),
        "margin": round(wr - be, 2),
        "pnl": round(pnl_sum, 2),
        "roi": round(pnl_sum / (len(kept) * stake_usd) * 100.0, 2),
        "pf": round(gw / gl, 2) if gl > 0 else 99.9,
        "maxdd": round(max_dd, 2),
        "sr": dsr["sharpe"],
        "dsr": dsr["dsr"],
    }


def main() -> None:
    default_in = os.path.join(HERE, "tape_v4_panel_base20261207.csv")
    if not os.path.exists(default_in):
        default_in = os.path.join(HERE, "tape_v4_panel.csv")
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=default_in)
    ap.add_argument(
        "--hybrid", default=os.path.join(ROOT, "public", "ml", "hybrid_residual_v4.json")
    )
    ap.add_argument(
        "--out-md", default=os.path.join(ROOT, "analysis", "2026-12-07", "final-minute-study.md")
    )
    args = ap.parse_args()

    df = pd.read_csv(args.input)
    df = df[
        df["v2_prob_up"].notna()
        & (df["up_mid"] > 0.01)
        & (df["up_mid"] < 0.99)
        & (df["up_ask"] > 0.01)
        & (df["dn_ask"] > 0.01)
    ].copy()
    df.sort_values(["slug_timestamp", "secs_into"], inplace=True)
    df.reset_index(drop=True, inplace=True)

    base_cols = [c for c in df.columns if c not in META_EXCLUDE_COLS]
    X_eng, full_cols = engineer_features(df[base_cols].to_numpy(dtype=np.float32), base_cols)

    uniq_slugs = np.sort(df["slug_timestamp"].unique())
    n_mkts = len(uniq_slugs)
    embargo = 16
    tr_end = int(n_mkts * 0.65)
    val_start = tr_end + embargo
    val_end = val_start + int(n_mkts * 0.13)
    test_start = val_end + embargo

    tr_slugs = set(uniq_slugs[:tr_end])
    val_slugs = set(uniq_slugs[val_start:val_end])
    test_slugs = set(uniq_slugs[test_start:])

    m_tr = df["slug_timestamp"].isin(tr_slugs).to_numpy()
    m_val = df["slug_timestamp"].isin(val_slugs).to_numpy()
    m_test = df["slug_timestamp"].isin(test_slugs).to_numpy()

    y = df["label"].to_numpy(dtype=int)
    dtr = xgb.DMatrix(X_eng[m_tr], label=y[m_tr], feature_names=full_cols)
    dval = xgb.DMatrix(X_eng[m_val], label=y[m_val], feature_names=full_cols)
    dall = xgb.DMatrix(X_eng, feature_names=full_cols)
    bst = xgb.train(
        {
            "objective": "binary:logistic",
            "eval_metric": "logloss",
            "tree_method": "hist",
            "max_depth": 3,
            "learning_rate": 0.02,
            "min_child_weight": 200,
            "subsample": 0.75,
            "colsample_bytree": 0.60,
            "reg_lambda": 15.0,
            "reg_alpha": 1.0,
            "gamma": 0.5,
            "seed": 42,
        },
        dtr,
        num_boost_round=1500,
        evals=[(dval, "val")],
        early_stopping_rounds=80,
        verbose_eval=False,
    )
    df["v4_standalone"] = bst.predict(dall, iteration_range=(0, bst.best_iteration + 1))
    df["twap_physics"] = np.clip(
        norm_cdf(df["twap_physics_z"].fillna(0).to_numpy()), 1e-4, 1.0 - 1e-4
    )
    df["v4_hybrid"] = score_hybrid_overlay(args.hybrid, df)

    fin_mask = m_test & df["secs_into"].isin(FINAL_SECS).to_numpy()
    df_fin = df[fin_mask].copy()

    def ts_iso(ts: int) -> str:
        return datetime.fromtimestamp(int(ts), tz=UTC).strftime("%Y-%m-%d %H:%MZ")

    # Microstructure audit on side of higher prob (market favorite ask + spread)
    fav_ask = np.maximum(df_fin["up_ask"].to_numpy(), df_fin["dn_ask"].to_numpy())
    sp_up = (
        df_fin["spread_up"].to_numpy()
        if "spread_up" in df_fin.columns
        else (df_fin["up_ask"] - df_fin["up_bid"]).to_numpy()
    )
    pct_sp_2c = float(np.mean(sp_up <= 0.02)) * 100.0
    pct_sp_5c = float(np.mean(sp_up <= 0.05)) * 100.0

    models = [
        ("up_mid", "CLOB L2 Mid"),
        ("twap_physics", "TWAP Physics Z"),
        ("v4_standalone", "v4 Standalone (88f)"),
        ("v4_hybrid", "v4 Hybrid (20261207)"),
    ]
    prob_rows = [(label, eval_probs(df_fin, col)) for col, label in models]

    caps = [0.75, 0.85, 0.90]
    edges = [0.03, 0.05, 0.08]
    sweep_rows = []
    for col, label in models[1:]:
        for cap in caps:
            for ed in edges:
                r = simulate_final_sweep(df_fin, col, price_cap=cap, min_edge=ed)
                sweep_rows.append((label, cap, ed, r))

    any_positive = any(
        r["trades"] >= 10 and r["pnl"] > 0 and (r["dsr"] or 0) >= 0.70 for _, _, _, r in sweep_rows
    )
    verdict = (
        "GO (positive net-of-fee PnL & DSR >= 0.70)"
        if any_positive
        else "NO-GO (negative or insufficient net-of-fee edge after spread/fee)"
    )

    lines = [
        "# Final-Minute (15–45s Left) Empirical Alpha & Microstructure Study",
        "",
        f"**Dataset:** {os.path.basename(args.input)} | **Strict Test OOS:** {len(test_slugs):,} markets (`{ts_iso(uniq_slugs[test_start])}` → `{ts_iso(uniq_slugs[-1])}`)  ",
        f"**Final-Minute Slice (`45s, 30s, 15s` left):** `{len(df_fin):,}` snapshots across `{df_fin['slug_timestamp'].nunique():,}` markets.",
        "",
        "## 1. Probability Accuracy & Skill vs CLOB Mid (Strict OOS)",
        "",
        "| Model | Acc | AUC | Brier | ECE | Skill vs Mid [CI95] |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for label, m in prob_rows:
        lines.append(
            f"| {label} | {m['acc']}% | {m['auc']} | {m['brier']} | {m['ece']} | {m['skill']:+.2f}% [{m['ci95'][0]:+.2f}, {m['ci95'][1]:+.2f}] |"
        )

    lines.extend(
        [
            "",
            "## 2. Final-Minute Liquidity & Spread Audit",
            "",
            f"- **Favorite Best Ask:** median `{np.median(fav_ask)*100:.1f}c` · p90 `{np.percentile(fav_ask, 90)*100:.1f}c`",
            f"- **Orderbook Spread:** median `{np.median(sp_up)*100:.1f}c` · p90 `{np.percentile(sp_up, 90)*100:.1f}c`",
            f"- **Spread <= 2c:** `{pct_sp_2c:.1f}%` · **Spread <= 5c:** `{pct_sp_5c:.1f}%`",
            "",
            "## 3. Real-Ask + CLOB V2 Taker Fee Execution Sweep (`$2`/trade)",
            "",
            "| Model | Cap | MinEdge | Trades | WR% | BE% | Margin | PnL | ROI% | PF | MaxDD | SR | DSR |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ]
    )
    for label, cap, ed, r in sweep_rows:
        wr_s = f"{r['wr']:.1f}%" if r["wr"] is not None else "—"
        be_s = f"{r['be']:.1f}%" if r["be"] is not None else "—"
        mg_s = f"{r['margin']:+.1f}pp" if r["margin"] is not None else "—"
        pf_s = f"{r['pf']:.2f}" if r["pf"] is not None else "—"
        sr_s = f"{r['sr']:+.3f}" if r["sr"] is not None else "—"
        dsr_s = f"{r['dsr']:.4f}" if r["dsr"] is not None else "—"
        lines.append(
            f"| {label} | {int(cap*100)}c | {int(ed*100)}% | {r['trades']} | {wr_s} | {be_s} | {mg_s} | "
            f"${r['pnl']:+.2f} | {r['roi']:+.1f}% | {pf_s} | ${r['maxdd']:.2f} | {sr_s} | {dsr_s} |"
        )

    lines.extend(["", f"## 4. Verdict: **{verdict}**", ""])

    os.makedirs(os.path.dirname(args.out_md), exist_ok=True)
    with open(args.out_md, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))

    print(f"[FinalMin] Saved {args.out_md} | Verdict: {verdict}")
    print("\n".join(lines[:35]))


if __name__ == "__main__":
    main()
