#!/usr/bin/env python3
"""Secret-free Google Colab CLI runner for BTC 15m XGBoost/LightGBM + Hybrid v4 training.

Bundles ONLY allowlisted Python training code and selected CSVs (never `.env`,
keys, wallet credentials, or `bot/data/`), provisions a Colab GPU session via
`google-colab-cli`, runs Optuna/training remotely (`--device auto`), downloads the
resulting model artifacts into `--output-dir`, and stops the Colab VM cleanly.

Usage:
  python backtest/ml_training/colabRetrain.py --dry-run
  npm run ml:colab -- --gpu T4 --tune-trials 60 --lgb-tune-trials 15
  npm run ml:colab -- --gpu L4 --panel backtest/ml_training/tape_v4_panel.csv
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import tempfile
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
DEFAULT_COLAB_EXE = os.path.expanduser(r"~\.local\bin\colab.exe")

ALLOWLIST_SCRIPTS = (
    "trainXGBoost_v3.py",
    "exportHybridResidualV4.py",
    "trainStage2PipelineV4.py",
    "requirements.txt",
)


def find_colab_bin(explicit: str | None = None) -> str:
    if explicit and os.path.exists(explicit):
        return explicit
    found = shutil.which("colab")
    if found:
        return found
    if os.name == "nt" and os.path.exists(DEFAULT_COLAB_EXE):
        return DEFAULT_COLAB_EXE
    raise FileNotFoundError(
        "google-colab-cli (`colab`) not found. Install via: uv tool install google-colab-cli"
    )


def build_bundle_zip(
    dest_zip: str,
    *,
    input_csv: str,
    panel_csv: str | None = None,
    base_norm: str | None = None,
) -> tuple[int, float]:
    """Create a secret-free zip archive containing only allowlisted trainer files & CSVs."""
    if not os.path.isfile(input_csv):
        raise FileNotFoundError(f"Training CSV not found: {input_csv}")

    count = 0
    with zipfile.ZipFile(dest_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as zf:
        for rel in ALLOWLIST_SCRIPTS:
            src = os.path.join(HERE, rel)
            if os.path.isfile(src):
                zf.write(src, arcname=rel)
                count += 1

        mltrain_dir = os.path.join(HERE, "mltrain")
        for dirpath, _dirnames, filenames in os.walk(mltrain_dir):
            if "__pycache__" in dirpath:
                continue
            for fn in sorted(filenames):
                if fn.endswith(".py"):
                    full = os.path.join(dirpath, fn)
                    arc = os.path.relpath(full, HERE).replace("\\", "/")
                    zf.write(full, arcname=arc)
                    count += 1

        zf.write(input_csv, arcname="training_data.csv")
        count += 1

        meta_sidecar = os.path.splitext(input_csv)[0] + ".meta.json"
        if os.path.isfile(meta_sidecar):
            zf.write(meta_sidecar, arcname="training_data.meta.json")
            count += 1

        if panel_csv and os.path.isfile(panel_csv):
            zf.write(panel_csv, arcname="tape_v4_panel.csv")
            count += 1
        if base_norm and os.path.isfile(base_norm):
            zf.write(base_norm, arcname="base_norm_browser.json")
            count += 1

    size_mb = os.path.getsize(dest_zip) / (1024 * 1024)
    return count, size_mb


def render_remote_script(
    *,
    tune_trials: int,
    lgb_tune_trials: int,
    holdout_frac: float,
    recency: bool,
    device: str,
    run_hybrid: bool,
) -> str:
    train_flags = [
        "trainXGBoost_v3.py",
        "--input",
        "training_data.csv",
        "--output-dir",
        "output",
        "--holdout-frac",
        str(holdout_frac),
        "--device",
        device,
    ]
    if tune_trials > 0:
        train_flags.extend(["--tune", "--tune-trials", str(tune_trials)])
    if lgb_tune_trials > 0:
        train_flags.extend(["--lgb-tune-trials", str(lgb_tune_trials)])
    if recency:
        train_flags.append("--recency")

    return f"""import json, os, subprocess, sys, zipfile

WORK = "/content/work"
os.makedirs(WORK, exist_ok=True)
with zipfile.ZipFile("/content/poly_colab_bundle.zip", "r") as zf:
    zf.extractall(WORK)
os.chdir(WORK)

reqs = [
    ("xgboost", "xgboost>=1.7.0"),
    ("lightgbm", "lightgbm>=4.0.0,<5.0.0"),
    ("optuna", "optuna>=3.0.0"),
    ("pandas", "pandas>=1.5.0"),
    ("sklearn", "scikit-learn>=1.2.0"),
]
missing = []
for mod, spec in reqs:
    try:
        __import__(mod)
    except ImportError:
        missing.append(spec)
if missing:
    print("[Colab] Installing:", missing, flush=True)
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", *missing])

cmd = [sys.executable, *{train_flags!r}]
print("[Colab] Running:", " ".join(cmd), flush=True)
subprocess.check_call(cmd)

if os.path.isfile("output/norm_browser.json") and os.path.isfile("output/xgboost_model.json"):
    norm = json.load(open("output/norm_browser.json", encoding="utf-8"))
    if not norm.get("model_id"):
        import hashlib
        from datetime import UTC, datetime
        sha = hashlib.sha256(open("output/xgboost_model.json", "rb").read()).hexdigest()[:6]
        fp = int(norm.get("feature_pipeline", 2) or 2)
        norm["model_id"] = f"{{datetime.now(UTC).strftime('%Y%m%d')}}-p{{fp}}-{{sha}}"
        json.dump(norm, open("output/norm_browser.json", "w", encoding="utf-8"), indent=2)

run_hyb = {run_hybrid!r}
if run_hyb and os.path.isfile("tape_v4_panel.csv") and os.path.isfile("output/norm_browser.json"):
    hyb_cmd = [
        sys.executable,
        "exportHybridResidualV4.py",
        "--input",
        "tape_v4_panel.csv",
        "--out",
        "output/hybrid_residual_v4.json",
        "--norm",
        "output/norm_browser.json",
        "--device",
        {device!r},
    ]
    print("[Colab] Running hybrid export:", " ".join(hyb_cmd), flush=True)
    subprocess.check_call(hyb_cmd)

out_zip = "/content/poly_colab_outputs.zip"
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as zf:
    for fn in sorted(os.listdir("output")):
        full = os.path.join("output", fn)
        if os.path.isfile(full):
            zf.write(full, arcname=fn)
print(f"[Colab] Packed {{out_zip}} ({{os.path.getsize(out_zip)/1024:.1f}} KB)", flush=True)
"""


def run_cmd(cmd: list[str]) -> None:
    print(f"> {' '.join(cmd)}")
    proc = subprocess.run(cmd, check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}): {' '.join(cmd)}. "
            "If this is an authentication error, run `colab usage` once in your terminal to complete Google OAuth2 login."
        )


def main() -> None:
    ap = argparse.ArgumentParser(description="Run PolyBTC15 Python retrain on Google Colab CLI")
    ap.add_argument("--input", default=os.path.join(HERE, "training_data.csv"))
    ap.add_argument("--panel", default=None, help="Optional tape_v4_panel.csv for Hybrid v4 export")
    ap.add_argument("--output-dir", default=os.path.join(HERE, "output_colab"))
    ap.add_argument("--session", default="polybtc15-retrain")
    ap.add_argument("--gpu", default="T4", choices=("T4", "L4", "A100", "G4", "H100", "none"))
    ap.add_argument("--high-mem", action="store_true")
    ap.add_argument("--tune-trials", type=int, default=60)
    ap.add_argument("--lgb-tune-trials", type=int, default=15)
    ap.add_argument("--holdout-frac", type=float, default=0.125)
    ap.add_argument("--no-recency", dest="recency", action="store_false")
    ap.add_argument("--device", default="auto", choices=("cpu", "cuda", "auto"))
    ap.add_argument("--keep-session", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="Build bundle & print commands only")
    ap.add_argument("--colab-bin", default=None)
    args = ap.parse_args()

    colab_bin = find_colab_bin(args.colab_bin)
    with tempfile.TemporaryDirectory(prefix="poly-colab-") as tmp:
        bundle_zip = os.path.join(tmp, "poly_colab_bundle.zip")
        n_files, size_mb = build_bundle_zip(
            bundle_zip,
            input_csv=args.input,
            panel_csv=args.panel,
        )
        remote_py = os.path.join(tmp, "remote_retrain.py")
        with open(remote_py, "w", encoding="utf-8") as fh:
            fh.write(
                render_remote_script(
                    tune_trials=args.tune_trials,
                    lgb_tune_trials=args.lgb_tune_trials,
                    holdout_frac=args.holdout_frac,
                    recency=args.recency,
                    device=args.device,
                    run_hybrid=bool(args.panel),
                )
            )

        print(f"[Bundle] {n_files} allowlisted files packed -> {size_mb:.2f} MB (zero secrets)")
        new_cmd = [colab_bin, "new", "--session", args.session]
        if args.gpu != "none":
            new_cmd.extend(["--gpu", args.gpu])
        if args.high_mem:
            new_cmd.append("--high-mem")
        up_cmd = [
            colab_bin,
            "upload",
            "-s",
            args.session,
            bundle_zip,
            "/content/poly_colab_bundle.zip",
        ]
        exec_cmd = [colab_bin, "exec", "-s", args.session, "--timeout", "0", "-f", remote_py]
        out_zip = os.path.join(args.output_dir, "poly_colab_outputs.zip")
        dl_cmd = [
            colab_bin,
            "download",
            "-s",
            args.session,
            "/content/poly_colab_outputs.zip",
            out_zip,
        ]
        stop_cmd = [colab_bin, "stop", "-s", args.session]

        if args.dry_run:
            print("[DRY-RUN] Commands that would run on Colab:")
            for c in (new_cmd, up_cmd, exec_cmd, dl_cmd, stop_cmd):
                print(" ", " ".join(c))
            return

        os.makedirs(args.output_dir, exist_ok=True)
        run_cmd(new_cmd)
        try:
            run_cmd(up_cmd)
            run_cmd(exec_cmd)
            run_cmd(dl_cmd)
        finally:
            if not args.keep_session:
                subprocess.run(stop_cmd, check=False)

        with zipfile.ZipFile(out_zip, "r") as zf:
            zf.extractall(args.output_dir)
        os.remove(out_zip)
        print(f"[DONE] Colab training outputs saved to {args.output_dir}")


if __name__ == "__main__":
    main()
