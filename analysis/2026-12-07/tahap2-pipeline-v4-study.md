# Tahap 2 — Pipeline v4 (Chainlink-Native + 1 Hz Market Tape) Study

**Dataset:** 89,993 snapshots across **7,050 resolved BTC 15m markets** (`2026-09-24 07:00Z` → `2026-12-07 01:45Z`).  
**Strict Temporal Split (16-market embargo):** Train `4230` · Val `1057` · Test OOS **`1731`** (`2026-11-19 01:15Z` → `2026-12-07 01:45Z`).

## 1. Normal Trading Window (12m → 2m left) vs Final Minute (15s–60s left)

| Model | Normal Acc | Normal AUC | Normal Brier | Normal Skill vs Mid | Final 15–45s Brier | Final 15–45s Skill vs Mid |
|---|---:|---:|---:|---:|---:|---:|
| CLOB L2 Mid (Fresh 1 Hz) | 74.83% | 0.8357 | 0.1653 | +0.00% [+0.00, +0.00] | 0.1059 | +0.00% |
| Stoikov L2 Microprice | 74.81% | 0.8357 | 0.1653 | +0.01% [-0.03, +0.04] | 0.1056 | +0.25% |
| Recalibrated Market | 74.74% | 0.8357 | 0.1654 | -0.06% [-0.25, +0.13] | 0.1059 | +0.04% |
| Baseline v2 395d (OOS) | 74.34% | 0.8312 | 0.172 | -4.08% [-5.58, -2.64] | 0.1344 | -26.88% |
| TWAP Physics Z | 74.95% | 0.8307 | 0.1724 | -4.28% [-5.45, -3.09] | 0.1174 | -10.87% |
| Pipeline v4 Standalone (88f) | 74.72% | 0.8353 | 0.1657 | -0.25% [-0.75, +0.22] | 0.105 | +0.85% |
| Pipeline v4 Hybrid Residual | 74.84% | 0.8349 | 0.1658 | -0.32% [-0.70, +0.01] | 0.1135 | -7.19% |
| Pipeline v4 Calibrated Stack | 74.68% | 0.8353 | 0.1656 | -0.19% [-0.44, +0.09] | 0.1062 | -0.27% |

## 2. Simulated Execution on Real CLOB Asks + CLOB V2 Taker Fee (Strict Test OOS)

| Preset | Model / Gate | Trades | Blocked (20f) | WR% | Breakeven% | Margin | PnL ($2/tr) | ROI% | PF | Max DD |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 65c Cap / Edge>=6% / Conf>=45% | v2 (no Gate 20f) | 474 | 138 | 63.71% | 62.05% | +1.66pp | $+28.92 | +3.05% | 1.08 | $29.08 |
| 65c Cap / Edge>=6% / Conf>=45% | v2 + Gate 20f | 395 | 138 | 65.32% | 63.51% | +1.81pp | $+26.25 | +3.32% | 1.09 | $19.85 |
| 65c Cap / Edge>=6% / Conf>=45% | v4 Standalone + 20f | 0 | 0 | —% | —% | — | $+0.00 | +0.00% | — | $0.00 |
| 65c Cap / Edge>=6% / Conf>=45% | v4 Hybrid + 20f | 18 | 13 | 66.67% | 63.37% | +3.30pp | $+2.68 | +7.44% | 1.22 | $5.20 |
| 72c Cap / Edge>=4% / Conf>=45% | v2 (no Gate 20f) | 870 | 148 | 67.13% | 67.03% | +0.09pp | $+10.27 | +0.59% | 1.02 | $41.41 |
| 72c Cap / Edge>=4% / Conf>=45% | v2 + Gate 20f | 817 | 148 | 68.18% | 67.99% | +0.19pp | $+11.71 | +0.72% | 1.02 | $37.09 |
| 72c Cap / Edge>=4% / Conf>=45% | v4 Standalone + 20f | 5 | 0 | 80.0% | 67.96% | +12.04pp | $+1.80 | +17.96% | 1.88 | $2.05 |
| 72c Cap / Edge>=4% / Conf>=45% | v4 Hybrid + 20f | 50 | 15 | 68.0% | 68.03% | -0.03pp | $+1.16 | +1.16% | 1.04 | $10.65 |
| 58c Cap / Edge>=6% / Conf>=45% | v2 (no Gate 20f) | 164 | 103 | 58.54% | 55.41% | +3.13pp | $+17.56 | +5.35% | 1.12 | $23.70 |
| 58c Cap / Edge>=6% / Conf>=45% | v2 + Gate 20f | 75 | 103 | 60.0% | 57.06% | +2.94pp | $+6.95 | +4.63% | 1.11 | $15.11 |
| 58c Cap / Edge>=6% / Conf>=45% | v4 Standalone + 20f | 0 | 0 | —% | —% | — | $+0.00 | +0.00% | — | $0.00 |
| 58c Cap / Edge>=6% / Conf>=45% | v4 Hybrid + 20f | 2 | 8 | 100.0% | 53.25% | +46.75pp | $+3.64 | +90.94% | 99.9 | $0.00 |

## 3. Chainlink-Native Feature Ranks (Pipeline v4 Standalone Gain)

| Rank / 88 | Feature | Gain | Share % | Splits |
|---:|---|---:|---:|---:|
| #1 | `oracle_ptb_dist_pct` | 490.28 | 17.06% | 48 |
| #2 | `twap_physics_z` | 400.4 | 13.94% | 169 |
| #11 | `basis_drift_pct` | 28.09 | 0.98% | 48 |
| #31 | `basis_pct` | 19.52 | 0.68% | 39 |
| #56 | `orderbook_imbalance` | 13.49 | 0.47% | 12 |
| #63 | `cross_feed_lead` | 11.13 | 0.39% | 9 |
| #77 | `spread_pct` | 0.0 | 0.0% | 0 |
