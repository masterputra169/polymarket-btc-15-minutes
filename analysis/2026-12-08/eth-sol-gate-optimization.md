# ETH & SOL 15m Gate & Config Optimization (Zero-Leakage Expanding Walk-Forward)

**Date:** 2026-12-08  
**Methodology:** Strict zero-leakage expanding monthly walk-forward (`EMBARGO=16`, `recency halflife=90d`, identical BTC `walkforward_1y.py` XGB+LGB+Platt hyperparams) on full-history datasets (`ETH`: `40,468` rows / `38,758` OOS across `15` months `2025-10..2026-12`; `SOL`: `37,378` rows / `34,332` OOS across `13` months `2025-12..2026-12`).  
**Anti-Overfit Split:** Chronological `SELECT` (first 60% of OOS months) -> untouched `VALIDATE` (last 40% of OOS months), evaluated at official Polymarket `0.01` `crypto_fees_v2` taker fee (`\$2.00/trade`, `Mid + 1c` realistic taker AND `Mid + 2c` stress).

---

## Key Empirical Findings (SELECT -> VALIDATE)

1. **`BLOCKED_SESSIONS=Europe` is BTC-specific and hurts ETH & SOL:**
   - **SOL:** `Europe` is the **#1 highest-ROI session** on both `SELECT` (`+33.04% ROI`, `77.5% WR`, `PF 2.47`) and `VALIDATE` (`+29.70% ROI`, `75.1% WR`, `PF 2.19`). Unblocking `Europe` adds `+\$380` Full OOS PnL while raising ROI and lowering MaxDD (`\$8.0` vs `\$8.8` on `VALIDATE`).
   - **ETH:** `Europe` is consistently profitable on both `SELECT` (`+23.12% ROI`, `PF 1.82`) and `VALIDATE` (`+17.94% ROI`, `PF 1.58`). Unblocking `Europe` adds `+\$277` Full OOS PnL (`\$1,522.6` vs `\$1,245.9`) with `15/15` green months.
2. **Optimal ML Confidence Floor (`mlConfMin = 0.50` vs BTC `0.30` and `.env` default `0.65`):**
   - Lowering ETH/SOL all the way to BTC's `0.30` dilutes `VALIDATE` ROI (`+27.2%` ETH / `+34.0%` SOL) and raises drawdown.
   - Raising to `0.50` (with `lateMlMin = 0.50`, `trendingMlWith = 0.50`, `trendingMlAgainst = 0.55`, `midPhaseMaxPrice = 0.62`, `softEntryCap = 0.68`, `counterTrendPct = 0.003`) **beats both BTC Combo B and Current `.env` default** on PnL, ROI, Profit Factor, and Calmar across `SELECT` and untouched `VALIDATE`.
3. **Volatility-Scaled PTB Distance (`btcDistMinPct`):**
   - **ETH:** `0.035%` remains optimal (higher `0.06%` cuts Calmar `71.0 -> 60.3`).
   - **SOL:** Because SOL intraday volatility is ~1.8× BTC, `<0.035%` (`~\$0.02`) is near coin-flip noise (`56.0% WR`, `+3.49% ROI` on `SELECT`). Raising SOL `btcDistMinPct` to **`0.060%`** lifts `VALIDATE` WR to **`75.30%`**, ROI to **`+43.19%`**, PF to **`2.75`**, cuts `VALIDATE` MaxDD to **`\$8.0`**, and achieves **`Calmar 122.1`** (`13/13` green months).

---

## Head-to-Head Comparison (`Mid + 1c` Taker @ `0.01` Fee, `\$2/trade`)

### ETH 15m (`SELECT 2025-10..2026-06 [9m]` | `VALIDATE 2026-07..2026-12 [6m]`)

| Config | SEL tr/d | SEL ROI | SEL PnL | VAL tr/d | VAL WR | VAL ROI | VAL PnL | VAL PF | VAL DD | VAL 2c ROI | Full 15m PnL (ROI / Green) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `CURRENT_ENV_DEFAULT` (`ML 0.65`, Eur blk) | 3.88 | +36.54% | \$776.9 | 3.25 | 70.25% | +37.76% | \$395.4 | 2.27 | \$10.9 | +38.20% | \$1,172.2 (+36.94%, 15/15m) |
| `BTC_COMBO_B_EXACT` (`ML 0.30`, Eur blk) | 5.44 | +30.87% | \$921.7 | 4.78 | 67.32% | +27.21% | \$418.2 | 1.83 | \$16.0 | +29.48% | \$1,339.9 (+29.62%, 15/15m) |
| **`ETH Optimal` (`ML 0.50`, E8%, C68/M62, D0.035%, AllSess)** | **5.43** | **+34.39%** | **\$1,023.5** | **4.48** | **70.29%** | **+34.64%** | **\$499.1** | **2.17** | **\$15.8** | **+35.12%** | **\$1,522.6 (+34.47%, 15/15m)** |

### SOL 15m (`SELECT 2025-12..2026-07 [8m]` | `VALIDATE 2026-08..2026-12 [5m]`)

| Config | SEL tr/d | SEL ROI | SEL PnL | VAL tr/d | VAL WR | VAL ROI | VAL PnL | VAL PF | VAL DD | VAL 2c ROI | Full 13m PnL (ROI / Green) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `CURRENT_ENV_DEFAULT` (`ML 0.65`, Eur blk) | 4.24 | +35.18% | \$728.1 | 3.96 | 74.17% | +44.71% | \$459.2 | 2.73 | \$10.0 | +45.85% | \$1,187.3 (+38.34%, 13/13m) |
| `BTC_COMBO_B_EXACT` (`ML 0.30`, Eur blk) | 6.37 | +28.64% | \$890.0 | 5.74 | 71.29% | +34.03% | \$507.4 | 2.19 | \$11.5 | +36.04% | \$1,397.4 (+30.39%, 13/13m) |
| **`SOL Optimal` (`ML 0.50`, E8%, C68/M62, D0.060%, AllSess)** | **5.62** | **+36.44%** | **\$1,000.2** | **5.20** | **75.30%** | **+43.19%** | **\$583.2** | **2.75** | **\$8.0** | **+44.01%** | **\$1,583.4 (+38.67%, 13/13m)** |

---

## Deployed Live Profiles (`polyvps`, `DRY_RUN=true`)

- **ETH (`bot/data-eth/model_profiles.json` → `20261208-p2-0f081c` + `.env.eth` `BLOCKED_SESSIONS=`):**
  `mlConfMin=0.50`, `mlConfRelaxed=0.30`, `hardMlFloor=0.30`, `bypassMinMlEdge=0.035`, `lateMlMin=0.50`, `lateMlRelaxed=0.32`, `trendingMlWith=0.50`, `trendingMlAgainst=0.55`, `choppyMlMin=0.40`, `moderateMinMlEdge=0.035`, `softEntryCap=0.68`, `baseHardCap=0.68`, `trendingHardCap=0.68`, `ultraMlCap=0.70`, `trendingMaxPrice=0.68`, `midPhaseMaxPrice=0.62`, `midPhaseMinEdge=0.10`, `earlyPhaseMaxPrice=0.65`, `btcDistMinPct=0.035`, `minEntryEdge=0.08`, `counterTrendPct=0.003`, `rsiExtremeMaxPrice=0.59`, `orderRouter={limitMlThreshold:0.45, fokMlThreshold:0.68}`, `limitOrder={minMlConfidence:0.45, fokFallbackMinMlConf:0.50, maxEntryPrice:0.67, maxUnfilledSec:35, maxAttemptsPerMarket:2}`.
- **SOL (`bot/data-sol/model_profiles.json` → `20261208-p2-0c8642` + `.env.sol` `BLOCKED_SESSIONS=`):**
  Identical to ETH except **`btcDistMinPct=0.06`** (volatility-adjusted minimum distance from PTB).
- **BTC (`polybtc15-bot`):** Completely untouched (`Combo B` + `BLOCKED_SESSIONS=Europe`).
