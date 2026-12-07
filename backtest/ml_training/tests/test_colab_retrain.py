"""Unit tests for colabRetrain secret-free bundling and remote script rendering."""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest

from colabRetrain import build_bundle_zip, render_remote_script

pytestmark = pytest.mark.unit


class TestColabBundleAndScript:
    def test_bundle_packs_meta_sidecar_and_excludes_secrets(self, tmp_path: Path) -> None:
        csv_path = tmp_path / "training_data.csv"
        csv_path.write_text("label\n1\n", encoding="utf-8")
        meta_path = tmp_path / "training_data.meta.json"
        meta_path.write_text('{"feature_pipeline": 2, "rows": 1}\n', encoding="utf-8")
        zip_path = tmp_path / "bundle.zip"

        count, size_mb = build_bundle_zip(str(zip_path), input_csv=str(csv_path))

        assert count > 2
        assert size_mb > 0.0
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
        assert "training_data.csv" in names
        assert "training_data.meta.json" in names
        assert not any(".env" in n or "key" in n.lower() for n in names)

    def test_remote_script_always_stamps_model_id(self) -> None:
        script = render_remote_script(
            tune_trials=10,
            lgb_tune_trials=5,
            holdout_frac=0.125,
            recency=True,
            device="auto",
            run_hybrid=False,
        )
        assert 'norm["model_id"]' in script
        assert "run_hyb = False" in script
        assert script.index('norm["model_id"]') < script.index("run_hyb = False")
