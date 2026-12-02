# Polymarket BTC 15-Minute Trading Bot (`POLY//15`)

<p align="center"><img src="analysis/2026-10-21/brand/poly15-logo.png" width="128" alt="POLY//15 mark"></p>

[![CI](https://github.com/masterputra169/polymarket-btc-15-minutes/actions/workflows/ci.yml/badge.svg)](https://github.com/masterputra169/polymarket-btc-15-minutes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 25](https://img.shields.io/badge/Node.js-%3E%3D25-339933.svg)](https://nodejs.org/)
[![Study Portal](https://img.shields.io/badge/Study%20Portal-poly15--study-0ea5e9.svg)](https://poly15-study.dollarkilat.xyz)

> An automated quantitative trading system for Polymarket's **"Bitcoin Up or Down — 15 minute"** binary markets, paired with a **5-desk institutional React 19 terminal** (`poly15.dollarkilat.xyz`) and a **live research & Monte Carlo portal** (`poly15-study.dollarkilat.xyz`).
>
> Runs a zero-await **`3–4 ms` TypeScript loop at 20 Hz** (`50 ms` poll), combining a **67-feature XGBoost + LightGBM ensemble (`20261116-p2-ef8dfd`)**, Chainlink-native **v4 Hybrid residual overlay (`v4-hybrid-20261116`)**, **Online Recency Platt Calibration** (`ACTIVE`), **Stage-2 Meta-Labeler** (`auto`-promoted with hysteresis self-guard), **JEV v5 LLM Risk Desk** (`veto` under rolling Brier self-guard), **causal 3-state HMM + Kinematic Kalman + Kyle's λ + GARCH(1,1)** quant telemetry, **Gates `0–21`** (microstructure, base-ML consensus, anti-pucuk, compound anomaly, macro), **maker-first `postOnly` routing with Cancel-on-Toxicity & CLOB-Down pull guards**, and **1,000,000-trial SIMD C11 Monte Carlo (`CVaR 95%`) + 6-Check Statistical Edge Proof**.

**Stack:** TypeScript end to end · React 19 + Vite 7 (5-desk terminal + static Study Portal) · Node.js 25 bot (`3–4 ms/poll` @ 20 Hz, systemd/PM2/Docker) · 6 WebSocket feeds (Binance `bookTicker`+`kline_1m`, Coinbase `BTC-USD`, CLOB market & `ws/user`, PolyBolt 60s TWAP & spot, Chainlink WSS) · XGBoost + LightGBM (Python training, in-process TypeScript inference) · OpenRouter JEV v5 · C11 16-lane AVX-512/AVX2 SIMD Monte Carlo accelerator · PostgreSQL 18 + Redis (optional mirror/cache) · Polymarket CLOB V2 (`postOnly`)

> [!WARNING]
> This bot places real orders with real money once `DRY_RUN=false`. **Always start in dry run**, and verify positive margin over solved CLOB V2 breakeven before enabling live execution. A win rate on its own does not tell you whether the bot makes money — see [Win rate vs breakeven](#win-rate-vs-breakeven).

---

## Table of Contents

- [Latest update (2026-12-02)](#latest-update-2026-12-02)
- [What is this?](#what-is-this)
- [Project status](#project-status)
- [Key features](#key-features)
- [Architecture](#architecture)
- [Quant & ML stack](#quant--ml-stack)
- [Dashboard v4 (Institutional Terminal)](#dashboard-v4-institutional-terminal)
- [Study Portal & 1M Monte Carlo (`poly15-study`)](#study-portal--1m-monte-carlo-poly15-study)
- [JEV v5 decision layer (TypeSafe System One)](#jev-v5-decision-layer-typesafe-system-one)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Wallet setup](#wallet-setup)
- [Configuration](#configuration)
- [Running](#running)
- [Dry run and evaluation](#dry-run-and-evaluation)
- [Trading strategies](#trading-strategies)
- [Risk management](#risk-management)
- [Settlement and verification](#settlement-and-verification)
- [Market data feeds](#market-data-feeds)
- [ML model & training pipeline](#ml-model--training-pipeline)
- [Monitoring, alerts and APIs](#monitoring-alerts-and-apis)
- [Testing and CI](#testing-and-ci)
- [Project structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Changelog](#changelog)
- [Contributing](#contributing)
- [Disclaimer](#disclaimer)
- [License](#license)

---

## Latest update (2026-12-02)

> Current operational state on `main` (`2026-12-02`). This section supersedes earlier baselines.
>
> **Living update log:** [UPDATES.md](UPDATES.md) — date-stamped changes, audits, deployments and verification.  
> **Live public research portal:** [https://poly15-study.dollarkilat.xyz](https://poly15-study.dollarkilat.xyz)  
> **Archived baseline:** [docs/updates/2026-10-21.md](docs/updates/2026-10-21.md)

### Where it runs now

- **VPS:** Tencent Cloud CVM (`ap-jakarta-1`, AMD EPYC 9754 AVX-512/AVX2), Ubuntu 26.04, Node 25.9, systemd `polybtc15-bot.service` (`DRY_RUN=true`, `DRY_RUN_QUEUE_SIM=true`, `CUT_LOSS_ENABLED=false`, `MemoryMax=1200M`, `ProtectSystem=strict` sandboxing, UFW firewall, SSH key-only).
- **Auto-deploy:** `poly15-auto-deploy.service` polls GitHub `main`, waits for green CI (including SCA audit), builds `dist/` & `study-dist/`, blocks deployment if a position is open, and restarts safely with rollback support ([docs/AUTO_DEPLOY.md](docs/AUTO_DEPLOY.md)).
- **Dashboard & Study Portal:** nginx on `127.0.0.1:8080`, exposed through a **named Cloudflare Tunnel**:
  - **Live Dashboard:** `https://poly15.dollarkilat.xyz/` (protected by hardened `dashboard-auth-server.mjs` with Motion login UI, `SameSite=Strict` HttpOnly/Secure cookie + random `jti` nonce, and nginx `auth_request` on `/ws` and `/api/reports` — [docs/DOMAIN.md](docs/DOMAIN.md)).
  - **Public Study Portal:** `https://poly15-study.dollarkilat.xyz/` (refreshed every 2 min by `poly15-study-refresh.timer`; SHA-256 trade-pool cache rebuilds in `~1–2 s` when no new trade settled).
- **Live paper telemetry (`2026-12-02`):** `98` settled queue-sim trades (`66W–32L`, `67.3% WR`, bankroll `$119.11` from `$100.00`), `Online Recency Platt Calibration = ACTIVE`, `JEV v5 = VETO` (rolling Brier self-guard), `Stage-2 Meta-Labeler = AUTO→SHADOW` (awaits `n >= 100` & `holdoutAUC >= 0.58`), `PtbVerify > 99%` exact `chainlink_twap`.

### Highlights (`2026-11-19 → 2026-12-02`)

| Area | What Changed |
|------|--------------|
| Quant & ML Stack | Added **Online Recency Platt Calibration** (`onlineCalibration.ts`, `ACTIVE` w/ Brier self-guard + split-conformal uncertainty `conformalQHat`), **Stage-2 Meta-Labeler** (`metaLabeler.ts`, `ML_META_LABELER_MODE=auto`, wired JEV alignment signal + HMM regime, hysteresis self-guard `AUC >= 0.58 / < 0.56`), causal **3-state Gaussian HMM** regime posterior, shadow **2-state Kinematic Kalman Filter** + adaptive `Binance − Chainlink` basis, **Kyle's λ** OLS price-impact slope, shadow **GARCH(1,1)** volatility clustering, streaming **ADWIN** drift detector (`driftDetector.ts`), plus offline `DSR`, `BH-FDR`, `conformal_risk_control()` and `fit_garch11_mle()` in `mltrain/metrics.py`. |
| JEV v5 Risk Desk (`veto`) | Upgraded JEV v3 → v4 → **v5** (recency-weighted variant Platt, episodic memory, bull/bear debate, fresh entry-time refresh awaited non-blockingly before Telegram entry alerts). Promoted to `JEV_MODE=veto` on `polyvps` under automatic rolling 100-window Brier self-guard (`JEV_BRIER_GATE=true`). |
| Maker Toxicity & Wire Latency | Added **Cancel-on-Toxicity** (`shouldCancelToxicFlow` in `makerFillGate.ts`): immediately pulls resting bids (no FOK chase) on opposing 3s Binance lead-lag, sharp Kalman velocity (`\|v\| >= $5.0/s`), or opposing CLOB `tradeImbalance >= 0.35` + `VPIN >= 0.78` / `Kyle's λ >= 1.5c/1k`. Added **CLOB-Down pull guard** (`CANCEL_CLOB_DOWN`), **`120 ms` order-entry wire latency** (`DRY_RUN_QUEUE_LATENCY_MS`) in FIFO `queueSim.ts`, and **Step-Compounding** sizing tiers with peak-drawdown step-down (`FIXED_SHARE_SIZE` also supported for eval parity). |
| Entry Filter Hardening (`0–21`) | Added **Gate `1e`** (Base-ML direction consensus + `FILTER_BASE_ML_CONF_MIN=0.16` blocking hybrid-carried 42%–58% coin-flips), **Gate `4d`** (`MID` phase `<= 65c` allowed, `>= 66c` hard-blocked via `midHardCeil=65c`), **Gate `4e`** (`EARLY` anti-pucuk), **Gate `11c`** (`moderateMinMlEdge=0.035`), **Gate `20g`** (RSI/StochRSI anti-chase), and compound anomaly **Gates `20h–20j`** (phantom cross-feed skew + BB squeeze/whipsaw). |
| 1M SIMD Monte Carlo & Edge Proof | Built native C11 multi-threaded **16-lane branchless `xoshiro128++` SIMD accelerator** (`scripts/study/mc_accel.c`, `-O3 -march=native`) computing **1,000,000 Monte Carlo trials** with exact **`CVaR 95%`** in `~103 MB` RSS + SHA-256 trade-pool caching, alongside a **6-Check Statistical Edge Proof** panel (`scripts/study/edgeProof.mjs`: `t-stat`, `2,000×` fair-null shuffle `p-value`, `H1/H2` half-split, attribution, mechanism/kill-switch, Break-It top 3/5%/10% drop + rolling 30-trade `t-stat`). |
| Dashboard v4 Terminal Polish | Added **60fps Polymarket-style BTC 15m chart** (supersampled 2×–4× zoom-aware canvas + vector DOM hover), **5 role-based terminal desks** (`1` Terminal, `2` Execution, `3` Quant Lab, `4` Risk & Audit, `5` Clean), sharp institutional framing with `tabular-nums`, and **Quant Telemetry** block in `MlPanel`. |
| Milestones, Journal & Security | Added automated **Milestone Monitor** (`milestoneMonitor.ts`) with deduplicated Telegram transition alerts (`online_ml_calibration`, `jev_v5_veto`, `meta_labeler_veto`, `maker_markout_audit` MAE/MFE, `conformal_gate_audit`, `tape_v4_retrain`, `live_money_readiness`), **commit-stamped `trade_journal.jsonl`** (`entry.gitCommit`), hardened auth gateway (`jti`, `SameSite=Strict`, safe cookie parsing), Bearer-only Report API, UFW + SSH key-only + systemd sandboxing, and CI SCA `npm audit` gate. |

### Verification

- **GitHub Actions CI** ([run `46671311135`](https://github.com/masterputra169/polymarket-btc-15-minutes/actions/runs/46671311135), Node 25 Ubuntu):
  - `npm run typecheck` (frontend, bot, bot:core, scripts) **PASS**
  - `npm test` (**132 test files / 1,205 tests PASS**)
  - `npm run build` & `npm run study:build` **PASS**
  - Security SCA gate (`npm audit --omit=dev --audit-level=high` on root + `bot/`) **PASS**
  - ML pipeline (`ruff`, `black --check`, `pytest --cov-fail-under=90` at **98% coverage**) **PASS**
- **Live `polyvps`:** `5/5` services `active`, `0` failed units, `3–4 ms/poll` @ 20 Hz, `WS+WS+CL:PolyWS` connected, `poly15-study.dollarkilat.xyz` serving `1,000,000`-trial `native-c11` Monte Carlo & 6-Check Edge Proof (`200 OK`).

---

## What is this?

Every 15 minutes Polymarket opens a binary market: **"Will BTC be higher at the end of this 15-minute window than at the start?"** Settlement compares Chainlink's 60-second TWAP at window close against the window-start 60-second TWAP (*Price to Beat*, PTB). Winning UP or DOWN shares redeem for `$1.00`.

The bot automates the full research, prediction, execution, and audit lifecycle 24/7 at **20 Hz (`3–4 ms/poll`)**:

1. **Streams** real-time BTC quotes (`BinanceWS` combined `bookTicker`+`kline_1m`, `CoinbaseWS` `BTC-USD`), Polymarket CLOB L2 depth & trade prints (`ClobWS` + authenticated `ClobUserWS`), PolyBolt 60s TWAP & spot (`polyboltWs.ts`), and Polygon Chainlink WSS.
2. **Computes** 10 technical indicators, the 67-feature XGBoost + LightGBM ensemble, `v4-hybrid-20261116` Chainlink-native residual, Online Recency Platt Calibration, causal 3-state Gaussian HMM, Kinematic Kalman filter, Kyle's λ, GARCH(1,1) volatility, and TWAP physics in RAM with zero hot-loop REST blocking.
3. **Filters & validates** against live CLOB ask/bid quotes through **Gates `0–21`**, wall-clock `9.0 s` anti-whipsaw confirmation (`signalStability.ts`), **JEV v5 Risk Desk** (`veto` w/ Brier self-guard), and **Stage-2 Meta-Labeler** (`auto` w/ AUC self-guard).
4. **Executes** passive `postOnly` GTD limit bids first (`makerJoinPrice`) with real-time **Cancel-on-Toxicity** (lead-lag / Kalman velocity / VPIN-λ) and **CLOB-Down** pull guards, or selective FOK taker orders guarded by a `2¢` runaway check.
5. **Monitors & verifies** using Hold-to-Expiry (`CUT_LOSS_ENABLED=false`), logs `+5s/+15s/+30s/+60s` post-fill markout & MAE/MFE, auto-verifies provisional `twap_close` settlements via `fallbackVerifier.ts`, records 1 Hz market tape to Cloudflare R2, and publishes live telemetry to the Dashboard and Study Portal.

---

## Project status

| Area | State (`2026-12-02`) |
|------|----------------------|
| Deployment | **Tencent Cloud CVM (`ap-jakarta-1`)** via CI-gated `poly15-auto-deploy.service` + nginx + Cloudflare Named Tunnel (`poly15.dollarkilat.xyz` & `poly15-study.dollarkilat.xyz`). Local PM2 and Docker Compose remain supported. |
| Mode | **`DRY_RUN=true` + `DRY_RUN_QUEUE_SIM=true` + `DRY_RUN_QUEUE_LATENCY_MS=120`**. Resting maker bids consume real CLOB trade prints (`queueSim.ts`, `seq`-deduplicated) with wire flight latency; FOK orders price against live L2 depth (`fok_limit`). |
| Live paper eval | `98` settled trades (`66W–32L`, `67.3% WR`, `$119.11` bankroll from `$100.00`), tracked live with 6-Check Statistical Edge Proof & 1M Monte Carlo at [poly15-study.dollarkilat.xyz](https://poly15-study.dollarkilat.xyz). |
| Go-live gate | Statistically verified positive margin over CLOB V2 breakeven (`p + 0.07·p·(1−p)`) across `100–150+` clean queue-sim trades + `analysis.markout` & `live_money_readiness` audit, followed by micro-live sizing (`$1–$5/trade`). Never auto-enables `DRY_RUN=false`. |
| Exit policy | **`CUT_LOSS_ENABLED=false`** and **`TAKE_PROFIT_ENABLED=false`**: Hold-to-Expiry consistently outperforms early exits under spread + taker fees. Pre-market long & legacy RL bandit are disabled/removed. |
| Trading sessions | Controlled via `BLOCKED_SESSIONS` (e.g. `Europe` blocked on VPS) and optional `TIME_GATES_ENABLED`. |

---

## Key features

- **Zero-await 20 Hz hot loop (`3–4 ms/poll`)**: Combined Binance `bookTicker`+`kline_1m` WS updates a 240-bar RAM ring buffer and derives 5m bars in memory (`aggregate5m`); 30s Polymarket discovery (`polyRefreshGen`-guarded) and Chainlink RPC run asynchronously in single-flight background tasks.
- **Multi-stage ML & Calibration Stack**: 67-feature XGBoost + LightGBM (`20261116-p2-ef8dfd`, `+6.4%` Brier skill vs market) → Chainlink-native `v4-hybrid-20261116` residual → **Online Recency Platt Calibration** (`ACTIVE`, rolling Brier guard + split-conformal `conformalQHat`) → **Stage-2 Meta-Labeler** (`ML_META_LABELER_MODE=auto`, wired JEV alignment + HMM posterior, hysteresis self-guard).
- **Institutional Quant Telemetry**: Causal **3-state Gaussian HMM** (`trending / choppy / mean_reverting` + entropy), **2-state Kinematic Kalman Filter** (`price`, `velocity $/s`, adaptive `Binance − Chainlink` basis), **Kyle's λ** price impact, **GARCH(1,1)** volatility clustering, and streaming **ADWIN** Hoeffding drift detection.
- **Anti-Adverse-Selection Maker Engine**: `postOnly: true` GTD limit bids joining `bestBid` (`makerJoinPrice`), protected by **Cancel-on-Toxicity** (3s Binance lead-lag, Kalman `|v| >= $5/s`, CLOB imbalance + VPIN/Kyle's λ), **TWAP adverse pull**, **CLOB-Down pull guard** (`CANCEL_CLOB_DOWN`), authenticated `ws/user` fill push (`clobUserWs.ts`), `2¢` FOK runaway guard, `GhostGuard` tx verification, and post-fill `+5s/+15s/+30s/+60s` markout (`markoutTracker.ts`).
- **Comprehensive Entry Filter Stack (`Gates 0–21`)**: Session blocks, ML + pre-hybrid Base-ML consensus (`Gate 1e`), phase price caps (`EARLY` anti-pucuk `4e`, `MID` cap `4d` w/ hard ceiling `65c`), PTB distance, chop microstructure (`pathEfficiency`, `peakGapRatio`), L2 imbalance, 300s R4 taker flow, 3s lead-lag, compound anomaly guards (`20h–20j`), RSI/StochRSI anti-chase (`20g`), macro calendar, sentiment, and JEV v5 Risk Desk veto.
- **Honest FIFO Queue Simulation**: `DRY_RUN_QUEUE_SIM=true` + `DRY_RUN_QUEUE_LATENCY_MS=120` consumes real CLOB same-token sells and complementary opposite-token buys (`seq`-deduplicated) after in-flight wire latency.
- **5-Desk Institutional Dashboard v4**: 16 draggable/resizable `React.memo` panels, 60fps supersampled Polymarket-style BTC 15m chart, hotkeys `1–5` (`Terminal`, `Execution`, `Quant Lab`, `Risk & Audit`, `Clean`), `tabular-nums`, server-clock sync, and live Quant Telemetry.
- **Public Study Portal (`poly15-study.dollarkilat.xyz`)**: 1,000,000-trial 16-lane SIMD C11 Monte Carlo (`CVaR 95%`), 6-Check Statistical Edge Proof, Quant Stack promotion readiness, and commit-stamped performance attribution.
- **Ops, Milestones & DevSecOps**: Automated `milestoneMonitor.ts` Telegram alerts, IPv4-first retry notifier with fresh JEV refresh, 1 Hz gzip market tape + Cloudflare R2 upload, commit-stamped `trade_journal.jsonl`, Postgres mirror, hardened auth gateway (`jti` + `SameSite=Strict`), UFW + systemd sandboxing, and CI SCA audit.

---

## Architecture

Two systems connected by an authenticated WebSocket — a **Node.js 25 trading bot** (`bot/`) and a **React 19 dashboard** (`src/`) — plus an automated static **Study Portal** (`study-site/` + `scripts/study/`):

```
                 ┌───────────────────────── Bot (Node.js 25, 3-4ms @ 20Hz) ─────────────────────────┐
Binance Combined ┤ (bookTicker + kline_1m → 240×1m RAM ring → RAM aggregate5m)                      │
Coinbase BTC-USD ┤→ Multi-venue ChainlinkNowcast (50/50) · Kinematic Kalman · TWAP Physics (+t-CDF) │
PolyBolt TWAP/Spt┤→ signalComputation: 10 TA · ML (XGB+LGB+v4 Hybrid) · Online Platt · GARCH(1,1)   │
Polymarket CLOB  ┤→ clobFreshness (live/quiet/down) · clobUserWs (ws/user) · Kyle's λ · VPIN · HMM  │
Chainlink WSS ───┘                                                                                  │
                 │        ▼                                                                         │
                 │  signalStability (9.0s wall-clock) → tradeFilters (gates 0–21) → decide()        │
                 │        │                                                                         │
                 │        ├──► JEV v5 Risk Desk (veto w/ Brier self-guard)                          │
                 │        ├──► Stage-2 Meta-Labeler (auto w/ AUC hysteresis guard)                  │
                 │        ▼                                                                         │
                 │  orderRouter (LIMIT postOnly / FOK w/ 2c runaway guard / WAIT) → tradePipeline   │
                 │        │  └─ Cancel-on-Toxicity (lead-lag / Kalman / VPIN-λ) + CLOB-Down Pull    │
                 │        ▼                                       ▼                                 │
                 │  CLOB V2 API + GhostGuard (live)      queueSim (+120ms wire) / fok_limit (DRY)   │
                 │        └───────────────┬───────────────────────┘                                 │
                 │                        ▼                                                         │
                 │  positionTracker → markoutTracker (+5..60s/MAE/MFE) → settlement → fallbackVerif │
                 │        │                                                                         │
                 │        ├─→ trade_journal.jsonl (commit-stamped) ─→ Postgres mirror (live rows)   │
                 │        ├─→ bot/data/tape/      ─→ 1Hz book/trades/decisions + R2 upload          │
                 │        ├─→ milestoneMonitor + driftDetector (ADWIN) ─→ Telegram / Discord        │
                 │        ├─→ statusServer  WS :3099 (state + Quant Telemetry + operator RPC)       │
                 │        └─→ reportServer HTTP :3101 (/health, Bearer-only /reports)               │
                 └────────────────────────┬──────────────────────────────┬──────────────────────────┘
                                          │ WebSocket                    │ build-study-site.mjs (2m)
                                          ▼                              ▼
                 ┌────── Dashboard v4 (React 19 + Vite 7) ─────┐  ┌── Study Portal (study-dist/) ───┐
                 │ 5 Terminal Desks (1–5) · 16 widget panels   │  │ 1M-trial SIMD C11 Monte Carlo   │
                 │ 60fps BTC 15m chart · Quant Telemetry       │  │ CVaR95 · 6-Check Edge Proof     │
                 └─────────────────────────────────────────────┘  └─────────────────────────────────┘
```

---

## Quant & ML stack

Every adaptive quant component runs behind a **fail-safe self-guard** (automatic promotion/demotion without human intervention or unvalidated live risk):

| Module | File | Mode (`polyvps`) | Self-Guard / Role |
|--------|------|------------------|-------------------|
| Base Ensemble (`20261116-p2-ef8dfd`) | `src/engines/Mlpredictor.ts` | `ACTIVE` | 67 TreeSHAP features, XGB + LGB, `+6.4%` Brier skill vs market |
| Chainlink v4 Hybrid Overlay | `bot/src/ml/hybridResidual.ts` | `ACTIVE` | Cross-feed/L2 residual (`Gate 1e` blocks base-ML direction flips & unsure `<16%`) |
| Online Recency Platt Calibration | `bot/src/ml/onlineCalibration.ts` | `ACTIVE` | Exponentially weighted recency Platt + rolling Brier guard + split-conformal `conformalQHat` |
| JEV v5 Risk Desk | `bot/src/ai/jevAdvisor.ts` | `VETO` | Recency variant Platt + episodic memory + bull/bear debate; auto-demotes if rolling 100w Brier trails market |
| Stage-2 Meta-Labeler | `bot/src/ml/metaLabeler.ts` | `AUTO → SHADOW` | Predicts `P(WIN)` using ML, edge, spread, HMM & wired JEV alignment; auto-promotes at `n >= 100` & `AUC >= 0.58`, auto-demotes `< 0.56` |
| 3-State Gaussian HMM | `src/engines/regime.ts` | `ACTIVE` (telemetry) | Causal posterior over `trending / choppy / mean_reverting` + regime entropy |
| 2-State Kinematic Kalman + Basis | `bot/src/engines/settlePrice.ts` | `ACTIVE` (guard + telemetry) | Tracks `[price, velocity $/s]` & adaptive `Binance − Chainlink` basis; feeds Cancel-on-Toxicity (`|v| >= $5/s`) |
| Kyle's λ + VPIN + L2 Flow | `bot/src/engines/orderFlowFeatures.ts` | `ACTIVE` (guard + telemetry) | Rolling OLS price impact (`¢/1k sh`), VPIN toxicity, opposing 300s R4 taker & 3s lead-lag |
| Shadow GARCH(1,1) | `src/engines/volatility.ts` | `SHADOW` | Causal volatility clustering (`σ1m`, `σ15m`, `volRatio`); offline `fit_garch11_mle()` ready for v4 retrain |
| Streaming ADWIN Drift | `bot/src/monitoring/driftDetector.ts` | `ADVISORY` | Hoeffding-bound chronological split detector for rapid regime-drop alerts |

---

## Dashboard v4 (Institutional Terminal)

> **5-Desk Institutional Workspace:** Role-based terminal presets switched via header tabs or keyboard hotkeys (`1` **Terminal**, `2` **Execution**, `3` **Quant Lab**, `4` **Risk & Audit**, `5` **Clean**). Every widget can be dragged, resized, hidden, or exported/imported as JSON (`localStorage` key `btc15.dashboard.layout.v5`), with `tabular-nums` alignment preventing horizontal jitter at 50 ms updates.

- **60fps BTC 15m Chart (`CurrentPriceCard`):** Real-time Polymarket-style supersampled 2×–4× zoom-aware canvas plotting live BTC vs exact Chainlink 60s TWAP PTB with crisp vector DOM hover tooltips.
- **Quant Telemetry (`MlPanel`):** Live readout of `HMM Regime (T/C/MR + Entropy)`, `Online Platt (ACTIVE/SHADOW + Brier)`, `Meta-Labeler (AUC + P(WIN))`, `Kalman v/Basis`, `Kyle λ / VPIN`, and `GARCH(1,1)` state (`expanding / normal / cooling`).
- **16 `React.memo` Panels:** `BotPanel`, `PositionPanel`, `LimitOrderPanel`, `CurrentPriceCard`, `PolymarketPanel`, `EdgePanel`, `MlPanel`, `PredictPanel`, `TAIndicators`, `BetSizingPanel`, `AccuracyPanel`, `JevPanel`, `TapePanel`, `JournalTimeSeriesPanel` (incl. margin vs solved CLOB V2 breakeven), `TraderDiscoveryPanel`, `SessionInfo`.
- **Server clock & Auth:** All elapsed/remaining durations use bot server time (`src/hooks/serverClock.ts`). Production nginx (`127.0.0.1:8080`) sits behind `scripts/dashboard-auth-server.mjs` (Motion login UI, `SameSite=Strict` HttpOnly/Secure 12 h cookie with random 16-byte `jti` nonce, `nginx auth_request` on `/ws` and `/api/reports`).

---

## Study Portal & 1M Monte Carlo (`poly15-study`)

Publicly served at **[https://poly15-study.dollarkilat.xyz](https://poly15-study.dollarkilat.xyz)** (rebuilt every 2 min by `poly15-study-refresh.timer` from live journals, ML registry, and `scripts/build-study-site.mjs`):

- **1,000,000-Trial SIMD C11 Monte Carlo (`scripts/study/mc_accel.c` + `mc-native.mjs`):**
  - Compiled on VPS with `gcc -O3 -march=native -fno-math-errno -fno-trapping-math -pthread -lm` (16-lane branchless Struct-of-Arrays `xoshiro128++`, Float32 16-bit radix sort, uint16 drawdown counting sort, `~103 MB` RSS).
  - Evaluates 5 scenarios across 7 horizons with **Expected Shortfall (`CVaR 95%`)** for both final bankroll and max drawdown.
  - SHA-256 `cacheKey` over `(nPaths, startBankroll, settledTrades)` skips recomputation in `< 5 ms` (`~1–2 s` full site rebuild) whenever no new trade has settled. Interactive browser What-If runner stays fast at `10,000` trials (`study-site/mc-engine.js`).
- **6-Check Statistical Edge Proof (`scripts/study/edgeProof.mjs`):**
  1. **Sample-size & `t-stat`** (plus required `n` for `t >= 2` and `t >= 3`)
  2. **`2,000×` Fair-Null Shuffle `p-value`** (null `P(WIN_i) = entryPrice_i` with exact CLOB V2 fees)
  3. **Chronological Half-Split (`H1` vs `H2`)** stability test
  4. **Side / Phase / Session Profit Attribution**
  5. **Structural Mechanism & Kill-Switch** failure-mode disclosure
  6. **Break-It Outlier Stress Test** (drop top 3 / 5% / 10% winners + rolling 30-trade `t-stat`)
- **Quant Stack Readiness & Commit-Stamped Breakdown:** Live status of `Online Platt`, `JEV v5` (accurately showing `DEMOTED (BRIER GUARD)` when demoted), `Meta-Labeler` progress, and per-commit PnL/WR attribution.

---

## JEV v5 decision layer (TypeSafe System One)

JEV is an LLM **judgment & risk-desk layer** (`bot/src/ai/jevAdvisor.ts`) running alongside the deterministic ML + microstructure engine:

- **Provider:** OpenRouter (`typesafe/jev-1.14`, `~$0.00009/call`).
- **JEV v5 Architecture:** Recency-weighted variant Platt calibration, episodic trade memory, structured bull/bear debate, Bayesian log-odds prior anchoring onto live market odds (`JEV_BAYESIAN_MAX_WEIGHT=0.20`), Composite Risk Desk (chop/flow/risk scores), and automatic rolling 100-window **Brier skill self-guard** (`JEV_BRIER_GATE=true`).
- **Current Mode (`polyvps`):** Promoted to **`JEV_MODE=veto`** after clearing the 150-window OOS Brier gate (`153` resolved windows, positive Brier skill, `67.1%` directional accuracy). Whenever rolling 100-window Brier trails market odds, the self-guard automatically demotes veto to pass-through (`DEMOTED (BRIER GUARD)`), reflected live across Telegram alerts, `milestoneMonitor`, and the Study Portal.
- **Fresh Entry Refresh:** When an entry fills while the cached JEV snapshot is `>= 15 s` old, `dispatchEntryTradeAlert()` awaits `entryRefresh` non-blockingly (capped `2.5 s`, zero impact on execution or poll loop) so Telegram entry alerts display the live entry-time JEV call instead of a stale open-window opinion.

### Audit & Evaluation CLI

```bash
node bot/scripts/shadowAudit.mts           # full promotion audit: Online Platt, JEV v5, Meta-Labeler, Git-commit PnL, MAE/MFE
node bot/scripts/jevSmokeTest.mts          # single test call
node bot/scripts/jevEvaluate.mts           # direction, Brier, calibration buckets, policy sim
node bot/scripts/jevPolicyReport.mts       # fixed-policy candidates + PnL
node bot/scripts/jevDecisionReport.mts     # entry-time direction/Brier, overlap analysis
```

---

## Prerequisites

| Requirement | Version | Notes |
|-------------|---------|-------|
| Node.js | **>= 25** | Executes `.ts` / `.mts` / `.cts` natively |
| npm | bundled | Install both root and `bot/` packages |
| Python | >= 3.10 | ML training & pytest (`backtest/ml_training/requirements-dev.txt`) |
| gcc | optional | Compiles native 1M-trial C11 SIMD Monte Carlo accelerator (falls back to pure JS cleanly) |
| PM2 / Docker | optional | Local process management or 4-service Compose stack |

**Polymarket requirements (live mode only):**
- Polygon wallet (EOA or Gnosis Safe proxy) funded with **pUSD / USDC.e** (`$50+` recommended).
- L2 CLOB credentials derived via `bot/derive-credentials.ts` or on first live startup.

---

## Installation

```bash
# 1. Clone
git clone https://github.com/masterputra169/polymarket-btc-15-minutes.git
cd polymarket-btc-15-minutes

# 2. Dashboard + shared tooling (repo root)
npm install

# 3. Bot dependencies
cd bot && npm install && cd ..

# 4. Bot config
cp bot/.env.example bot/.env      # then edit (see Configuration)

# 5. Verify build & tests
npm run typecheck && npm test

# 6. (optional) ML training & pytest dependencies
pip install -r backtest/ml_training/requirements-dev.txt
```

---

## Wallet setup

### Option A: new wallet (recommended)

```bash
node -e "
const { ethers } = require('ethers');
const w = ethers.Wallet.createRandom();
console.log('Address:    ', w.address);
console.log('Private Key:', w.privateKey);
"
```

1. Save the key in `bot/.env` as `POLYMARKET_PRIVATE_KEY=0x...`
2. Fund the address on **Polygon** with USDC.e / pUSD.
3. API credentials derive automatically on first live start (or manually with `bot/derive-credentials.ts`).

### Option B: existing Polymarket web wallet

1. Copy your proxy wallet address from Polymarket → Settings → Wallet.
2. Set `POLYMARKET_PROXY_ADDRESS=0x...` and `POLYMARKET_PRIVATE_KEY=0x...` (controlling EOA) in `bot/.env`.

> Never commit `bot/.env`. It is gitignored.

---

## Configuration

All bot settings live in `bot/.env` and are parsed via bounded helpers (`envNum()` / `envInt()`). Per-model filter/router overrides live in `bot/data/model_profiles.json` (`bot/src/ml/modelProfiles.ts`). See `bot/.env.example` for full inline docs.

### Core & Paper Queue Simulation

```env
POLYMARKET_PRIVATE_KEY=0x...          # Polygon EOA private key
POLYMARKET_PROXY_ADDRESS=             # Gnosis Safe (web-UI wallets only)

BANKROLL=100                          # Starting capital (USD)
DRY_RUN=true                          # ALWAYS start with true
DRY_RUN_QUEUE_SIM=true                # FIFO resting maker queue sim against live CLOB trade prints
DRY_RUN_QUEUE_LATENCY_MS=120          # Order-entry wire flight latency before FIFO consumption starts
POLL_INTERVAL_MS=50                   # Production 50 ms (3–4 ms hot loop @ 20 Hz)
LOG_LEVEL=info

# Status WebSocket (dashboard) & Bearer-only Report API
STATUS_BIND_HOST=127.0.0.1
STATUS_PORT=3099
# STATUS_AUTH_TOKEN=<openssl rand -hex 32>
# REPORT_PORT=3101
# REPORT_AUTH_TOKEN=<openssl rand -hex 32>
```

### Feeds, Limit Orders & Execution Safety

```env
LIMIT_ORDER_ENABLED=true              # Passive maker-first GTD entries
LIMIT_POST_ONLY=true                  # Enforce postOnly=true (reject book-cross instead of paying taker fee)
LIMIT_MAX_ATTEMPTS_PER_MARKET=2       # Resting maker attempt cap per 15m window
EXECUTION_MAX_RUNAWAY=0.02            # Abort FOK if ask jumped >2c above decision quote
CLOB_USER_WS_ENABLED=true             # Authenticated ws/user push fill/cancel stream (dormant in DRY_RUN)
COINBASE_WS_ENABLED=true              # Public Coinbase BTC-USD WS for 50/50 Chainlink nowcast
TWAP_FEED=polybolt                    # polybolt (primary) | rtds (fallback)
```

### Adaptive ML, Meta-Labeler & JEV v5

```env
ML_ONLINE_CALIBRATION_MODE=active     # off | shadow | active | auto (Brier self-guard)
ML_META_LABELER_MODE=auto             # off | shadow | veto | auto (promotes at n>=100 & AUC>=0.58)

JEV_ENABLED=true
JEV_MODE=veto                         # shadow | veto | gate | primary
JEV_PROVIDER=openrouter
JEV_MODEL=typesafe/jev-1.14
OPENROUTER_API_KEY=
JEV_CALL_ON=policy                    # entry | market | policy
JEV_BRIER_GATE=true                   # Auto-demote veto to pass-through if rolling Brier trails market
```

### Sizing, Risk Management & Filter Overrides

```env
FIXED_SHARE_SIZE=5                    # Fixed share count for clean eval parity (0 uses Kelly / Step-Compounding)
MAX_BET_AMOUNT_USD=2.50               # Hard cap per trade when Kelly sizing is active
KELLY_PROB_SHRINK=0.6                 # Shrink model prob toward market price for Kelly
MAX_DAILY_LOSS_PCT=15                 # Halt when today's loss >= 15% of baseline
MAX_CONSECUTIVE_LOSSES=7              # Halt after 7 straight losses
MAX_DRAWDOWN_PCT=25                   # Halt at 25% drawdown from peak
CB_COOLDOWN_MS=14400000               # 4h cooldown after circuit-breaker halt

BLOCKED_SESSIONS=Europe               # Hard session block (comma-separated)
TIME_GATES_ENABLED=false              # Weekend / ET blackout / Asia time gates
CUT_LOSS_ENABLED=false                # Production Hold-to-Expiry (13-gate cut-loss kept for extremis only)
TAKE_PROFIT_ENABLED=false             # Settlement beats early exit
PREMARKET_LONG_ENABLED=false          # Disabled 2026-09-20 (30% WR)

# Filter threshold overrides (see bot/src/safety/filterThresholds.ts)
FILTER_HARD_ML_FLOOR=0.30
FILTER_BASE_ML_CONF_MIN=0.16          # Gate 1e: block unsure pre-hybrid base ML (42%–58%)
FILTER_MID_PHASE_MAX_PRICE=0.65       # Gate 4d: allows <=65c MID, hard-blocks >=66c
FILTER_MID_PHASE_MIN_EDGE=0.10
FILTER_MIN_PATH_EFFICIENCY=0.08
FILTER_MIN_PEAK_GAP_RATIO=0.55
FILTER_MAX_OPPOSING_OB_IMBALANCE=0.30
FILTER_MAX_OPPOSING_TAKER_300S=0.22
FILTER_BLOCK_OPPOSING_LEAD_LAG=1
```

### Notifications, DB & Market Tape

```env
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
TELEGRAM_NOTIFY_TRADES=true           # IPv4-first DNS + 10s timeout + 3x retry + fresh JEV wait
DISCORD_WEBHOOK_URL=
DASHBOARD_URL=https://<your-dashboard-host>/

DATABASE_URL=postgres://...
REDIS_URL=redis://...
TAPE_S3_ENDPOINT=                     # Cloudflare R2 or S3-compatible bucket for 1 Hz tape
TAPE_S3_BUCKET=polybtc15-tape
```

---

## Running

### Local (PM2)

Always launch via PM2 (loads `bot/.env` with `--env-file` before ESM imports):

```bash
pm2 start ecosystem.config.cts        # bot + Vite dev server (:3010)
pm2 logs polymarket-bot
pm2 restart polymarket-bot
pm2 stop polymarket-bot
```

Dashboard & Study Portal builds:

```bash
npm run dev            # Vite dev server (:3010)
npm run build          # Production dashboard → dist/
npm run study:build    # Static research portal + 1M Monte Carlo → study-dist/
```

### Docker Compose

Four-service stack (`frontend` nginx, `bot`, `postgres`, `redis`) with loopback exposure and container hardening ([docs/DOCKER_STACK.md](docs/DOCKER_STACK.md)):

```bash
cp .env.docker.example .env
docker compose up -d --build
```

### Production VPS deployment

Runs on Tencent Cloud CVM (`ap-jakarta-1`) under `polybtc15-bot.service` + nginx + Cloudflare Tunnel + `poly15-auto-deploy.service`:

- Pushing to `origin/main` triggers GitHub Actions CI (`typecheck` + `1,205` Vitest + `build` + SCA `npm audit` + Python `pytest`).
- Once CI passes, `poly15-auto-deploy.service` pulls `main`, builds `dist/` and `study-dist/`, verifies `currentPosition == null`, and restarts cleanly with rollback protection.
- Runbooks: **[docs/VPS.md](docs/VPS.md)** and **[docs/AUTO_DEPLOY.md](docs/AUTO_DEPLOY.md)**.

### Going live

Only after dry-run queue-sim, markout, and `6-Check Statistical Edge Proof` confirm robust positive margin over breakeven:

```env
DRY_RUN=false
FIXED_SHARE_SIZE=0
MAX_BET_AMOUNT_USD=2.00               # start with micro-live sizing
```

Keep `CLOB_USER_WS_ENABLED=true` and `LIMIT_POST_ONLY=true` enabled, and complete the checklist in [docs/CLOB_V2_MIGRATION.md](docs/CLOB_V2_MIGRATION.md).

---

## Dry run and evaluation

`DRY_RUN=true` runs the full production pipeline without initializing live CLOB signing keys:

- **FIFO Queue-Sim with Wire Latency:** With `DRY_RUN_QUEUE_SIM=true` and `DRY_RUN_QUEUE_LATENCY_MS=120`, resting maker bids ignore prints during the 120 ms flight window and only fill when real CLOB same-token sells or complementary opposite-token buys (`seq`-deduplicated) consume the queue ahead (or `bestAsk < targetPrice`). FOK orders execute against live L2 book liquidity (`fillModel: 'fok_limit'`) with the `2¢` runaway check.
- **Markout & MAE/MFE Telemetry:** Every filled entry logs `+5s`, `+15s`, `+30s`, `+60s` token deltas (`analysis.markout`) plus `adversePeak` (MAE) and `favorablePeak` (MFE) alongside `entry.gitCommit` in `trade_journal.jsonl`.
- **Clean DB Isolation:** Dry-run rows carry `entry.dryRun: true` and are never mixed into Postgres live `trade_journal_records`.

### Reports

```bash
npm run report:dryrun                  # last 24h
npm run report:dryrun:all              # full journal
node bot/scripts/shadowAudit.mts       # Online Platt, JEV v5, Meta-Labeler, Git-commit PnL, MAE/MFE
node bot/scripts/dryRunReport.mts --since 2026-11-18T14:56:00Z [--until <t>] [--json]
```

### Win rate vs breakeven

Polymarket CLOB V2 charges crypto **taker** fees at share match (win or lose):

```
takerFee(shares, p) = shares × 0.07 × p × (1 − p)
breakeven_taker(p)  = p + 0.07 × p × (1 − p)     (e.g. 61.68% WR at 60¢; max +1.75pp at 50¢)
breakeven_maker(p)  = p                           (0% taker fee for postOnly makers)
```

`bot/src/trading/breakevenMargin.ts` solves breakeven directly from `computeSettlementPnl()` (`settlementMath.ts`) so dashboard analytics, Study Portal Edge Proof, `dryRunReport.mts`, and backtests stay mathematically identical.

---

## Trading strategies

### 1. Directional & Smart Order Router (`bot/src/engines/orderRouter.ts`)

LIMIT-first 7-rule router combining ML confidence, ask price, spread width, 3m momentum, and regime:
- `choppy` regime enforces elevated ML confidence (`>= 40%`) or forces `WAIT`.
- `LIMIT` (`makerJoinPrice` + `postOnly: true`) is preferred whenever the book spread allows passive entry; `FOK` is reserved for high-conviction/cheap fills guarded by `EXECUTION_MAX_RUNAWAY=0.02`.

### 2. Passive Limit Orders & Cancel-on-Toxicity (`limitOrderManager.ts`, `makerFillGate.ts`)

- Joins `bestBid` safely (`makerJoinPrice`) capped by `LIMIT_MAX_ENTRY_PRICE` with `postOnly: true`.
- Monitors resting bids continuously via `clobUserWs.ts` (live) or `queueSim.ts` (dry run), immediately pulling quotes (no FOK chase) on:
  - **Cancel-on-Toxicity (`shouldCancelToxicFlow`):** opposing 3s Binance lead-lag impulse, sharp Kinematic Kalman velocity (`|v| >= $5.0/s`), or opposing CLOB `tradeImbalance >= 0.35` + (`VPIN >= 0.78` or `Kyle's λ >= 1.5¢/1k`).
  - **CLOB-Down Pull Guard (`CANCEL_CLOB_DOWN`):** immediately pulls resting bids if `clobFeed.usable === false`.
  - **TWAP Adverse Selection (`shouldCancelTwapAdverse`):** `-15pp` deficit `> 300s` left, `-5pp` inside `<= 300s`, `< 3pp` edge inside `<= 180s`.
  - Signal flip, edge erosion (`< 3pp`), or `maxUnfilledSec` timeout (`35 s`).

### 3. Arbitrage, Edge & Signal Stability

- `arbitrage.ts` scans combined UP + DOWN ask costs minus fees ahead of directional routing.
- Phase thresholds (`EARLY`, `MID`, `LATE`, `VERY_LATE`) in `src/engines/edge.ts` adapt to regime and active model profile.
- `signalStability.ts` enforces wall-clock `9.0 s` persistence (`SIGNAL_CONFIRM_TARGET_MS=9_000`) with proportional fast-entry scaling (`>=80%` ML, high edge, 300s R4 taker surges, or 3s Binance lead-lag impulses) plus a 15s flip-rate guard.

---

## Risk management

### Circuit breakers (`bot/src/safety/guards.ts`)

| Trigger | Default | Action |
|---------|---------|--------|
| Daily loss | `MAX_DAILY_LOSS_PCT=15` | Halt + 4h cooldown |
| Drawdown from peak | `MAX_DRAWDOWN_PCT=25` | Halt + 4h cooldown |
| Consecutive losses | `MAX_CONSECUTIVE_LOSSES=7` | Halt + 4h cooldown |

Daily baseline rolls over at midnight via `rolloverDayIfNeeded()`. Edge-death auto-tripwire (`evaluationReport.ts`) fires a critical Telegram alert when `n >= EVAL_TRIPWIRE_MIN_TRADES` (`100`) sits below breakeven (optional auto-pause via `EVAL_TRIPWIRE_PAUSE=true`).

### Cut-loss philosophy (`Hold-to-Expiry`)

Empirical live and backtest audits proved Hold-to-Expiry beats early exits under spread + taker fees. Production runs **`CUT_LOSS_ENABLED=false`**; the 13-gate evaluator (`cutLoss.ts`) remains available only for extremis (`minHoldSec=720`, `minTokenDropPct=70`), protected by a 45s sell lock.

### Entry filters (`bot/src/safety/tradeFilters.ts` — Gates `0–21`)

All thresholds live in `bot/src/safety/filterThresholds.ts`, overridable via `FILTER_*` env vars or `bot/data/model_profiles.json`:

| # | Gate |
|---|------|
| 0 | **Blocked sessions** (`BLOCKED_SESSIONS`, hard block with no bypass) |
| 1 / 1e | **ML confidence & Base-ML consensus** (`mlConfMin`, `hardMlFloor`, `75–80%` dead zone, PTB exactness, Gate `1e` blocking hybrid-flipped or unsure `<16%` base ML) |
| 2 / 2b | **Market price zone** (`50/50` coin-flip block, price floor, `baseHardCap` / `trendingHardCap` / `ultraMlCap`) |
| 3 | **Low volatility** (`atrRatioMin`) |
| 4 / 4c–4e | **Time, PTB distance & Phase caps** (min/max time left, late ML gate, `btcDistMinPct`, Gate `4d` `MID` cap `65c` w/ hard ceiling `65c`, Gate `4e` `EARLY` anti-pucuk) |
| 5 | **Loss cooldown** |
| 6 | **Max trades per market** & re-entry anti-revenge edge gate |
| 7 / 10 / 16 | **Optional time/session gates** (weekend, ET blackout, Asia floor — `TIME_GATES_ENABLED`) |
| 8 | **Edge ceiling** (`edgeCeiling`) |
| 9 | **Counter-trend momentum** |
| 11 / 11c | **Trending & Moderate regime guards** (trending token floor/cap, Gate `11c` `moderateMinMlEdge` raw ML edge floor) |
| 12 / 15 | **Wide spread & sudden spread widening** |
| 13 | **Rolling ML accuracy degradation** |
| 14 | **VPIN informed flow** |
| 17 / 18 | **Extreme sentiment** (Fear & Greed) & **Macro event guard** (CPI / FOMC / NFP blackout) |
| 19 / 19b | **LLM regime** & **JEV v5 Risk Desk** (`veto` w/ rolling Brier self-guard) |
| 20a / 20b | **Chop microstructure**: 60s BTC `pathEfficiency` floor & `peakGapRatio` anti-retrace |
| 20c / 20d | **Order flow opposition**: L2 `orderbookImbalance` cap & 300s R4 Binance taker ratio cap |
| 20e / 20f | **Microsecond / cross-feed integrity**: 3s Binance `leadLagImpulse` opposition block & Binance-vs-Oracle `crossFeedSkewPct` guard |
| 20g | **Anti-chase extreme RSI / StochRSI** (`rsiExtremeMaxPrice`) |
| 20h–20j | **Compound anomaly guards**: phantom cross-feed skew + Bollinger squeeze / whipsaw combinations |
| 21 | **Volatility-normalized TWAP lead** (`minTwapZ` floor, bypassed at high ML conf) |

---

## Settlement and verification

Settlement is **provisional by design** so oracle latency never delays the next 15-minute window:

- Expiry triggers background oracle polling (`settlement.ts`) with instant abort + `twap_close` / `price_fallback` calculation on rollover (clear `info`-level provisional alerts for tight-gap `twap_close`).
- `fallbackVerifier.ts` re-verifies every `price_fallback` / `unknown` row against Polymarket's official resolution (`CLOB` + `Gamma`), auto-correcting wins/losses/bankroll (plus a 7-day startup sweep).
- Live trades reconcile against on-chain/CLOB history (`journalReconciler.ts`).

---

## Market data feeds

| Stream | File | Purpose |
|--------|------|---------|
| Binance Combined | `bot/src/streams/binanceWs.ts` | `btcusdt@bookTicker` (`<20ms` mid) + `btcusdt@kline_1m` (240-bar RAM ring buffer + RAM `aggregate5m`) |
| Coinbase Spot | `bot/src/streams/coinbaseWs.ts` | Public `BTC-USD` ticker mid-price for 50/50 USD+USDT Chainlink nowcast |
| Polymarket CLOB Book | `bot/src/streams/clobWs.ts` | L2 orderbook (`depthNearTop`), best bid/ask, trade prints w/ monotonic `seq`, make-before-break reconnect |
| Polymarket CLOB User | `bot/src/streams/clobUserWs.ts` | Authenticated `ws/user` order & trade push stream (live mode) |
| PolyBolt TWAP + Spot | `bot/src/streams/polyboltWs.ts`, `chainlinkTwap.ts`, `polymarketLiveWs.ts` | Chainlink 60s TWAP (exact settlement & PTB series) + Chainlink spot (with backoff-safe stall handling) |
| Polygon Chainlink WSS | `bot/src/streams/chainlinkWss.ts` | On-chain oracle round fallback |

**CLOB freshness (`clobFreshness.ts`):** Separates `live`, `quiet` (triggers 25s make-before-break re-verify without blanking quotes), and `down` (past 60s, triggers `CANCEL_CLOB_DOWN` pull guard and clean fallback).

### Market tape (`bot/src/tape/`)

Records 1 Hz snapshots of top-10 CLOB L2 levels, every trade print, BTC feeds, TWAP, PTB, `twapPhysics` (`tp`/`tz`/`dr`), JEV outputs, and per-poll `decisionTrail.ts` (`d` lines covering every filter & precondition stage) into hourly `YYYY-MM-DD/HH-<boot>.jsonl.gz` files, with Cloudflare R2 upload and `npm run tape:pull`.

---

## ML model & training pipeline

### Live model — `20261116-p2-ef8dfd` (Pipeline v2) + `v4-hybrid-20261116` Overlay

| Metric | Value |
|--------|-------|
| Training dataset | **34,962 markets**, `2025-10-17 → 2026-11-15`, 100% real Polymarket labels |
| Active features | **67** (pruned from 83 via fold-stable TreeSHAP `< 0.05%` + gain) |
| Test / Full OOS Accuracy | **75.8%** (test) · **75.21%** (`fullOos`, n = 2,267) |
| AUC / ECE | **0.8532** AUC · **0.0242** ECE (test, 4-phase power-theta calibration) |
| **Brier skill vs same-instant market** | **+6.4%** (exact2175 `+6.46%` · fullOOS `+6.24%`) |
| Residual overlay & calibration | `v4-hybrid-20261116` Chainlink-native residual + **Online Recency Platt Calibration (`ACTIVE`)** |
| Hot switching & profiles | Supported live via `modelProfiles.ts` & `bot/data/model_profiles.json` |

All archived models, manifests, and evaluation logs are tracked in `ml_registry/` ([ml_registry/MODELS.md](ml_registry/MODELS.md)).

### Shared feature pipeline & Retrain Gates (`backtest/ml_training/`)

Training rows (`src/engines/ml/trainingRow.ts`) and live predictions (`bot/src/engines/signalComputation.ts`) share **`src/engines/ml/featureInputs.ts`**, eliminating train-serve skew. `backtest/ml_training/mltrain/metrics.py` also includes **Deflated Sharpe Ratio (`deflated_sharpe_ratio`)**, **Benjamini-Hochberg FDR (`benjamini_hochberg`)**, **Conformal Risk Control (`conformal_risk_control`)**, and **Quasi-MLE GARCH(1,1) (`fit_garch11_mle`)** for the upcoming 75–90d Pipeline v4 retrain.

```bash
npm run ml:retrain:dry     # retrain + evaluate fail-closed gates (no deploy)
npm run ml:retrain         # retrain + deploy only if every gate in retrainGate.ts passes
npm run ml:audit           # quality audit of deployed models
npm run ml:registry -- list
npm run tape:pull          # pull 1 Hz market tape from R2 + daily coverage stats
```

Retrain gates (`bot/src/retrainGate.ts`, verified by `tests/test_model_contract.py`) fail closed on accuracy, AUC, **market Brier skill (`> 0`)**, high-confidence accuracy/coverage, ECE, CV/test/holdout gaps, and regressions against the live model.

---

## Monitoring, alerts and APIs

- **Telegram / Discord (`bot/src/monitoring/notifier.ts` + `alertTemplates.ts`):** IPv4-first DNS, `10s` timeout, `3×` exponential backoff retries, decision-time ML + maker fill latency + fresh JEV refresh + Brier-guard tags, and inline **View Market / View Profile / View Web** buttons.
- **Automated Milestone Monitor (`bot/src/monitoring/milestoneMonitor.ts`):** Checks every 15 min (persisted in `bot/data/milestone_state.json`) and sends deduplicated Telegram alerts on readiness transitions (`online_ml_calibration`, `jev_v5_veto`, `meta_labeler_veto`, `maker_markout_audit` w/ MAE/MFE medians, `conformal_gate_audit`, `tape_v4_retrain`, `live_money_readiness`).
- **Status WebSocket (`:3099`, `bot/src/statusServer.ts`):** Broadcasts full poll state + `markout` + Quant Telemetry (`HMM`, `Online Platt`, `Meta-Labeler`, `Kalman`, `Kyle λ`, `GARCH`) + operator RPCs protected by token & Origin allowlist checks.
- **Report HTTP API (`:3101`, `bot/src/services/reportServer.ts`):** Public `GET /health` + **Bearer-only** `GET /reports` and `GET /reports/summary` (`Authorization: Bearer <REPORT_AUTH_TOKEN>`).

---

## Testing and CI

Latest green GitHub Actions suite ([run `46671311135`](https://github.com/masterputra169/polymarket-btc-15-minutes/actions/runs/46671311135)): **132 test files / 1,205 tests PASS** + `npm run typecheck` + `vite build` + production SCA `npm audit` + Python `pytest` (**98% coverage**).

```bash
npm run typecheck      # frontend + bot + bot:core + scripts
npm test               # vitest: src/**/__tests__, bot/**/__tests__, bot/tests
npm run build          # Vite production build → dist/
npm run study:build    # Static Study Portal + 1M SIMD Monte Carlo → study-dist/
npm run test:ml        # pytest for backtest/ml_training
npm run test:ml:cov    # pytest with coverage (--cov-fail-under=90)
```

*(Note on Windows: Hyper-V/WinNAT may reserve TCP ports around `3188–3287`, causing local `EACCES` in `statusServer.*.test.ts`; the full suite runs cleanly on Ubuntu CI.)*

GitHub Actions (`.github/workflows/ci.yml`) runs on every push to `main` and PR:
- **TypeScript job (Node 25):** `npm ci` → `npm ci --prefix bot` → `typecheck` → `test` → `build` → **SCA `npm audit --omit=dev --audit-level=high`**.
- **ML job (Python):** `ruff` → `black --check` → `pytest --cov-fail-under=90`.

---

## Project structure

```
.
├── src/                              # React 19 5-desk terminal + shared quant/ML modules
│   ├── App.tsx                       # Root; keyed useMemo slices + Quant Telemetry
│   ├── components/                   # 16 widget panels + DashboardShell (1–5 desks) + 60fps chart
│   ├── hooks/                        # useBotData, serverClock, computeIndicators, ...
│   ├── engines/                      # edge, regime (HMM), volatility (GARCH), probability, orderbook
│   │   └── ml/                       # featureInputs, featureExtract, trainingRow, Mlpredictor
│   ├── indicators/                   # RSI, MACD, VWAP, BB, ATR, HA, EMA, StochRSI, volDelta
│   └── config.ts                     # Shared tunables & fee helpers
│
├── bot/                              # Node.js 25 trading bot
│   ├── index.ts                      # Entry: DNS IPv4-first, CLOB V2, streams, servers
│   ├── scripts/                      # shadowAudit, dryRunReport, JEV reports, tapePull, pg tools
│   ├── data/                         # Runtime state, commit-stamped journals, tape, model_profiles.json
│   └── src/
│       ├── loop.ts                   # Zero-await 20 Hz orchestrator
│       ├── statusServer.ts           # WS :3099: state + Quant Telemetry + operator RPC
│       ├── ml/                       # modelProfiles, hybridResidual, onlineCalibration, metaLabeler
│       ├── ai/                       # JEV v5 Risk Desk, regimeClassifier, postTradeAnalyst
│       ├── streams/                  # binanceWs (combined), coinbaseWs, clobWs, clobUserWs,
│       │                             # polyboltWs, chainlinkTwap, polymarketLiveWs, chainlinkWss
│       ├── engines/                  # signalComputation, signalStability, tradePipeline,
│       │                             # orderRouter, limitOrderManager, makerFillGate (Cancel-on-Toxicity),
│       │                             # queueSim (+120ms wire), settlePrice (Kalman), orderFlowFeatures (Kyle λ),
│       │                             # twapPhysics, settlement, settlementMath
│       ├── trading/                  # clobClient (V2), ghostGuard, clobOutageLatch, fillTracker,
│       │                             # positionTracker, cutLoss, fallbackVerifier, breakevenMargin
│       ├── safety/                   # tradeFilters (0–21), filterThresholds, guards
│       ├── monitoring/               # milestoneMonitor, markoutTracker, evaluationReport, ptbHealth,
│       │                             # ptbVerifier, notifier, alertTemplates, feedGuard, liveness, driftDetector (ADWIN)
│       └── tape/                     # 1 Hz recorder, decisionTrail, bookState, s3Store (R2)
│
├── study-site/                       # Static Study Portal UI + browser What-If Monte Carlo
├── scripts/                          # build-study-site, dashboard-auth-server, watchdogs, health-alert
│   └── study/                        # mc_accel.c (1M SIMD C11), mc-native.mjs, edgeProof.mjs, models.mjs
├── public/ml/                        # Deployed models: xgboost, lightgbm, norm_browser.json
├── ml_registry/                      # Model manifests, metrics, journal & MODELS.md
├── backtest/ml_training/             # Training pipeline + mltrain/ (DSR, BH-FDR, CRC, GARCH MLE) + pytest
├── docs/                             # VPS, AUTO_DEPLOY, CLOB_V2_MIGRATION, DOMAIN, DOCKER_STACK
└── analysis/                         # Research reports & previews
```

---

## Troubleshooting

**Bot won't start / no logs locally.** Always start through PM2 or `node --env-file=bot/.env bot/index.ts`. Bare `node bot/index.ts` skips loading `.env` before imports.

**Dashboard says "Bot disconnected".** Check `systemctl status polybtc15-bot` (VPS) or `pm2 status` (local), port `3099` reachability, and `STATUS_AUTH_TOKEN` / session cookie.

**No trades for several windows.** Check `[Filter] Filtered` and `MAKER pulled` logs: common causes are `MID >= 66¢` hard ceiling, `Base-ML unsure (<16%)`, `ML conf < 30%`, `Europe` blocked session, coin-flip PTB zone, opposing L2/300s flow, or `Cancel-on-Toxicity` pulling a resting maker bid.

**Polymarket domains fail to resolve.** Set `POLYMARKET_DOH_ENABLED=true`.

---

## Changelog

Recent highlights (complete chronological log in [UPDATES.md](UPDATES.md)):

| Date | Change |
|------|--------|
| 2026-12-01 | **MID Phase Cap Tuning (`9baca6d`):** 72h Gamma-verified audit of 14 sole-blocked MID windows (`62–65c`: `4W–0L`, `+$7.20` vs `66–68c`: `6W–4L`, `-$3.55`). Relaxed `midPhaseMaxPrice` `60c → 65c` while keeping `>= 66c` 100% hard-blocked via `midHardCeil=65c`. |
| 2026-11-28 | **Meta-Labeler JEV Alignment Fix (`4cd8af7`):** Replaced dead hardcoded `jevNetConvAligned: 0` with shared `computeJevAlignedSignal()` in both journal training and live inference + persisted `entryData.jevNetConviction`. |
| 2026-11-27 | **Gate `1e` `baseMlConfMin` (`25daa54`):** Added pre-hybrid base-ML floor (`FILTER_BASE_ML_CONF_MIN=0.16`) blocking hybrid-carried 42%–58% coin-flips (`45.5% WR` leak in 86-trade audit). |
| 2026-11-25 | **1M SIMD C11 Monte Carlo, 6-Check Edge Proof & Quant Pack (`1c43ae9`..`4415b74`):** 16-lane branchless `xoshiro128++` C11 accelerator (`1,000,000` trials + `CVaR 95%` + SHA-256 cache), 6-Check Statistical Edge Proof panel, `Cancel-on-Toxicity` maker guard, `CLOB-Down` pull guard, `120 ms` queue wire latency, streaming `ADWIN` drift, split-conformal telemetry, `DSR` / `BH-FDR` / `CRC` / `GARCH MLE`, automated Milestone Monitor, `ML_META_LABELER_MODE=auto`, and fresh JEV refresh on Telegram entry alerts. |
| 2026-11-24 | **JEV v5 Veto Promotion & DevSecOps Hardening (`2dacf3a`..`6c52200`):** Promoted `JEV_MODE=veto` (rolling Brier self-guard), upgraded Study Portal (`Quant Stack`, `Commit Breakdown`, `CVaR 95%`), hardened auth gateway (`jti` + `SameSite=Strict`), Bearer-only Report API, UFW + SSH key-only + systemd sandboxing, and CI SCA `npm audit` gate. |
| 2026-11-23 | **5-Desk Institutional Terminal & Shadow Quant Engines (`75957ce`..`0606636`):** Fincept-inspired terminal desks (`1–5` hotkeys + `tabular-nums`), commit-stamped `trade_journal.jsonl`, causal 3-state HMM, Kinematic Kalman Filter, Kyle's λ, shadow GARCH(1,1), `shadowAudit.mts`, and Gates `20h–20j`. |
| 2026-11-19 | **Zero-await `3–4 ms` loop & Execution Safety (`169ad3a`, `fccf2be`):** Combined Binance WS + 240-bar RAM ring buffer + RAM `aggregate5m`, 60fps supersampled BTC 15m chart, `9.0 s` wall-clock stability, `+5s..+60s` `markoutTracker`, live `postOnly`, `clobUserWs`, Coinbase 50/50 Chainlink nowcast, and unified-CTF FIFO `queueSim`. |
| 2026-11-16 | **ML `20261116-p2-ef8dfd` & Hybrid v4:** 34,962-market TreeSHAP 67-feature model (`+6.4%` Brier skill), `v4-hybrid-20261116` overlay, GhostGuard, CLOB outage latch, Study Portal, and per-model profile overrides. |
| 2026-09-25 | **Exact Chainlink TWAP PTB & Pipeline v2:** Exact 60s TWAP PTB resolution, shared `featureInputs.ts`, `ml_registry/`, CLOB V2 taker fee math (`0.07·p·(1−p)`), and 1 Hz market tape (`bot/src/tape/`). |

---

## Contributing

Pull requests are welcome. For larger changes, open an issue first.

- **TypeScript-first.** Sources are `.ts` / `.tsx` / `.mts` / `.cts`. Run `npm run typecheck`, `npm test`, and `npm run build` before submitting.
- Use bounded env parsing (`envNum` / `envInt`), never raw `parseInt(process.env.X)`.
- Compare bot durations via `serverNow()`, never raw browser `Date.now()`.
- Evaluate strategy changes on pinned windows (`--since`) against solved CLOB V2 breakeven.
- Test with `DRY_RUN=true`.
- Use conventional commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).

---

## Disclaimer

This software is for **educational and personal use only**. Trading prediction markets involves significant financial risk, including the loss of your entire stake. Backtests, dry-run results and past performance do not guarantee future results. The authors are not responsible for any financial losses. Check that prediction-market trading is legal where you live. **Trade at your own risk.**

---

## License

Released under the [MIT License](LICENSE).
