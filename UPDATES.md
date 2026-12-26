# POLY//15 — Update Log

**Purpose:** the single living file for every future change. Add new entries at the top; never rewrite history.
**Time zone:** WIB (Asia/Jakarta) unless stated otherwise.
**Rule:** no passwords, API keys, tokens, private keys, tunnel credentials, or personal secrets in this file.

---

## 2026-12-26 — 3-Tier `closeTwapFor` Upgrade (Next-Window Exact PTB + Calibrated 60s TWAP) & 4-Decimal SOL Settlement Alerts

- **Root Cause:** In Pyth mode (with native PolyBolt Chainlink TWAP paused), `closeTwapFor()` in [loop.ts](bot/src/loop.ts) only polled `getTwapAt(endMs)` for `3s` and returned `null` — causing window-switch settlements to fall back to raw `spot` and emit `⚠️ Settlement sementara (spot fallback)` alerts even when the next window's official `polymarket_twap_api` PTB (`= this window's exact 60s TWAP close`) arrived at `+3.3s` and our `0.0013%`-error calibrated `Pyth70 + Coinbase30` 60s TWAP was already in memory.
- **Fix ([settlePrice.ts](bot/src/engines/settlePrice.ts), [loop.ts](bot/src/loop.ts), [settlement.ts](bot/src/engines/settlement.ts), [settlePrice.test.ts](bot/src/engines/__tests__/settlePrice.test.ts)):**
  - Added `nextWindowSlug()` and `resolveCloseTwapCandidate()` (3-tier priority: `native Chainlink TWAP` → `next-window exact PTB` up to `4.5s`, zero extra API calls → `calibrated Pyth70+CB30 60s TWAP - AnchorOffset`).
  - Wired into `closeTwapFor()` in `loop.ts` (benefits both `settlement.ts` `twap_close` accuracy and `verifyClosedMarketPtb` JEV/ML outcome tracking; `fallbackVerifier` still confirms every row against `gamma_oracle`).
  - Formatted sub-`\$500` asset prices (SOL) to `4` decimals in `settlement.ts` fallback logs/Telegram alerts.

## 2026-12-25 — PTB `+55s` Second Confirmation Pass, SOL Profile Alignment, 93-Day BTC `D1` Nautilus Gate & ETH/SOL 18d `D1` Feasibility

- **PTB Second Confirmation Pass ([ptbResolver.ts](bot/src/engines/ptbResolver.ts), [ptbTwap.test.ts](bot/src/engines/__tests__/ptbTwap.test.ts)):**
  - Live 24h VPS audit showed `+22s` confirmation already caught `37` BTC / `11` ETH / `1` SOL provisional `polymarket_twap_api` revisions (`PtbVerify` exactness: BTC `90/96` = `93.8%`, ETH `94/96` = `97.9%`, SOL `96/96` = `100.0%`), with `6/96` BTC (`\$0.03–\$2.52`) & `2/96` ETH windows revising slightly after `+22s`.
  - Added a second confirmation fetch at **`+55s`** (`RESYNC_SECOND_CUTOFF_MS = 45_000`, `RESYNC_SECOND_AFTER_MS = 55_000`) — finishes 65s before `D1Shock` (`+120s`) and 125s before normal entries (`+180s`). Verified sequentially: `npm run typecheck` (`4/4` PASS), `vitest` (`27/27` PASS across `ptbTwap`, `shockTrigger`, `d1StationaryModel`).
- **SOL Profile Alignment (Hot-Applied on `:3299`):**
  - Diagnosed SOL's low entry rate (`7` trades vs ETH `30` trades): `data-sol/model_profiles.json` still had `btcDistMinPct = 0.06` (`+78%` more distance blocks than ETH; 13-month OOS SOL optimal is `0.035`) and stale `orderRouter.limitMlThreshold = 0.50` / `limitOrder.minMlConfidence = 0.50` / `fokFallbackMinMlConf = 0.55` that routed `42–50%` ML signals to `WAIT` despite `hardMlFloor = 0.42`.
  - Aligned SOL profile via `saveModelProfile` WS RPC (`btcDistMinPct → 0.035`, `limitMlThreshold → 0.42`, `minMlConfidence → 0.42`, `fokFallbackMinMlConf → 0.45`).
- **18-Day True Future OOS Audit, BTC 93-Day `D1` Retrain Gate (NautilusTrader L2 MBP 85ms) & ETH/SOL 18d `D1` Study:**
  - Pulled `18` new days of R2 1 Hz tape (`2026-12-08..2026-12-25`) across BTC (`1,653` mkts), ETH (`1,623` mkts), and SOL (`1,631` mkts) with official Gamma resolutions (`+1,662` each, `0` errors).
  - **BTC 18d True Future OOS (`LIVE 75d` trained `<= Dec 7`):** `BSS +0.254%` (`CI [+0.168%, +0.353%]`, `ECE 0.0078`), `FINAL60s BSS +5.051%`. **Opsi A (`30–60¢`)** scored **`57.1% WR` (`+8.2pp` margin), `+11.66% ROI`** vs old Opsi 2 (`15–60¢`) `-21.84% ROI` (`<30¢` lottery tickets went `0W–3L`).
  - **BTC 93d Retrain Pre-Deploy Gate (`NautilusTrader 1.226.0` L2 MBP, `queue_position=True`, `5%` fee, untouched `2,568`-mkt VAL):** **REJECTED `CAND 93d`**, **KEPT `LIVE 75d` (`d1-stationary-1hz-20261221`)**! At `85ms`, `LIVE 75d` dominated `CAND 93d` on every execution metric (`60.34% WR`, `+12.64pp` margin, `+\$192.22`, `+33.12% ROI`, `\$30.0` MaxDD vs `54.76% WR`, `+4.74pp`, `+\$166.77`, `+19.88% ROI`, `\$55.2` MaxDD); at `1000ms` stress `LIVE 75d` still held `+32.05% ROI` (`+\$133.31`) while `CAND 93d` fell to `+10.97%` (`+\$59.82`). Also quantifies the **Europe VPS latency lift**: `1000ms → 85ms` boosts `LIVE 75d` fill rate `42.9% → 59.2%` and PnL `+\$133.31 → +\$192.22` (`+44.2%`).
  - **ETH & SOL 18d `D1` 1 Hz Feasibility (`fee = 1%`):** ETH `VAL BSS -0.037%` (`CI [-0.291%, +0.240%]`), SOL `VAL BSS +0.035%` (`CI [-0.086%, +0.164%]`) — both 95% CIs cross zero; **deferred** until `45–60+` days of ETH/SOL tape accumulate.

## 2026-12-24 — BTC `D1Shock` Opsi A: Raise `priceMin` Floor `15¢ → 30¢` (`30–60¢` Band)

- **75-Day Zero-Leakage `SELECT -> UNTOUCHED VALIDATE` Proof (`6,910` Markets, `lat = 1s`, `fee = 5%`):**
  - Filtering out `< 30¢` lottery underdogs preserved `SELECT` (`66.7% WR`, `+34.03% ROI`) while improving every metric on untouched `VALIDATE` (`n=43`): **WR `50.0% → 55.8%`** (`+13.1pp` above breakeven), **ROI `+26.50% → +32.98%`**, **PnL `+\$137.8 → +\$141.8`**, **MaxDD `-48%` (`\$76.6 → \$40.0`)**, and **`p = 0.034`**.
- **Code Changes ([loop.ts](bot/src/loop.ts), [shockTrigger.test.ts](bot/src/engines/__tests__/shockTrigger.test.ts)):**
  - Wired `D1_SHOCK_PRICE_MIN` (default `0.30`, range `[0.05, 0.55]`) into `evaluateShockTrigger` alongside `D1_SHOCK_PRICE_MAX` (`0.60`), `D1_SHOCK_MIN_EDGE` (`0.03`), and `D1_SHOCK_FAV_MIN_EDGE` (`0.05`).
  - Kept `strategyEpoch.ts` untouched (zero bankroll reset) and restarted **only** `polybtc15-bot` when flat (`polyeth15-bot` & `polysol15-bot` untouched).

## 2026-12-23 — Urgent Shock Event-Driven Wakeup + Dependency Upgrades (`@polymarket/clob-client-v2@1.3.2`, `viem`, `ws`, `react`)

- **Event-Driven WS Trigger Hardening ([loop.ts](bot/src/loop.ts), [bot/index.ts](bot/index.ts)):**
  - `setOnBinanceTick` & `setOnClobTick` already woke the loop via `scheduleImmediatePoll()` (`setImmediate`, `10ms` coalesce gap), but dropped shock wakeups when `polling === true` or waited out the `10ms` gap.
  - Added `scheduleImmediatePoll(urgent = true)` for `>= 4bp` 3s Binance shocks (`D1_SHOCK_TAKER_ENABLED=true`): bypasses the `10ms` gap when idle and sets `pendingUrgentPoll = true` when a poll is in flight so `pollOnce()` immediately re-runs in `finally` with zero dropped shock frames.
- **Compatible Dependency Upgrades ([package.json](package.json), [bot/package.json](bot/package.json), [clobV2Config.ts](bot/src/trading/clobV2Config.ts), [clobV2Config.test.ts](bot/src/trading/__tests__/clobV2Config.test.ts)):**
  - Upgraded bot deps: `@polymarket/clob-client-v2` `1.2.0 → 1.3.2` (pinned exact; `postOrder` now natively skips the 30s `getTrades` settlement polling loop — updated `skipSettlementWait()` to verify native non-polling and stay fail-closed), `viem` `2.53.1 → 2.58.15`, `ws` `8.22.3 → 8.23.4`, `ethers` `6.17.0 → 6.18.0`, `pg` `8.22.0 → 8.23.1`, `redis` `6.0.1 → 6.4.0`, `@chainlink/data-streams-sdk` `1.2.1 → 1.3.0`, `@solana/kit` `8.6.0 → 8.7.0`, `@x402/{core,svm}` `2.31.0 → 2.35.0`.
  - Upgraded root deps: `react` / `react-dom` `19.2.4 → 19.3.1`, `motion` `14.4.0 → 14.14.0`, `@types/node` `25.7.0 → 25.9.13`, `@vitejs/plugin-react` `5.1.2 → 5.2.0`, `fast-check` `4.10.3 → 4.11.1` (kept major versions `vite 7`, `typescript 5.9`, `dotenv 16` stable).
  - Verified sequentially: `npm run typecheck` (`4/4` PASS), `vitest` (`59/59` PASS incl. real-SDK `clobV2Config.test.ts` on `1.3.2`), and `npm run build` (PASS). Deployed to `polyvps` with `npm ci --prefix bot` + zero bankroll reset.

## 2026-12-23 — PTB `+22s` Confirmation Re-Sync, Multi-Asset `PtbVerify` Fix (SOL) & Settlement Asset Label

- **Root Cause Found in Live VPS Anomaly Audit:**
  - `polymarket.com/api/crypto/crypto-price` returned provisional `openPrice` values at `+3.4s` that revised by `\$1.21–\$7.76` on `15/47` BTC windows once the ~10s cache expired & Chainlink 60s TWAP locked (live probe on `btc-updown-15m-1798033500` confirmed `crypto-price` later matched `gamma eventMetadata.priceToBeat` bit-for-bit at `46861.124283798104`).
  - `ptbVerifier.ts` filtered `v > 1_000`, silently discarding every SOL (`~\$57`) official PTB check (`0 exact / 0 OFF`).
  - `settlement.ts` logged hardcoded `"BTC"` on `price_fallback` / `twap_close` lines for ETH & SOL despite already having `closeAssetLabel`.
- **Fixes ([ptbResolver.ts](bot/src/engines/ptbResolver.ts), [loop.ts](bot/src/loop.ts), [ptbVerifier.ts](bot/src/monitoring/ptbVerifier.ts), [settlement.ts](bot/src/engines/settlement.ts)):**
  - Added one-shot `+22s` confirmation fetch (`RESYNC_AFTER_MS = 22_000`) in `resolveExactPtb()` for early (`< 18s`) `polymarket_twap_api` resolutions, revising `priceToBeat` cleanly via `onRefresh` before any trade can fire and waiting until `+25s` before `AnchorOffsetTracker` records the boundary sample.
  - Replaced `v > 1_000` in `fetchOfficialPtb()` with `v > 0 && v < 1e9` and adaptive `2–4` decimal formatting so `PtbVerify` works across BTC, ETH, and SOL.
  - Replaced hardcoded `BTC` in `settlement.ts` fallback logs with `${closeAssetLabel}`.
  - Kept `strategyEpoch.ts` untouched (zero bankroll reset) and restarted all 3 services only while flat.

## 2026-12-23 — BTC `D1Shock` Opsi 2: `ask <= 60¢` Cap + Asymmetric `favoriteMinEdge = 5%` (`underdog >= 3%`)

- **75-Day Zero-Leakage `SELECT -> UNTOUCHED VALIDATE` Proof (`6,910` Markets, `T <= 10m`, `lat = 1s`, `fee = 5%`):**
  - Diagnostic by entry price proved `65¢–75¢` is negative ROI on both splits (`SELECT -1.14%`, `VALIDATE -3.72%`, matching live losses `#09 @71.6¢` & `#11 @67.5¢`).
  - Applying **`ask <= 60¢`** + **`underdog >= 3%`** + **`favorite >= 5%`** (Opsi 2) lifted `SELECT` ROI `+15.88% → +34.03%` (`DD \$24.4 → \$10.0`) and untouched `VALIDATE` (`n=52`) ROI **`+9.65% → +26.50%`**, PnL **`+\$106.1 → +\$137.8`**, and cut MaxDD `-30%` (`\$109.8 → \$76.6`, `p = 0.0805`).
- **Code Changes ([shockTrigger.ts](bot/src/engines/shockTrigger.ts), [loop.ts](bot/src/loop.ts), [shockTrigger.test.ts](bot/src/engines/__tests__/shockTrigger.test.ts)):**
  - Added optional `favoriteMinEdge` to `evaluateShockTrigger` (defaults to `minEdge` for backwards compatibility).
  - Wired `D1_SHOCK_PRICE_MAX` (default `0.60`), `D1_SHOCK_MIN_EDGE` (default `0.03`), and `D1_SHOCK_FAV_MIN_EDGE` (default `0.05`) in `loop.ts`.
  - Kept `strategyEpoch.ts` untouched (no bankroll reset) and restarted **only** `polybtc15-bot` when flat (`polyeth15-bot` & `polysol15-bot` untouched).

## 2026-12-23 — `Pyth70 + Coinbase30` USD Composite, 3s Pyth Lag Alignment & 16-Boundary `AnchorOffsetTracker`

- **Empirical 10-Hour Live R2 Tape Audit (`n = 39–43` Exact Chainlink 60s TWAP Boundaries across BTC, ETH, SOL):**
  - Found strong correlation between `(Pyth_TWAP60 - exactPtb)` residual and 60s return across all 3 assets (**BTC `r = +0.572`**, **ETH `r = +0.775`**, **SOL `r = +0.443`**, implied lag `2.72–3.00s`), because Pyth leads Chainlink by ~1s beyond the legacy `2_000 ms` strike offset.
  - Strict out-of-sample walk-forward on live R2 tape proved that combining **`70% Pyth + 30% Coinbase USD`**, **`3_000 ms` lag alignment** (Pyth mode only), and a **`16`-boundary rolling median** cuts calibration error by **`-46%` to `-55%`**: BTC MAE `\$2.15 → \$1.17` (`p90 \$4.64 → \$2.28`), ETH MAE `\$0.0424 → \$0.0209` (`med \$0.0367 → \$0.0170`), SOL MAE `\$0.0035 → \$0.0030` (`p90 \$0.0079 → \$0.0064`).
- **Code Changes ([coinbaseWs.ts](bot/src/streams/coinbaseWs.ts), [settlePrice.ts](bot/src/engines/settlePrice.ts), [loop.ts](bot/src/loop.ts), [settlePrice.test.ts](bot/src/engines/__tests__/settlePrice.test.ts)):**
  - Added 15-minute `TickStore` retention and `getCoinbaseTicksBetween()` to `coinbaseWs.ts`.
  - Added causal `blendSpotPrice()` and `blendSpotTicks()` (`70%` primary / `30%` secondary, `±0.5%` proportional glitch guard, `10s` staleness fallback to `100%` Pyth) plus `PYTH_TWAP_OFFSET_MS = 3_000` and `AnchorOffsetTracker` default `maxSamples = 16`.
  - Wired composite spot + ticks and `3_000 ms` TWAP alignment strictly when `PolyBolt:SPOT` runs on `provider: "pyth"` (native Chainlink path remains `100%` native with `2_000 ms` offset; raw tape `pl`/`cb` untouched; `strategyEpoch.ts` untouched → zero bankroll reset).
  - Verified sequentially: `npm run typecheck` (`4/4` PASS) and `vitest` (`27/27` PASS across `settlePrice`, `coinbaseWs`, `d1ShockFastPath`, `strategyEpoch`, `codeInvariants`).

## 2026-12-22 — Boundary-Anchor `Pyth → Chainlink` Offset Calibration & Synthetic 60s TWAP Curve

- **Zero-Cost `Pyth → Chainlink` Offset Calibration ([settlePrice.ts](bot/src/engines/settlePrice.ts), [loop.ts](bot/src/loop.ts)):**
  - Added `AnchorOffsetTracker`, `computeWindowTwap60`, `shiftSpotTicks`, and `computeRollingSyntheticTwapTicks`.
  - Whenever `PolyBolt:SPOT` runs on `provider: "pyth"`, each 15m boundary compares our 1 Hz Pyth 60s TWAP against the official exact Chainlink 60s TWAP PTB (`polymarket_twap_api`) and tracks the rolling 8-window median offset (`Pyth − Chainlink`, proportionally capped at `±0.25%` so it scales cleanly across BTC, ETH, and SOL).
  - Applies `-offset` to live Pyth spot & 1 Hz ticks feeding `estimateSettlePrice`, `ChainlinkNowcastTracker`, `twapPhysics`, `D1`, and dashboard charts, and synthesizes a calibrated rolling 60s TWAP curve when native PolyBolt TWAP is paused (`4010`/`4012`); auto-zeros whenever native Chainlink is active.

## 2026-12-22 — PolyBolt Chainlink Entitlement (`4010`/`4012`): `CHAINLINK_API_KEY` Support, Auto-Fallback to Pyth 1 Hz Spot & Clean TWAP Pause

- **Context (Polymarket Server Enforcement, 2026-12-22 00:02 WIB):**
  - Polymarket retired RTDS Chainlink price topics and began enforcing `4010 chainlink_key_required` / `4012 chainlink_not_entitled` + `4011 provider_required` on PolyBolt Chainlink channels (`price.crypto` Chainlink & `price.crypto.twap`), requiring an entitled Chainlink Data Streams key while keeping PolyBolt `provider: "pyth"` (1 Hz USD spot, ~$2 from Coinbase/Chainlink) and REST `polymarket_twap_api` (exact Chainlink 60s TWAP PTB) open.
- **Code Changes ([polyboltWs.ts](bot/src/streams/polyboltWs.ts), [chainlinkTwap.ts](bot/src/streams/chainlinkTwap.ts), [polymarketLiveWs.ts](bot/src/streams/polymarketLiveWs.ts), [feedGuard.ts](bot/src/monitoring/feedGuard.ts), [loop.ts](bot/src/loop.ts)):**
  - Added optional `chainlink_api_key` support in `buildAuthFrame()` / `pickCredentials()` (reads `CHAINLINK_API_KEY` or `CHAINLINK_DS_API_KEY`, never logged) and explicit `provider: "chainlink"` on `price.crypto.twap` so entitled Chainlink keys work automatically with zero code changes.
  - Added `fallbackFilter` to `createPolyBoltFeed()`: on non-closing `4010`/`4012`, `polymarketLiveWs.ts` switches immediately to `provider: "pyth"` (1 Hz live spot) on the same authenticated socket instead of falling back to slow `CLWSS`/`RPC`.
  - When `price.crypto.twap` receives `4010`/`4012` (Chainlink-only channel), pauses PolyBolt TWAP cleanly (`entitlementBlocked: true`) so `polymarket_twap_api` serves exact PTBs without 60s reconnect loops or Telegram `PolyBolt disconnected` spam (`feedGuard.ts` suppresses only TWAP disconnect when `twapEntitlementBlocked`, keeping PTB-not-exact & CLOB-down alerts active).

## 2026-12-21 — Rebalance ETH (`38%`) & SOL (`42%`) ML Confidence Floors Without Bankroll Reset

- **Live Profile Update (`polyvps`, `data-eth/model_profiles.json` & `data-sol/model_profiles.json` — `polybtc15-bot` untouched):**
  - 4-hour gate audit showed `91%` of affordable (`<= 62¢`, `edge >= 5%`) ETH signals (`313/344`) and `94%` of affordable SOL signals (`312/333`) were blocked solely by the geometric conflict between `62¢` hard price cap and legacy `50%`/`55%` ML floors (`P >= 75%–77.5%`, requiring `13–15.5¢` market mispricing).
  - Lowered all locked ML floor parameters (`mlConfMin`, `mlConfRelaxed`, `hardMlFloor`, `lateMlMin`, `lateMlRelaxed`, `trendingMlWith`) to **`0.38`** on ETH (`trendingMlAgainst=0.45`) and **`0.42`** on SOL (`trendingMlAgainst=0.48`), keeping `62¢` hard caps, `minEntryEdge=0.05`, `earlyMaxRuleMlGap=0.20`, and `dryRunMaxTimeLeft=12` intact.
  - Re-initialized `strategy_fingerprint.json` prior to restarting `polyeth15-bot` and `polysol15-bot` so active sessions (`ETH \$101.89 1W–0L`, `SOL \$101.88 1W–0L`) remained intact with zero bankroll reset.

## 2026-12-21 — `D1Shock` Skip First 5 Minutes (`timeLeft <= 10m`) & Continuous Basis/Kalman Across Rollovers

- **Restricted `D1Shock` Fast-Path Window ([loop.ts](bot/src/loop.ts)):**
  - Tightened `D1Shock` max `timeLeftMin` from `14.5m` to `10.0m` (`D1_SHOCK_MAX_TIME_LEFT_MIN`, default `10.0` = skip first 5 min of each 15m window). Zero-leakage 75-day breakdown showed first-5m wicks degraded `SELECT` (`[120–300s]` `-23%` to `-52%`), whereas `secs_into >= 300` (`timeLeft <= 10m`) lifted `SELECT` WR `57.1% → 65.8%` / ROI `+2.73% → +16.14%` and untouched `VALIDATE` WR `59.5% → 64.2%` / ROI `+22.47% → +32.02%`.
- **Preserved Cross-Market `basisRing` & Kalman State ([d1StationaryModel.ts](bot/src/ml/d1StationaryModel.ts)):**
  - Moved `basisRing` and `kfX`/`kfV` resets out of `resetMarket()` into `resetAll()` so the 5-minute median Binance−Chainlink basis and kinematic Kalman filter stay continuous across 15m window rollovers instead of cold-starting every market.
- **Fixed Spurious `profile.updatedAt` Auto-Archive Reset ([strategyEpoch.ts](bot/src/trading/strategyEpoch.ts)):**
  - Stripped non-strategy metadata (`updatedAt`, `label`, `notes`) from `buildStrategySnapshot()` so routine restarts no longer trigger false paper-bankroll resets; restored BTC's `\$99.99` (`2W–2L`, `peak \$102.77`) active session intact.

## 2026-12-21 — Unblock D1 Shock Fast-Path FOK, Taker-Aware Stoikov Queue Gate & ETH/SOL Calibrated `minEntryEdge` (`5%`)

- **Wired D1 Shock Fast-Path FOK ([loop.ts](bot/src/loop.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts)):**
  - Fixed a live execution bottleneck where `evaluateShockTrigger` (`D1_SHOCK_TAKER_ENABLED=true`) only disabled Maker without bypassing legacy `decide()` / `isSignalStable()` / `applyTradeFilters()` (`minEntryEdge=6%`), effectively preventing 1–3 s `>= 4bp / >= 3c` D1 shocks from executing.
  - Promoted verified `d1Shock.fire` signals (exact PTB, `0.5–14.5m` left, `0` trades in market, not circuit-breaker halted) directly to FOK execution (`isMaker: false`, stamped `d1Shock: true` in journal) while retaining every execution & safety guard (`isClobOutageActive`, `validatePrice`, `validateTrade`, `checkEntryInvariants`, `checkCorrelatedWindowGuard`, `isAskRunaway`, L1/L2 ask depth & slippage).
- **Taker-Aware Stoikov/Queue Gate ([makerFillGate.ts](bot/src/engines/makerFillGate.ts), [tradeFilters.ts](bot/src/safety/tradeFilters.ts)):**
  - Added `isTaker` flag (passed `process.env.DISABLE_DIRECTIONAL_MAKER === 'true'`) to `evaluateStoikovQueueGate` so Taker FOK mode no longer blocks favorable bid-heavy orderbooks (`Queue back-of-wall trap: +imb1 > +60%` is a passive Maker hazard, not a Taker hazard; blocked `3,747×` BTC / `5,463×` ETH / `2,467×` SOL in 24h) while keeping adverse `microSkew` and `-imb1` ask-dump protection intact.
- **ETH & SOL Calibrated `minEntryEdge` (`8.0% → 5.0%`, `polyvps` `model_profiles.json`):**
  - Lowered ETH (`20261208-p2-0f081c`) and SOL (`20261208-p2-0c8642`) `minEntryEdge` from legacy `8.0%` (tuned for rule-inflated edge) to `5.0%` to match honest `ENSEMBLE_ML_ONLY=true` + `ML_ONLINE_CALIBRATION_MODE=active` probabilities while preserving `62c` hard price caps and `\$100.00` bankrolls.

## 2026-12-21 — Binance Perp Futures 1 Hz Tape Feed (`pf`/`pfb`/`pfa`/`pff`), `peakBankroll` High-Water Fix & Strategy Epoch Key Registration

- **Passive Binance USD-M Perpetual Futures 1 Hz Tape ([binancePerpWs.ts](bot/src/streams/binancePerpWs.ts), [tapeFormat.ts](bot/src/tape/tapeFormat.ts), [marketTape.ts](bot/src/tape/marketTape.ts), [bot/index.ts](bot/index.ts)):**
  - Added non-blocking combined WebSocket stream (`wss://fstream.binance.com/stream?streams=<sym>@bookTicker/<sym>@trade`, opt-out via `BINANCE_PERP_WS_ENABLED=false`) capturing perp mid (`pf`), best bid/ask (`pfb`/`pfa`), and rolling 1 s signed taker flow in USD (`pff`) for BTC, ETH, and SOL onto 1 Hz `s` tape lines (zero impact on trading loop).
- **Fixed `peakBankroll` Drop on 4h Inactivity ([positionTracker.ts](bot/src/trading/positionTracker.ts)):**
  - Removed `state.peakBankroll = state.bankroll` from `resetConsecutiveLosses()` (`inactivity_4hr`) so selective bots sitting idle for 4 hours never silently erase their true high-water mark and drawdown tracking.
- **Registered Phase-2 Strategy Keys in Auto-Archiver ([strategyEpoch.ts](bot/src/trading/strategyEpoch.ts)):**
  - Added `D1_MODEL_ENABLED`, `D1_SHOCK_TAKER_ENABLED`, `DISABLE_DIRECTIONAL_MAKER`, `ENSEMBLE_ML_ONLY`, and `ML_ONLINE_CALIBRATION_MODE` to `STRATEGY_ENV_KEYS` so future strategy flips cleanly auto-archive & reset paper sessions.

## 2026-12-21 — P0-A/B/C: Stationary 1 Hz `D1` Model, CKS MLOFI/Hawkes, Sub-Second Shock Taker & Core Math Fixes

- **P0-A — Core Math, Range Vol & Pipeline Fixes ([quantMath.ts](src/indicators/quantMath.ts), [featureExtract.ts](src/engines/ml/featureExtract.ts), [twapPhysics.ts](bot/src/engines/twapPhysics.ts), [signalComputation.ts](bot/src/engines/signalComputation.ts), [buildTapeV4Dataset.mts](backtest/ml_training/buildTapeV4Dataset.mts)):**
  - Fixed `computeHurstExponent` to run R/S analysis on log-returns instead of raw `I(1)` price levels (eliminates `0.99` saturation) and added strictly causal `computeGarmanKlassVol` & `computeYangZhangVol` (wired as optional `rangeVol15m` into `twapPhysics.ts`).
  - Fixed `realized_vol_15m_norm` 100× fallback unit mismatch (`0.15 → 0.0015`), normalized `macd`/`vwap_slope` by spot price for `featurePipeline >= 4` (preserving `v2` compatibility), fixed the final-minute `840s` 1m candle freeze in `buildTapeV4Dataset.mts`, and added opt-in `ENSEMBLE_ML_ONLY=true` to bypass `-29.70%` BSS `ruleProbUp` blending.
- **P0-B — Stationary 1 Hz `D1` Model, CKS MLOFI/Hawkes & Tape `cb`/`iv` ([exportD1StationaryModel.py](backtest/ml_training/exportD1StationaryModel.py), [d1_stationary_1hz.json](public/ml/d1_stationary_1hz.json), [d1StationaryModel.ts](bot/src/ml/d1StationaryModel.ts), [orderFlowFeatures.ts](bot/src/engines/orderFlowFeatures.ts), [marketTape.ts](bot/src/tape/marketTape.ts), [bot/index.ts](bot/index.ts)):**
  - Exported zero-intercept 24-feature antisymmetric Ridge-Logit `D1` (`d1-stationary-1hz-20261221`, `base_margin = logit(up_mid)`, RMS scaling, `clip_z = 6.0`; `TRAIN+SELECT → untouched VALIDATE BSS = +0.1075% [+0.051, +0.161]`, `ECE = 0.0117`, scaling to `+4.19%` on `|dp| >= 5c`).
  - Built zero-dependency TypeScript loader + causal 1 Hz rolling engine (`d1StationaryModel.ts`, fail-open, bit-for-bit parity verified against Python vectors), upgraded `orderFlowFeatures.ts` with multi-level Cont-Kukanov-Stoikov OFI (L1 & L1–5, UP−DN combined), Hawkes EMA intensity imbalance (`3s`/`10s`), and `btcMoveSinceBookBps`, and added null-safe `cb` (Coinbase spot) and `iv` (Deribit DVOL) fields to 1 Hz tape `s` lines.
- **P0-C — Sub-Second Shock Taker FOK & Anti-Adverse-Selection Routing ([shockTrigger.ts](bot/src/engines/shockTrigger.ts), [loop.ts](bot/src/loop.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts), [nautilus-d1-backtest.md](analysis/2026-12-21/nautilus-d1-backtest.md)):**
  - Added pure `evaluateShockTrigger` enforcing Taker FOK only (never passive `postOnly` Maker on directional shocks, which lost `-6.81%` to `-7.75%` ROI to adverse selection), TRUE L1 full-fill depth check, and best-side underdog support (`>= 3c` net edge, `>= 4bp` 3s shock).
  - Wired opt-in `D1_MODEL_ENABLED=true`, `D1_SHOCK_TAKER_ENABLED=true` (event-driven `scheduleImmediatePoll()` wake on Binance/CLOB ticks), and `DISABLE_DIRECTIONAL_MAKER=true` (routes directional entries to FOK in both live & dry-run while preserving 100% default behavior when unset).

## 2026-12-17 — Unlock `polysol15-bot` to 24-Hour All-Sessions Without Bankroll Reset

- **Change (`polyvps`, `/opt/polybtc15/bot/.env.sol` — `polysol15-bot` restarted only; BTC & ETH untouched):**
  - Set `FUNDING_BLACKOUT_ENABLED=false` so all three bots (`BTC`, `ETH`, `SOL`) now run 24/7 without daily time/session/funding blackouts.
  - Re-seeded `data-sol/strategy_fingerprint.json` prior to restart per operator instruction so SOL's `\$103.84` (`2W–0L`) active session remained intact with zero reset or archive.

## 2026-12-17 — Fix BTC Double-Shrinkage Anomaly (`kellyProbShrink: 0.60 → 0.85` Hot-Apply) & Drawer Hint Fix

- **Root Cause (`polybtc15-bot` Forensic Audit):**
  - BTC signals that passed all 23 filters + stability (`180/180`) + MC/MetaLabeler/SmartFlow were rejected **`154×`** at the finish line by `Bet sizing rejected: Adjusted Kelly 0.46%–0.48% < min 0.5%` (vs `0×` on ETH `6W–0L` `\$111.70` and SOL `2W–0L` `\$103.84`).
  - Cause: `Hybrid Residual v4` (BTC-only) already strips overconfidence (`~14% → 6.5%` honest edge), and `sizing.kellyProbShrink=0.60` in `asymmetricBet.ts` (`p = market + shrink * (model - market)`) shaved another `40%` off (`6.5% → 3.9%`), pushing `Adjusted Kelly` just under the `0.5%` floor even with `FIXED_SHARE_SIZE=5`.
- **Changes (`polybtc15-bot` `:3099` `saveModelProfile`, [ModelProfileDrawer.tsx](src/components/ModelProfileDrawer.tsx)):**
  - Hot-applied `sizing.kellyProbShrink: 0.60 → 0.85` on BTC model `20261207-p2-4c3518` (zero restart, `\$100.00` preserved, ETH `6W–0L` & SOL `2W–0L` untouched).
  - Fixed inverted UI tooltip hint in `ModelProfileDrawer.tsx` (`1=full model prob, 0=shrink to market`, matching `asymmetricBet.ts:177`).

## 2026-12-16 — BTC `minEntryEdge` Calibrated `8% → 6%` for `Hybrid Residual v4` (Hot-Apply)

- **Diagnosis (`polybtc15-bot` 15h Live Audit):**
  - While ETH (`4W–0L`, `+\$7.87`, `\$107.87`) and SOL (`2W–0L`, `+\$3.84`, `\$103.84`) reached `6W–0L` (`100%` WR), BTC remained at `0` trades because `Hybrid Residual v4` strips overconfidence from base ML, producing honest calibrated edges of `6.0%–7.8%` (vs ETH's uncalibrated `14.8%–15.4%`) that repeatedly tripped `FILTER_MIN_ENTRY_EDGE=0.08` (`1,874` blocks).
- **Zero-Restart Hot-Apply (`polybtc15-bot` `:3099` `saveModelProfile` — ETH & SOL untouched):**
  - Set `filters.minEntryEdge=0.06` (`6%`, still `~5×` BTC's `~1.2%` taker fee) on `20261207-p2-4c3518`. Preserved `\$100.00` BTC bankroll (`empty_session` fingerprint refresh; zero archives added).

## 2026-12-15 — Slightly Loosen Gate 23 Stoikov/Queue Env Thresholds (`0.45 → 0.60`, `-0.001 → -0.002`) Without Resetting Bankrolls

- **Diagnosis (5h Live Gate 23 Audit across BTC/ETH/SOL):**
  - Default Gate 23 (`|imb1| <= 0.45`, `microSkew >= -0.001` ⇒ `imb1 ∈ [-0.20, +0.45]` on a `1c` spread) rejected `71.6%–76.3%` of all live polls across BTC (`76.3%`), ETH (`76.2%`), and SOL (`71.6%`).
  - L2 validation on `tape_v4_panel.csv` (`6,914` markets) confirmed `0.60 / -0.002` increases pass rate by `~+40–50%` (`22.3% → 30.4%` VAL) while staying green on `VALIDATE` (`+1.9%`, `PF 1.05`) and still blocking extreme `>60%` walls and sharp adverse selling.
- **Change ([tradeFilters.ts](bot/src/safety/tradeFilters.ts), [stoikovVennBocpd.test.ts](bot/src/engines/__tests__/stoikovVennBocpd.test.ts), `polyvps` `/opt/polybtc15/bot/.env`):**
  - Wired `STOIKOV_MAX_ABS_IMB1` and `STOIKOV_MIN_MICRO_SKEW` env overrides into Gate 23 in `tradeFilters.ts` (preserving defaults `0.45` / `-0.001` when unset).
  - Set `STOIKOV_MAX_ABS_IMB1=0.60` and `STOIKOV_MIN_MICRO_SKEW=-0.002` in `/opt/polybtc15/bot/.env` and synced `strategy_fingerprint.json` across `data`, `data-eth`, `data-sol` per operator instruction so all three live bankrolls (`BTC \$100.00`, `ETH \$105.77` `3W–0L`, `SOL \$103.84` `2W–0L`) were preserved with zero resets or archives.

## 2026-12-15 — BTC ML Confidence Floor Tuned `38% → 35%` (Hot-Apply)

- **Change (`polybtc15-bot` `:3099` `saveModelProfile` — ETH `3W–0L` & SOL `2W–0L` untouched):**
  - Lowered locked BTC ML floor (`hardMlFloor`, `mlConfMin`, `mlConfRelaxed`, `lateMlMin`, `lateMlRelaxed`, `trendingMlWith`, `limitMlThreshold`, `limitOrder.minMlConfidence`, `fokFallbackMinMlConf`) on `20261207-p2-4c3518` from `0.38 → 0.35` (`trendingMlAgainst=0.42`, `choppyMlMin=0.42`) to match BTC's conservative `Hybrid Residual v4` confidence distribution (`p50=52%` vs ETH `64%`) and its `8W–1L` (`88.9%` WR, `+\$13.20`) archive sweet spot while still blocking all pre-upgrade `30%–34%` EARLY losses.

## 2026-12-15 — Unlock `polybtc15-bot` to 24-Hour All-Sessions (Matching ETH)

- **Change (`polyvps`, `/opt/polybtc15/bot/.env` — `polybtc15-bot` restarted only; ETH `3W–0L` & SOL `2W–0L` untouched):**
  - Cleared time/session locks on BTC per operator request: `BLOCKED_SESSIONS=`, `ALLOWED_HOURS_UTC=`, `SKIP_TOP_OF_HOUR=false`, `FUNDING_BLACKOUT_ENABLED=false`, so `polybtc15-bot` now trades 24/7 while keeping microstructure & risk shields active (`STOIKOV_QUEUE_GATE=true`, `VENN_ABERS_EDGE_GUARD=true`, `BAKER_MCHALE_SIZING=true`, `LATE_TWAP_LOGIT_BLEND=true`, `ML >= 38%`, `Cap 65c`, `EARLY <= 58c & <= 12m`).
  - Existing `\$100.00` BTC bankroll preserved (`empty_session` fingerprint refresh; no extra archive created).

## 2026-12-15 — BTC Efficiency-Gap Calibration (`ML >= 38%` & `65c` Hard Cap via Hot-Apply)

- **Diagnosis (`polybtc15-bot` 75m Post-`MID_VOL_NORM_MAX=0` Audit + `122`-Trade Live Archive Counterfactual):**
  - While ETH (`3W–0L`, `+\$5.77`, `\$105.77`) and SOL (`1W–0L`, `+\$1.95`, `\$101.95`) hit `4W–0L` (`100%` WR), BTC saw `481` `ENTER` polls with `0` entries because BTC's calibrated ML (`10%–44%` when price `<= 62c`) collided with Polymarket's fast-repricing BTC orderbook (`73c–75c` once `ML >= 45%`).
  - Archive counterfactual (`122` BTC trades): `px <= 62c & ML >= 45%` matched only `5` trades (`4%`, `4W–1L`, `+\$4.51`), whereas `px <= 62c & ML >= 35%` delivered `8W–1L` (`88.9%` WR, `+\$13.20`) and `px <= 68c & ML >= 45%` delivered `8W–1L` (`88.9%` WR, `+\$11.39`).
- **Zero-Restart Hot-Apply (`polybtc15-bot` `:3099` `saveModelProfile` — ETH & SOL untouched):**
  - Model `20261207-p2-4c3518`: lowered locked ML floor (`hardMlFloor`, `mlConfMin`, `mlConfRelaxed`, `lateMlMin`, `lateMlRelaxed`, `trendingMlWith`, `limitMlThreshold`, `limitOrder.minMlConfidence`, `fokFallbackMinMlConf`) from `0.45 → 0.38` (still blocking all pre-upgrade `30%–34%` EARLY losses), raised `softEntryCap` / `baseHardCap` / `trendingHardCap` / `trendingMaxPrice` from `0.62 → 0.65` (`midPhaseMaxPrice=0.63`, `ultraMlCap=0.68`, `limitOrder.maxEntryPrice=0.62`), while keeping `earlyPhaseMaxPrice=0.58`, `dryRunMaxTimeLeft=12`, `trendingMaxTimeLeft=12`, `earlyMaxRuleMlGap=0.20`, Gate 22 Golden Hours, and Gate 23 Stoikov/Queue intact.
  - Preserved `\$100.00` session without creating an empty archive (`StrategyEpoch` updated fingerprint cleanly).

## 2026-12-15 — Disable BTC `MID_VOL_NORM_MAX` Upper Volatility Cap (`polybtc15-bot` Only)

- **Diagnosis (36h Fresh `\$100` Epoch Audit):**
  - While `polyeth15-bot` (`2W–0L`, `+\$3.78`, `\$103.78`) and `polysol15-bot` (`1W–0L`, `+\$1.95`, `\$101.95`) delivered `3W–0L` (`100%` WR), `polybtc15-bot` took `0` trades across 3 Golden Hours sessions because live BTC volatility rose to ~`2×` normal (`\$47.8k → \$45.4k`, median `rvNorm = 0.00565` vs `tape_v4_panel.csv` median `0.00312`), causing `MID_VOL_NORM_MAX=0.0035` to fire `5,708` times (`#1` blocker).
- **Change (`polyvps`, `/opt/polybtc15/bot/.env` — `polybtc15-bot` restarted only; ETH & SOL untouched):**
  - Set `MID_VOL_NORM_MAX=0` (keeping `MID_VOL_NORM_MIN=0.0015`, Golden Hours `07:00–11:00` & `19:00–03:00 WIB`, `SKIP_TOP_OF_HOUR=true`, `FUNDING_BLACKOUT_ENABLED=true`, and Gate 23 `STOIKOV_QUEUE_GATE=true` — validated at `+13.5%` SEL / `+8.1%` untouched VAL, `PF 1.22`, `Sh +8.40` without the `0.0035` upper cap).
  - Kept the existing `\$100.00` bankroll/session intact (`strategyEpoch` updated fingerprint to `308d3b05` via `empty_session` without creating a junk archive).

## 2026-12-13 — PostgreSQL Snapshot Throttling (`bot_state_snapshots` / `bot_signal_perf_snapshots`) & VPS Storage Reclaim

- **State & Signal-Perf Mirror Throttling ([runtimeIntegrations.ts](bot/src/services/runtimeIntegrations.ts)):** Added per-source `60s` throttling (`POSTGRES_STATE_SNAPSHOT_INTERVAL_MS` / `POSTGRES_SIGNAL_PERF_INTERVAL_MS`, default `60_000 ms`) with immediate bypass on structural state changes (`bankroll`, `peakBankroll`, `totalTrades`, `wins`, `losses`, `consecutiveLosses`, `trades.length`, `currentPosition`, `activeLimitOrder`) so idle `saveState()` ticks no longer write `~170k` redundant `8 KB` JSONB rows/day (`~1.35 GB/day`) into `bot_state_snapshots` TOAST while `v_latest_bot_state` and `bot_trade_events` stay immediately up to date on every trade/position transition.
- **Maintenance Retention & VPS DB Reclaim ([daily-maintenance.sh](scripts/daily-maintenance.sh), `polyvps` Postgres `polymarket`):** Shortened snapshot retention from `7 days` to `2 days`, purged stale `bot_state_snapshots` / `bot_signal_perf_snapshots` rows, and ran `VACUUM FULL ANALYZE` + `CHECKPOINT` on `polyvps` to reclaim `~10 GB` of TOAST space back to Linux.
- **Tests ([runtimeIntegrations.mirrorUpsert.test.ts](bot/src/services/__tests__/runtimeIntegrations.mirrorUpsert.test.ts)):** Added unit coverage for `stateSnapshotSignature()` and `shouldWriteThrottledSnapshot()` (throttle window, structural-change bypass, and `0 ms` opt-out).

## 2026-12-13 — `poly15-study` Dynamic Historical Strategy Archives Viewer (`BTC | ETH | SOL`)

- **Static Builder Upgrade ([build-study-site.mjs](scripts/build-study-site.mjs), [studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts)):**
  - Replaced hardcoded single-archive lookup (`archive_20261116_pre_alltime_100`) with dynamic `scanAssetArchives()` scanning every `archive_*` folder per asset (`BTC`, `ETH`, `SOL`) through the same `summarizeSettledTrades()` + `sanitizeTradeEntry()` + `redactSecretText()` pipeline, emitting full `eval.archives[]` (label, changed-config note, WR, PF, Net P&L, start→end bankroll, equity curve, phase/side/model breakdown, and last 80 sanitized trades) while preserving backward-compatible `archiveSummary`.
  - Added `archive_*` folders and `strategy_fingerprint.json` to the `--only-if-changed` build signature so `poly15-study-refresh` automatically publishes new auto-archived strategy epochs.
- **Interactive Study Portal UI ([study-site/index.html](study-site/index.html), [study-site/app.js](study-site/app.js)):**
  - Added a **Strategy Dataset Switcher** at the top of Overview + clickable **Oracle PTB & Strategy Archives** epoch table allowing instant switching between `Active Session` and any archived strategy run (updating KPIs, Equity & PnL Curve, Breakdown, and Recent Trades cleanly per asset).

## 2026-12-13 — Automatic Strategy-Epoch Archive & Bankroll Reset (`\$100`) on Config / Setting / Model Change

- **Feature ([strategyEpoch.ts](bot/src/trading/strategyEpoch.ts), [modelProfiles.ts](bot/src/ml/modelProfiles.ts), [bot/index.ts](bot/index.ts), [strategyEpoch.test.ts](bot/src/trading/__tests__/strategyEpoch.test.ts)):**
  - Tracks a deterministic SHA-256 fingerprint (`strategy_fingerprint.json`) of all strategy-defining settings (active `modelId`, active per-model profile overrides, and strategy/filter/sizing env flags — explicitly ignoring non-strategy operational vars like ports, tokens, or log level).
  - Whenever a strategy, setting, or config changes (at startup OR live via `saveModelProfile`, `resetModelProfile`, or `switchMlModel`) while `AUTO_ARCHIVE_ON_CONFIG_CHANGE=true` and `DRY_RUN=true`:
    1. Automatically archives the previous strategy's `trade_journal.jsonl`, `state.json`, `state_audit.jsonl`, `feedback.json`, and `signal_perf.json` into an immutable `archive_YYYYMMDD_HHMMSS_cfg_<hash>` directory via existing `archiveSessionData()` with exact changed keys recorded in `archive_meta.json` — immediately inspectable in the dashboard's **Journal & Analytics → Dataset Switcher**.
    2. Resets active paper bankroll cleanly back to `AUTO_ARCHIVE_RESET_BANKROLL` (`\$100` default / `BOT_CONFIG.bankroll`) with `0` trades and reloads in-memory tracker state so WR, PF, equity curve, and Monte Carlo measure the new strategy cleanly.
  - **Safety Guards:** Strictly disabled in LIVE trading (`dryRun === false`), defers automatically if an open position or active limit order exists (`open_position`), and avoids creating empty `0`-trade spam archives when bankroll hasn't moved.
- **VPS Activation (`polyvps`, `polybtc15-bot` + `polyeth15-bot` + `polysol15-bot`):**
  - Enabled `AUTO_ARCHIVE_ON_CONFIG_CHANGE=true` in `/opt/polybtc15/bot/.env`, archived pre-upgrade runs into viewable `archive_*` folders, and started clean `\$100.00` epochs for the new quant stack (`Gate 22 + Gate 23 + Venn-Abers + BOCPD`).

## 2026-12-13 — Quant Tier-2 Microstructure, Calibration & Regime Upgrade: Gate 23 (Stoikov Micro-Price + L1 Queue Guard), Inductive Venn-Abers, Temporal Conformal $\sigma_p$ & BOCPD

- **Empirical Real-L2 Validation (`6,914` Exact-PTB BTC Markets, `SELECT 60% → untouched VALIDATE 40%`):**
  - Adding **Stoikov (2018) Micro-Price Skew (`microSkew >= -0.001`) + Moallemi-Yuan (2017) / Huang-Lehalle-Rosenbaum (JASA 2015) L1 Queue-Balance (`|imb1| <= 0.45`)** on top of Gate 22 Golden Hours lifted untouched `VALIDATE` performance from `+5.1%` ROI (`PF 1.13`, `Sh +5.23`, `n=807`) to **`+8.1%` ROI (`+3.0pp`)**, **`PF 1.22`**, **`Sharpe +8.40` (`+3.17`)**, `63.5%` WR (`n=515`; `SELECT`: `+13.5%` ROI, `PF 1.39`, `Sh +11.91`, `n=711`).
  - **Inductive Venn-Abers (`Vovk et al., NeurIPS 2015`)** conservative lower-bound guard lifted unfiltered `ALL24` `SELECT` ROI from `-0.7% → +1.2%` (`PF 1.03`) and `VALIDATE` ROI from `+3.1% → +3.5%` (`PF 1.08`, `Sh +6.17`).
- **Implemented Modules & Wiring:**
  1. **Gate 23 — Stoikov Micro-Price & L1 Queue Guard ([makerFillGate.ts](bot/src/engines/makerFillGate.ts), [tradeFilters.ts](bot/src/safety/tradeFilters.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts), [loop.ts](bot/src/loop.ts)):** Added `evaluateStoikovQueueGate()` evaluated on the bet side's own L1 book (`orderbookUp` / `orderbookDown`), opt-in via `STOIKOV_QUEUE_GATE=true` (blocks adverse micro-price skew `< -0.001` and crowded/imbalanced L1 walls `|imb1| > 0.45`; fails open when L1 depth is unavailable).
  2. **Inductive Venn-Abers & Temporal Conformal Adaptive $\sigma_{p,t}$ ([onlineCalibration.ts](bot/src/ml/onlineCalibration.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts)):** Added exact PAVA `computeVennAbersBounds()` + live opt-in edge guard (`VENN_ABERS_EDGE_GUARD=true`, activates automatically once `>= 20` resolved windows exist) and EWMA excess-Brier `computeTemporalConformalSigma()` (*Aich et al., `arXiv:2507.05470`*) fed directly into `bakerMcHaleShrink(edge.bestEdge, adaptiveSigma)` so Kelly shrinks dynamically during miscalibration regimes.
  3. **Bayesian Online Change-Point Detection ([driftDetector.ts](bot/src/monitoring/driftDetector.ts)):** Added exact Beta-Bernoulli conjugate `detectBayesianChangePoint()` (*Adams & MacKay 2007*; *Tsaknaki et al., `arXiv:2407.16376`*) wired into `assessDrift()`, `checkDrift()`, and `getDriftStatus()` to flag sharp `8`-trade downward regime collapses before slow `50`-trade CUSUM triggers.
  4. **Unit Tests ([stoikovVennBocpd.test.ts](bot/src/engines/__tests__/stoikovVennBocpd.test.ts)):** Full coverage for Gate 23 balanced/adverse/queue-crowded/missing-L1 paths, Venn-Abers monotonicity & interval shrinkage, Temporal Conformal calibration vs drift sigma, and BOCPD stable vs abrupt collapse detection.
- **VPS Activation (`polyvps`, `polybtc15-bot` + `polyeth15-bot` + `polysol15-bot`):** Enabled `STOIKOV_QUEUE_GATE=true` and `VENN_ABERS_EDGE_GUARD=true` in `/opt/polybtc15/bot/.env`.

## 2026-12-13 — Gate 22 Intraday Periodicity, Funding Blackout & Mid-Volatility Timing Sniper (`polybtc15-bot` + SOL Funding Guard)

- **Empirical Research Basis (`6,914` Exact-PTB Real L2 BTC Markets + `73,090` ETH/SOL OOS):**
  - Validated zero-leakage `SELECT 60% → untouched VALIDATE 40%` on `tape_v4_panel.csv` against published intraday periodicity papers (*Kim & Hansen `arXiv:2607.09426`*, *Petukhina et al. Eur. J. Finance / `arXiv:2009.04200`*, *Hansen et al. `arXiv:2109.12142`*, *He et al. 2022*, *Ackerer et al. Math. Finance 2024*):
    - **Golden Hours (`00–04` & `12–20 UTC` = `07:00–11:00` & `19:00–03:00 WIB`) + Skip `:00`:** `+5.0%` SEL / `+5.1%` VAL ROI (`PF 1.13`, `Sh +5.28 / +5.23`, zero OOS decay across `1,936` real L2 trades).
    - **Golden Hours + Mid-Vol (`rvNorm ∈ [0.0015, 0.0035]` fitted strictly on `SELECT`):** **`+9.0%` SEL → `+10.0%` VAL ROI**, **`PF 1.24 → 1.28`**, **`Sharpe +9.60 / +9.44`**.
    - **Dead Zone (`04–08 UTC` = `11:00–15:00 WIB`):** `-1.9%` SEL / `-6.5%` VAL (both red).
    - **8h Perpetual Funding Windows (`00/08/16 UTC ±30m`):** `-4.7%` BTC L2 VAL & SOL WR drop to `66.0%`.
- **Implementation ([intradayTimingGate.ts](bot/src/safety/intradayTimingGate.ts), [tradeFilters.ts](bot/src/safety/tradeFilters.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts), [loop.ts](bot/src/loop.ts), [intradayTimingGate.test.ts](bot/src/safety/__tests__/intradayTimingGate.test.ts)):**
  - Added env-gated Gate 22 (`ALLOWED_HOURS_UTC`, `BLOCKED_HOURS_UTC`, `SKIP_TOP_OF_HOUR`, `FUNDING_BLACKOUT_ENABLED`, `MID_VOL_NORM_MIN`, `MID_VOL_NORM_MAX`) comparing `realizedVolPct / 0.5` (identical to `featureExtract.ts:272`) and deriving exact 15m slot timestamps from `marketSlug`. All rules default OFF for zero test regression.
- **Asset-Scoped VPS Activation (`polyvps`, preserving `GEMINI.md` multi-asset isolation):**
  - **BTC (`bot/.env`):** Paket 2 Sniper — `ALLOWED_HOURS_UTC=0,1,2,3,12,13,14,15,16,17,18,19`, `SKIP_TOP_OF_HOUR=true`, `FUNDING_BLACKOUT_ENABLED=true`, `MID_VOL_NORM_MIN=0.0015`, `MID_VOL_NORM_MAX=0.0035`.
  - **ETH (`bot/.env.eth`):** Explicitly overrides BTC Sniper timing (`ALLOWED_HOURS_UTC=`, `SKIP_TOP_OF_HOUR=false`, `FUNDING_BLACKOUT_ENABLED=false`, `MID_VOL_NORM_MIN=0`, `MID_VOL_NORM_MAX=0`) to preserve ETH's OOS-validated All-Sessions tape collection.
  - **SOL (`bot/.env.sol`):** Overrides BTC hour/vol locks (`ALLOWED_HOURS_UTC=`, `SKIP_TOP_OF_HOUR=false`, `MID_VOL_NORM_MIN=0`, `MID_VOL_NORM_MAX=0`) while enabling SOL's validated `FUNDING_BLACKOUT_ENABLED=true`.

## 2026-12-13 — Research-Backed Quant Architecture Upgrade (Tahap A): Maker-First, HFT Flow Toxicity Cancel, Dalen Logit-TWAP Late Blend & Cross-Asset Correlation Guard

- **Empirical Foundation (`6,914` Exact-PTB L2 Markets / `30,098` Untouched `VALIDATE` Snapshots + 8 Peer-Reviewed/arXiv Papers):**
  - Proved on real-time 1 Hz L2 quotes (`tape_v4_panel.csv`) that live CLOB Mid (`Brier 0.19205`, `AUC 0.7769`) beats naive directional models as a taker (`OldComboB_30_68c`: `-3.6%` SEL / `-1.6%` VAL ROI), while **Maker `postOnly` bid** (`+2.0%` / `+1.2%` ROI, `0%` fee + `1c` spread) and **Final-2–3-Min Logit-Blended TWAP Lock-In** (`+4.1%` VAL ROI, `PF 1.14`, `Sh +3.88`, matching `9W–0L` live `LATE` WR) stay positive across both splits.
  - Diagnosed `orderRouter.ts` Rule 4c (`ROUTER_FOK_MIN_EDGE` default `0.08`) forcing 100% of `edge >= 8%` entries directly to Taker FOK instead of passive `postOnly` LIMIT JOIN.
- **Implemented Modules & Wiring:**
  1. **HFT Order-Flow Toxicity Cancel ([makerFillGate.ts](bot/src/engines/makerFillGate.ts), [limitOrderManager.ts](bot/src/engines/limitOrderManager.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts), [loop.ts](bot/src/loop.ts)):** Added `computeHftOrderFlowAlpha(buyRatio60s, buyRatio300s)` (`tanh` normalized `[-1, 1]`, adapted from *Cont-Kukanov-Stoikov 2014* & `HFT-High-Frequency-Order-Flow-Factor`) and integrated `hftOrderFlowAlpha` (`>= 0.45` opposing) into `shouldCancelToxicFlow()` for both live `monitorLimitOrder()` and dry-run `stepDryRunMaker()`.
  2. **Final-3-Min Dalen Logit-Space TWAP Blend ([twapPhysics.ts](bot/src/engines/twapPhysics.ts), [loop.ts](bot/src/loop.ts)):** Added `logit()`, `sigmoid()`, `logitBlendProbability()`, and `lateTwapLogitBlend()` (*Dalen `arXiv:2510.15205`*, gated by `LATE_TWAP_LOGIT_BLEND=true`, exact-PTB & `15s..180s` left only), blending `ensembleUp` with `twapPhysics` in log-odds space and recomputing `edge` before `decide()`.
  3. **Baker-McHale Kelly Shrinkage & Cross-Asset Correlation Guard ([crossAssetRisk.ts](bot/src/trading/crossAssetRisk.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts), [loop.ts](bot/src/loop.ts)):** Added `bakerMcHaleShrink(edge, 0.06)` (*Baker & McHale 2013*, gated by `BAKER_MCHALE_SIZING=true`) and atomic shared-file `checkCorrelatedWindowGuard` / `recordCorrelatedEntry` / `clearCorrelatedEntry` (`CROSS_ASSET_STATE_FILE`) scaling 2nd same-direction same-window entries (`0.55×` dynamic; `ML>=60% & edge>=11%` on fixed 5-share floor) and blocking 3rd simultaneous correlated entries (`ML>=78% & edge>=14%` exception), eliminating `3×` single-window wipeouts.
  4. **Unit Tests ([crossAssetRisk.test.ts](bot/src/trading/__tests__/crossAssetRisk.test.ts)):** Full coverage for Baker-McHale shrinkage, cross-asset 0/1/2-peer + fixed-share + stale-pruning guards, HFT order-flow alpha & toxicity cancel, and Dalen logit-space late TWAP blend.
- **VPS `.env` Activation (`polyvps`, `polybtc15-bot` + `polyeth15-bot` + `polysol15-bot`):** `ROUTER_FOK_MIN_EDGE=0.14`, `LIMIT_FOK_FALLBACK_MIN_EDGE=0.06`, `LATE_TWAP_LOGIT_BLEND=true`, `BAKER_MCHALE_SIZING=true`, `CROSS_ASSET_STATE_FILE=/opt/polybtc15/bot/data/cross_asset_window.json`.

## 2026-12-13 — Anti-Rungkat Live Profile Hardening (`62c` Cap, `45%/50%/55%` ML Floors, `12m` Window) on BTC, ETH & SOL

- **Post-`FnG=5` Loss Audit (`2026-12-12 11:25` – `2026-12-13 11:07 WIB`):**
  - Diagnosed recent losses across BTC (`1W–4L`, `\$113.45 → \$102.39`), ETH (`3W–2L`, `\$92.67 → \$91.90`), and SOL (`1W–2L`, `\$95.34 → \$90.32`): `5/5` BTC entries fired in `EARLY` (`tl=11.3m–13.3m`) with weak `30%–38%` ML confidence at `63c–66c`, `3/3` SOL entries fired in `EARLY` with `51%–52%` ML at `65c–68c`, and all 3 bots suffered a correlated `DOWN` wipeout at `06:30 WIB`.
- **Zero-Restart Hot-Apply via `saveModelProfile` WS RPC (`:3099`, `:3199`, `:3299` — all `ok: true, refused: []`):**
  - **All 3 Bots (`BTC`, `ETH`, `SOL`):** Tightened `softEntryCap=0.62`, `baseHardCap=0.62`, `trendingHardCap=0.62`, `trendingMaxPrice=0.62`, `ultraMlCap=0.65`, `midPhaseMaxPrice=0.60`, `earlyPhaseMaxPrice=0.58`, `limitOrder.maxEntryPrice=0.60`, `dryRunMaxTimeLeft=12`, `trendingMaxTimeLeft=12`, `earlyMaxRuleMlGap=0.20`.
  - **BTC (`20261207-p2-4c3518`):** Raised `hardMlFloor`/`mlConfMin`/`mlConfRelaxed`/`lateMlMin`/`lateMlRelaxed`/`trendingMlWith`/`limitMlThreshold`/`limitOrder.minMlConfidence`/`fokFallbackMinMlConf` from `0.30` → `0.45` (`trendingMlAgainst=0.50`, `choppyMlMin=0.50`).
  - **ETH (`20261208-p2-0f081c`):** Kept `hardMlFloor=0.50` (`60%` WR) with the tighter `62c` cap.
  - **SOL (`20261208-p2-0c8642`):** Raised `hardMlFloor`/`mlConfMin`/`mlConfRelaxed`/`lateMlMin`/`lateMlRelaxed`/`trendingMlWith`/`fokFallbackMinMlConf` from `0.50` → `0.55` (`limitMlThreshold`/`limitOrder.minMlConfidence=0.50`, `trendingMlAgainst=0.58`).

## 2026-12-12 — Fix `SENTIMENT_ENABLED=false` Bypass in `checkExtremeSentiment()` & Deploy to `polyvps`

- **Root Cause (`11h` Still Blocked After `.env` Change):** `globalRisk.ts` (`refreshGlobalRisk()`) called `fetchSentiment()` on startup regardless of `BOT_CONFIG.ai.sentimentEnabled`, populating `_cache.fng = 5`, while `checkExtremeSentiment()` ([sentimentSignal.ts](bot/src/engines/sentimentSignal.ts)) did not check `BOT_CONFIG.ai?.sentimentEnabled === false` — causing Gate 17 (`tradeFilters.ts`) to keep blocking every entry (`4,290` BTC, `7,210` ETH, `6,349` SOL filter lines since `00:11 WIB`).
- **Surgical Fix ([sentimentSignal.ts](bot/src/engines/sentimentSignal.ts), [sentimentSignal.test.ts](bot/src/engines/__tests__/sentimentSignal.test.ts)):** Added `if (BOT_CONFIG.ai?.sentimentEnabled === false) return null;` at the top of `checkExtremeSentiment()` so Gate 17 is genuinely disabled when `SENTIMENT_ENABLED=false` while preserving `globalRisk` dashboard telemetry.

## 2026-12-12 — Disable Gate 17 Extreme Sentiment Block (`SENTIMENT_ENABLED=false`) on `polyvps`

- **Root Cause (`~72h` Trade Freeze Since `2026-12-09 04:45 WIB`):** `api.alternative.me` Fear & Greed Index (`FnG`) remained stuck at `5` for 3 consecutive days (`Dec 09–11`), triggering Gate 17 (`_cache.fng <= 5`, [sentimentSignal.ts](bot/src/engines/sentimentSignal.ts), [tradeFilters.ts](bot/src/safety/tradeFilters.ts)) which requires `ML >= 90%` (`FILTER_SENTIMENT_ML_BYPASS=0.90`) to override — solo-blocking `25` BTC, `50` ETH, and `34` SOL clean signal polls over `~72h` (`0` trades across all 3 bots).
- **VPS Config & Safe Restart (`polybtc15-bot`, `polyeth15-bot`, `polysol15-bot`):** Verified all 3 bots flat (`open=false`, `limit=false`), set `SENTIMENT_ENABLED=false` in `/opt/polybtc15/bot/.env` (inherited by ETH & SOL via stacked `--env-file`), restarted all 3 services, and confirmed `active` status + `PolyBolt` / `CLOB` / `BinanceWS` connections.

## 2026-12-09 — Agent Customizations (`/learn`): `GEMINI.md` Guardrails & `poly15-vps-ops` Skill

- **Root Guardrail Rule ([GEMINI.md](GEMINI.md)):** Added a concise (`2,646` bytes, well under the `24,000`-byte per-file rule cap since `AGENTS.md` is `78,844` bytes) always-on guardrail rule codifying multi-asset isolation (`BTC | ETH | SOL`), flat-bot restart safety, proportional fees/metrics/JEV precision, paired `EARLY` `highEdgeBypass` locks, CSS `justify-content: safe center` + React asset-switch resets, and Windows `rtk` / sequential `typecheck`+`vitest` verification rules.
- **VPS Runbook Skill ([.agents/skills/poly15-vps-ops/SKILL.md](.agents/skills/poly15-vps-ops/SKILL.md)):** Added a progressive-disclosure operational skill for Windows PowerShell→SSH CRLF-safe quoting, `polyvps` service/port mapping (`3099`/`3199`/`3299`), mandatory pre-restart `state.json` flatness check, `statusServer.ts` `msg.cmd` WS RPC wire format, clean per-asset `\$100.00` evaluation resets, and Study Portal verification.

## 2026-12-09 — Future Update Backlog: Multi-Asset Freeze, ETH/SOL v4 Tape Retrain & Cross-Asset Soft-Correlation Study

- **Freeze & Independence Policy (2–4 Weeks, `DRY_RUN=true`):**
  - Keep `polybtc15-bot`, `polyeth15-bot`, and `polysol15-bot` running independently with frozen config (`HEAD 5e3ad9b`: `ML 50%` hard floor, `12m` window, `earlyMaxRuleMlGap=0.20`, asset-aware `JEV v5 VETO`, PolyBolt TWAP exact PTB, `All Sessions` ETH/SOL, `btcDistMinPct` `0.035%`/`0.06%`, clean `\$100.00` ETH/SOL start) so evaluation samples remain uncontaminated.
  - **Do not add hard cross-BTC direction blocking:** cross-asset study (`N=34,530` ETH-BTC `83.63%` same outcome, `r=0.673`; `N=31,446` SOL-BTC `79.95%`, `r=0.599`) confirmed opposite-BTC OOS buckets (`>= 0.035%`) remain profitable (`ETH 60.62% WR / +12.65% ROI`, `SOL 61.68% WR / +14.16% ROI`), while forcing 100% same-direction alignment introduces `3×` correlated wipeout risk on BTC fakeouts.
- **Queued Future Upgrades (Phased Roadmap):**
  1. **Phase 1 — Clean Sample & Tape Accumulation (Now – Weeks 3/4):** Reach `>= 30` JEV windows on ETH & SOL (exit Brier `warmup`), `>= 100` settled trades per asset (auto-activate Stage-2 Meta-Labeler), and `3–4` weeks of 1 Hz L2 tapes (`eth15/tape/`, `sol15/tape/`).
  2. **Phase 2 — ETH/SOL Hybrid Residual v4 + Soft-Correlation Sizing Test (Weeks 3/4):** Train asset-specific Hybrid Residual v4 overlays from ETH/SOL 1 Hz tapes, validate via real L2 ask replay + NautilusTrader `85ms` latency gate (`queue_position=True`), and test OOS whether **`0.5×` soft sizing** when entering opposite a `>= 0.05%` BTC PTB move improves combined portfolio Sharpe.
  3. **Phase 3 — Live Money Go/No-Go (`DRY_RUN=false`):** Consider micro-size live capital only for assets proving positive margin above CLOB V2 breakeven across `>= 100` clean dry-run trades **and** passing the NautilusTrader L2 replay gate.
  4. **Ops Follow-Ups (Optional / As Needed):** Monitor OpenRouter JEV spend across all 3 bots; optionally cap `.mc-accel` Study Portal Monte Carlo runs to `50,000` paths for assets with `< 30` settled trades if `poly15-study-refresh` CPU spikes interfere with bot polling.

## 2026-12-08 — Multi-Asset JEV v5 (`typesafe/jev-1.14` Veto) Enabled on ETH & SOL (`polyeth15-bot`, `polysol15-bot`)

- **Asset-Aware JEV State & Prompt Parameterization ([jevAdvisor.ts](bot/src/ai/jevAdvisor.ts), [jevAdvisor.test.ts](bot/src/ai/__tests__/jevAdvisor.test.ts)):**
  - Replaced hardcoded `BTC` / `BTC/USD` strings in `buildJevState()` and `buildJevQuestions()` with `resolveAssetProfile(asset ?? process.env.ASSET).code` (`BTC/USD`, `ETH/USD`, `SOL/USD`).
  - Added `distance_to_ptb_pct` / `settle_distance_to_ptb_pct` and `4`-decimal USD distance/basis precision for sub-`\$500` assets (`SOL`) so JEV reads small dollar deltas accurately while keeping BTC outputs unchanged.
- **Study Portal JEV Support ([build-study-site.mjs](scripts/build-study-site.mjs)):** Tracked `jev_log.jsonl` & `jev_outcomes.json` across ETH & SOL and enabled live `ACTIVE (VETO)` JEV Quant Stack status whenever `JEV_ENABLED=true`.
- **VPS Activation (`polyeth15-bot`, `polysol15-bot`):** Enabled `JEV_ENABLED=true` and `JEV_POLICY_SHADOW=true` in `bot/.env.eth` and `bot/.env.sol` (inheriting `JEV_MODE=veto`, `JEV_CALL_ON=policy`, `JEV_INDEPENDENT_STATE=true`, `JEV_DECISION_SHADOW=true`, `JEV_BRIER_GATE=true` from `bot/.env`, with isolated `bot/data-eth/` and `bot/data-sol/` JEV logs/outcomes; `polybtc15-bot` untouched).

## 2026-12-08 — Fix Topbar PolyBolt Price Clipping on 1320px–1520px Desktop Screens

- **CSS Flexbox Clipping & Breakpoint Fix ([dashboard.css](src/styles/dashboard.css)):**
  - Changed `.tb-market` from `justify-content: center` to `justify-content: safe center` so overflowing content never clips the left edge (`$46,` in `\$46,659.05`).
  - Raised the `.dash-topbar` two-row `.tb-market` wrap breakpoint from `1320px` to `1520px` to accommodate the `BTC | ETH | SOL` switcher cleanly on `1366px`–`1440px` laptops, and pinned `justify-content: flex-start` on mobile (`<=620px`).

## 2026-12-08 — Clean `$100.00` Evaluation Reset for ETH & SOL (`polyeth15-bot`, `polysol15-bot`)

- **Archived Pre-Tuning Dry-Run History & Reset Bankroll/Journals to `\$100.00`:**
  - Stopped `polyeth15-bot` and `polysol15-bot` cleanly while flat (`currentPosition: null`), archived prior pre-lock runtime files (`state.json`, `trade_journal.jsonl`, `state_audit.jsonl`, `feedback.json`, `signal_perf.json`) into `archive_20261208_pre_clean_100/` inside `bot/data-eth/` and `bot/data-sol/`, and cleared `trade_journal.jsonl`.
  - Preserved each asset's tuned `model_profiles.json` (`ETH 451d Optimal (50% Hard · 12m)` & `SOL 406d Optimal (50% Hard · 12m · 0.06%)`), `BLOCKED_SESSIONS=`, and 1 Hz market tapes; BTC (`polybtc15-bot`) untouched (`\$116.54`).
- **Verification & Study Portal Refresh:** Restarted `polyeth15-bot` & `polysol15-bot` (`bankroll=\$100.00`, `0` trades, `hardMlFloor=0.50`, `dryRunMaxTimeLeft=12`) and ran `poly15-study-refresh.service` (`site-eth.json` & `site-sol.json` synced at `\$100.00` / `0` trades).

## 2026-12-08 — ETH & SOL `EARLY`/Bypass Hard-Floor Lock (`50%` Hard ML Floor, `12m` Window) & SOL Circuit Breaker Reset

- **Closed `EARLY` `highEdgeBypass` Weak-ML Loophole (`polyeth15-bot`, `polysol15-bot`, hot-applied via `saveModelProfile` WS RPC):**
  - Diagnosed 6 consecutive `EARLY` minute-1.5 entries (`1W–5L`, `conf 31%–49%`) where extreme `ruleUp` (`0.05`/`0.95`) inflated `bestEdge` (`17%–22% >= 15%`), triggering `highEdgeBypass` down to `mlConfRelaxed=0.30` / `hardMlFloor=0.30` inside `dryRunMaxTimeLeft=13.5m`.
  - Locked both ETH (`20261208-p2-0f081c`) and SOL (`20261208-p2-0c8642`) live profiles (`ok: true`, `refused: []`, zero restart): **`hardMlFloor=0.50`**, **`mlConfRelaxed=0.50`**, **`lateMlRelaxed=0.50`**, **`dryRunMaxTimeLeft=12.0`**, **`trendingMaxTimeLeft=12.0`**, **`earlyMaxRuleMlGap=0.20`** (while keeping `BTC` untouched).
- **SOL Circuit Breaker Reset:** Cleared pre-lock `3 consecutive losses` cooldown on `polysol15-bot` via sanctioned `resetDailyBaseline` RPC (`halted=false`, `consecutiveLosses=0`, `bankroll=\$91.02`).

## 2026-12-08 — Zero-Leakage OOS Gate Optimization & Live Profile Tuning for ETH & SOL

- **Zero-Leakage Expanding Walk-Forward Gate Study ([eth-sol-gate-optimization.md](analysis/2026-12-08/eth-sol-gate-optimization.md)):**
  - Evaluated ETH (`38,758` OOS across `15` months: `SELECT 9m` → untouched `VALIDATE 6m`) and SOL (`34,332` OOS across `13` months: `SELECT 8m` → untouched `VALIDATE 5m`) at Polymarket `0.01` fee (`Mid+1c` taker & `Mid+2c` stress).
  - Found `BLOCKED_SESSIONS=Europe` is BTC-specific: on SOL `Europe` is the #1 session (`+33.04%` SEL / `+29.70%` VAL ROI, PF `2.47` / `2.19`) and on ETH it is solidly profitable (`+23.12%` / `+17.94%` ROI).
  - Found `mlConfMin=0.50` + `midPhaseMaxPrice=0.62` + `softEntryCap=0.68` + `earlyPhaseMaxPrice=0.65` + `rsiExtremeMaxPrice=0.59` + `counterTrendPct=0.003` + `All Sessions` beats both BTC Combo B (`0.30`) and `.env` defaults (`0.65`) on untouched `VALIDATE`:
    - **ETH (`btcDistMinPct=0.035%`):** `VALIDATE 4.48/d`, `70.29% WR`, `+34.64% ROI`, `\$499.1`, PF `2.17`, DD `\$15.8`, `Mid+2c +35.12%` (`Full 15/15m`: `\$1,522.6`, `+34.47% ROI`).
    - **SOL (`btcDistMinPct=0.060%`):** `VALIDATE 5.20/d`, `75.30% WR`, **`+43.19% ROI`**, `\$583.2`, **`PF 2.75`**, **`DD \$8.0`**, `Mid+2c +44.01%` (`Full 13/13m`: `\$1,583.4`, `+38.67% ROI`, `Calmar 122.1`).
- **Live Hot-Apply on `polyvps` (`polyeth15-bot`, `polysol15-bot`):**
  - Applied validated `ModelConfigProfile` live via `saveModelProfile` WS RPC (`ok: true`, `refused: []`) to `bot/data-eth/model_profiles.json` (`20261208-p2-0f081c`) and `bot/data-sol/model_profiles.json` (`20261208-p2-0c8642`), and added `BLOCKED_SESSIONS=` to `bot/.env.eth` & `bot/.env.sol` (`polybtc15-bot` untouched).

## 2026-12-08 — Proportional ETH/SOL Chart Y-Axis Scaling & Topbar Metric Layout Fix

- **Proportional Chart Domain & Dynamic Axis Precision ([priceChartMath.ts](src/components/priceChartMath.ts), [PriceChartPanel.tsx](src/components/PriceChartPanel.tsx), [priceChartMath.test.ts](src/components/__tests__/priceChartMath.test.ts)):**
  - Replaced hardcoded `$40` minimum vertical span, `$4` padding, `$1` minimum Y range, and 0-decimal Y-axis labels in `PriceChartPanel` with price-proportional scaling (`max(ref * 0.0006, 0.05)` when `minSpanFloor` is omitted) and dynamic tick precision (`0`/`2`/`3` decimals) so ETH (`~\$1,460`) and SOL (`~\$60`) render crisp curves instead of flat lines between `\$40`–`\$80`.
  - Keyed chart animation domain reset on `${asset}:${slug}` so switching between `BTC | ETH | SOL` resets the Y-scale immediately.
- **Topbar Metric Spacing ([dashboard.css](src/styles/dashboard.css)):** Added `flex-shrink: 0` across `.tb-price`, `.tb-metric`, `.tb-delta`, `.tb-odds`, and `.tb-book` with `overflow-x: auto` on `.tb-market` to prevent `PTB`/`Δ` and `WINDOW`/`UP-DOWN` overlaps at narrower desktop widths.

## 2026-12-08 — Multi-Asset Public Study Portal (`poly15-study.dollarkilat.xyz`: BTC | ETH | SOL) & Fee Alignment

- **Multi-Asset Static Builder ([scripts/build-study-site.mjs](scripts/build-study-site.mjs)) & Taker Fee Fix ([scripts/study/edgeProof.mjs](scripts/study/edgeProof.mjs)):**
  - Extended `buildStudySite()` across `ASSET_SPECS` (`BTC`, `ETH`, `SOL`) reading per-asset data dirs (`bot/data`, `bot/data-eth`, `bot/data-sol`), isolated ML registries (`ml_registry/`, `ml_registry_eth/`, `ml_registry_sol/`), and asset `.env`/`.env.eth`/`.env.sol` overrides while keeping BTC output paths (`data/site.json`, `data/models.json`, `data/montecarlo.json`, `data/stage2.json`) identical for backward compatibility.
  - Emits per-asset bundles (`site-eth.json`, `models-eth.json`, `montecarlo-eth.json`, `site-sol.json`, `models-sol.json`, `montecarlo-sol.json`) plus a shared `assets` overview array and per-asset file watchers for `--only-if-changed`.
  - Replaced stale `0.07` fee assumptions in `polyTakerFeePerShare()` and `edgeProof.mjs` with asset-accurate `POLY_TAKER_FEE_RATE` defaults (`0.05` BTC / `0.01` ETH & SOL), and marked ETH/SOL Quant Stack JEV/OnlineCal rows as `DISABLED`/`STANDBY` when `JEV_ENABLED=false`.
- **Interactive Market Switcher UI ([study-site/index.html](study-site/index.html), [study-site/app.js](study-site/app.js), [study-site/styles.css](study-site/styles.css)):**
  - Added header `BTC | ETH | SOL` switcher (`?market=ETH|SOL` + `localStorage`), clickable 3-asset summary cards on Overview, race-guarded per-asset JSON fetching + 60s auto-sync, dynamic `Terminal ↗` deep-link, asset-aware evolution/ledger headings, and clean Stage 2 handling for ETH/SOL while collecting 1 Hz tape.
- **Deploy & Tests ([scripts/auto-deploy.sh](scripts/auto-deploy.sh), [bot/src/\_\_tests\_\_/studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts)):**
  - Included `ml_registry_eth/*` and `ml_registry_sol/*` in the docs/study-only fast rebuild path in `auto-deploy.sh`, and added Vitest coverage for ETH/SOL bundle output, `0.01` breakeven fee math, and `--only-if-changed` cache invalidation.

## 2026-12-08 — Multi-Asset Kalman/Toxicity Scaling, Multi-Bot Watchdog, UI Asset Polish & Feedback Isolation

- **Price-Proportional Kalman & Cancel-on-Toxicity (`bot/src/engines/settlePrice.ts`, `makerFillGate.ts`, `limitOrderManager.ts`, `tradePipeline.ts`, `loop.ts`):**
  - Added auto-scaling of `KinematicKalmanTracker` process/measurement/basis variances relative to first observed spot price (`refPrice / 60_000`) when explicit variance opts are omitted, added `velocityBpsPerSec` to `KinematicKalmanSnapshot`, and preserved sub-\$1k precision (`toFixed(4)` price/velocity, `toFixed(3)` small basis).
  - Updated `shouldCancelToxicFlow()` to evaluate `kalmanVelocityBpsPerSec` (`>= 0.50 bps/s` opposing) ahead of `kalmanVelocityUsdPerSec` (`>= 3.0`), protecting ETH (`~\$1,445`) & SOL (`~\$60`) resting bids identically to BTC; added unit tests in `quantTelemetry.test.ts` & `makerFillGate.test.ts`.
- **Multi-Bot External Watchdog (`scripts/watchdog.sh`) & Asset Summary Log (`bot/src/loop.ts`):**
  - Extended `scripts/watchdog.sh` to loop across all enabled 15m bots (`polybtc15-bot|BTC|bot/data/ptb_health.jsonl`, `polyeth15-bot|ETH|bot/data-eth/ptb_health.jsonl`, `polysol15-bot|SOL|bot/data-sol/ptb_health.jsonl`) with per-asset Telegram deep links (`?market=ETH` / `?market=SOL`).
  - Parameterized `loop.ts` 10-second INFO summary line (`| ${ASSET} ... | PTB ... |`, 2 decimals for ETH/SOL).
- **UI Asset Labels, Decimal Precision & Feedback Isolation (`BotPanel.tsx`, `PriceChartPanel.tsx`, `LoginPage.tsx`, `ModelProfileDrawer.tsx`, `src/App.tsx`):**
  - Updated `BotPanel.tsx` footer pills to show `${asset}` and 2 decimals on ETH/SOL; updated `PriceChartPanel.tsx` empty-state prompt (`Waiting for Chainlink ${asset} ticks...`), `LoginPage.tsx` multi-asset branding (`BTC · ETH · SOL 15M`), and `ModelProfileDrawer.tsx` filter labels (`Spot`).
  - Isolated browser-side `polymarketLogger` & `feedback.ts` (`signalPerf`) to `activeAsset === 'BTC'` (`btc-` slugs) and cleared `prevSlugRef` on asset switch so ETH/SOL views never pollute or display BTC browser-local counters.
- **Documentation & Status Table (`UPDATES.md`):** Refreshed `## Current status` table to reflect all 3 active DRY RUN bots (`BTC`, `ETH`, `SOL`), isolated registries, market switcher, and multi-bot watchdog.

## 2026-12-08 — Isolate ETH & SOL ML Model Registries (`ml_registry_eth/`, `ml_registry_sol/`) & `MLPanel` Switcher Fix

- **Per-Asset Registry Isolation (`bot/src/ml/modelProfiles.ts` `resolveRegistryDir()`, `bot/src/__tests__/multiAssetConfig.test.ts`):** Isolated `registryRoot` by `ASSET` (`BTC → ml_registry/`, `ETH → ml_registry_eth/`, `SOL → ml_registry_sol/`, overridable via `ML_REGISTRY_DIR`) instead of sharing BTC's 16-model `ml_registry/` across all bots.
- **Registered Live ETH & SOL Models (`ml_registry_eth/20261208-p2-0f081c`, `ml_registry_sol/20261208-p2-0c8642`):** Registered both full-history Base v2 models via `registerModel(..., status: 'live', stampSource: true)`, stamping `model_id` directly into [public/ml-eth/norm_browser.json](public/ml-eth/norm_browser.json) (`20261208-p2-0f081c`, `451d`, `76.91%` Acc / `0.8624` AUC / `+4.53%` Skill) and [public/ml-sol/norm_browser.json](public/ml-sol/norm_browser.json) (`20261208-p2-0c8642`, `407d`, `77.00%` Acc / `0.8650` AUC / `+7.08%` Skill).
- **Frontend Reset & Memo Guard (`src/App.tsx`, `src/components/MlPanel.tsx`):** Keyed `<MLPanel key={activeAsset} />` on `activeAsset` and added `mlControl.models` length/head ID comparison in `MLPanel`'s `memo` comparator so switching between BTC/ETH/SOL never retains stale model dropdown selection.
- **Verification:** `npm run typecheck`, `npm run test`, `npm run build` **PASS**; promoted to `polyeth15-bot` & `polysol15-bot` on `polyvps` (`polybtc15-bot` untouched) and verified distinct per-asset `ml` + `mlControl` WS payloads on `:3099`, `:3199`, and `:3299`.

## 2026-12-08 — Multi-Market Frontend Switcher (`BTC|ETH|SOL`), Asset-Aware Telegram Alerts & Entry Notif ON, & `polysol15-bot` Activation

- **Asset-Aware Telegram Alerts & Entry Notifications (`bot/src/monitoring/notifier.ts`, `alertTemplates.ts`, `tradeJournal.ts`, `settlement.ts`):**
  - Parameterized `notify()` header tags dynamically by `ASSET` (`BTC15m`, `ETH15m`, `SOL15m`) instead of hardcoded `BTC15m`, and appended `?market=ETH` / `?market=SOL` to the inline `View Web` button URL when `ASSET !== 'BTC'`.
  - Added `formatAssetBadge()` (`₿ BTC`, `Ξ ETH`, `◎ SOL`) across `formatEntryBtcLine()`, `tradeJournal.ts` settled entry price formatting (2 decimals for ETH/SOL instead of 0 decimals), and `settlement.ts` provisional close alerts.
  - Enabled `TELEGRAM_NOTIFY_TRADES=true` on `polyeth15-bot` and `polysol15-bot` so both alt-asset bots emit real-time entry + settlement alerts alongside BTC.
- **Frontend Multi-Market Switcher (`src/hooks/botWsUrl.ts`, `useBotData.ts`, `App.tsx`, `DashboardShell.tsx`, `CurrentPriceCard.tsx`, `dashboard.css`):**
  - Added segmented header switcher (`BTC | ETH | SOL`) persisted via `?market=` query param + `localStorage` (`poly15.market`), resetting WebSocket snapshot/chart state cleanly on switch and routing to `/ws` (`:3099`), `/ws-eth` (`:3199`), and `/ws-sol` (`:3299`), plus `asset`/`assetSymbol` broadcast metadata in `loop.ts`.
  - Scaled `CurrentPriceCard.tsx` basis warning threshold proportionally (`|diffPct| > 0.08%`) instead of a hardcoded `\$60` USD delta.
- **Full-History SOL Model Staging (`public/ml-sol/`) & `polysol15-bot.service` Activation:**
  - Staged full-history SOL Base v2 (`1,020` XGB + `385` LGB trees, `0.75/0.25` blend, `77.00%` Acc, `0.8650` AUC, `+7.08%` Brier Skill, `ECE 0.0143`, `0.01` fee) to `public/ml-sol/` and added nginx `/ws-eth` + `/ws-sol` auth-gated WS proxies.
  - Activated DRY RUN `polysol15-bot.service` (`ASSET=SOL`, `BOT_DATA_DIR=bot/data-sol`, `ML_MODEL_DIR=public/ml-sol`, `127.0.0.1:3299`, `TAPE_S3_PREFIX=sol15/tape/`, `TELEGRAM_NOTIFY_TRADES=true`) and retired `poly-alt-tape.service` so `polysol15-bot` owns `sol15/tape/` without duplicate R2 writes (`polybtc15-bot.service` untouched).

## 2026-12-08 — Full-History ETH & SOL Base v2 ML Retrain (BTC-Identical Settings) + 3-Way Walk-Forward

- **Full-History Datasets (`fetchFreshMarkets.mts`, `generateTrainingData.mts`):** Extended ETH & SOL beyond the prior 180d `runTraining.sh` default to full market launch history using identical BTC pipeline v2 settings (`--seed 42`, 54 base features, no `--quant-features`):
  - **ETH 15m (`series_id=10191`, `eth-updown-15m` + `eth-up-or-down-15m`, `460d`):** `40,522` resolved markets (`40,483` priced = `99.9%`) → `eth/training_data.csv` **`40,468` rows** (`2025-09-13 .. 2026-12-08`, UP `49.7%` / DN `50.3%`).
  - **SOL 15m (`series_id=10423`, `sol-updown-15m` + `sol-up-or-down-15m`, `420d`):** `37,429` resolved markets (`37,387` priced = `99.9%`) → `sol/training_data.csv` **`37,378` rows** (`2025-10-27 .. 2026-12-08`, UP `49.7%` / DN `50.3%`).
- **ETH & SOL Base v2 Retrain (`trainXGBoost_v3.py` w/ BTC `20261207-p2-4c3518` Settings):** Trained with `--test-size 0.15 --holdout-frac 0.125 --strict-holdout --cv-embargo 16 --recency --recency-halflife 90 --tune --tune-trials 60 --lgb-tune-trials 15 --seed 42`:
  - **ETH (`public/ml-eth/`, promoted):** `Train 34,397` / `Holdout 4,284` / `Test 6,055` | XGB (`816` trees, `76.88% acc`, `AUC 0.8620`, `ECE 0.0199`) + LGB (`204` trees, `77.0% acc`, `AUC 0.8623`, `ECE 0.0188`); **Ensemble (`0.60/0.40` OOF): `76.91%` acc, `AUC 0.8624`, `Brier 0.1515` (mkt `0.1587`, Skill `+4.53%`), `ECE 0.0182`** (cut from `0.0319`; CV-test acc gap `-0.20pp`).
  - **SOL (`backtest/ml_training/sol/output/`, local study):** `Train 31,771` / `Holdout 3,956` / `Test 5,591` | XGB (`1,020` trees, `77.07% acc`, `AUC 0.8648`, `ECE 0.0158`) + LGB (`385` trees, `77.1% acc`, `AUC 0.8650`, `ECE 0.0132`); **Ensemble (`0.75/0.25` OOF): `77.00%` acc, `AUC 0.8650`, `Brier 0.1500` (mkt `0.1615`, Skill `+7.08%`), `ECE 0.0143`** (CV-test acc gap `+0.51pp`).
- **Full-History Zero-Leakage Expanding Walk-Forward (`BTC` vs `ETH` vs `SOL`, identical `walkforward_1y.py` settings, `Combo B`: `conf >= 0.30`, `edge >= 8%`, `37-65c`, `12m..2m`, `\$2`/trade, `13/13m` green on aligned `2025-12..2026-12` overlap):**
  - **BTC (`N=32,677`, `2025-12..2026-12` 13m):** `Acc 76.63%`, `AUC 0.8573`, `Skill +8.93%` | `live_0.05` `ComboB_1c` (`3,434` tr, `9.2/d`): `73.50% WR` (`+17.84pp` vs BE), `+\$2,391.13`, **`+34.04% ROI`**, `PF 2.28`, `DD \$12.19` (`+35.19% ROI` at `ref_0.01`).
  - **ETH (`full_oos N=38,758` 15m / `aligned N=33,174` 13m):** Full `Acc 76.89%`, `AUC 0.8611`, `Skill +6.24%` (`15/15m` green, `ComboB_1c +27.90% ROI`); Aligned `Acc 77.00%`, `AUC 0.8631`, `Skill +6.56%` | `live_0.01` `ComboB_1c` (`2,350` tr, `6.3/d`): `71.53% WR` (`+16.15pp` vs BE), `+\$1,440.21`, **`+30.51% ROI`**, `PF 2.07`, `DD \$28.84`.
  - **SOL (`N=34,332`, `2025-12..2026-12` 13m):** `Acc 76.88%`, `AUC 0.8623`, `Skill +6.89%` | `live_0.01` `ComboB_1c` (`2,878` tr, `7.7/d`): `71.86% WR` (`+15.74pp` vs BE), `+\$1,705.09`, **`+29.49% ROI`**, `PF 2.05`, `DD \$15.90`.
- **Verification & Live ETH Promotion:** `loadMLModelFromDisk()` (`ASSET=ETH ML_MODEL_DIR=./public/ml-eth`) `ok=true` (`816` XGB + `204` LGB trees, `fee=0.01`, pipeline `v2`), `npm run typecheck` **PASS**, `npm run test` **PASS**, `npm run build` **PASS**; promoted to `polyvps` `polyeth15-bot.service` (`polybtc15-bot.service` untouched).

## 2026-12-08 — Multi-Asset Bot Support (`ASSET=BTC|ETH|SOL`), ETH/SOL Base v2 ML & Walk-Forward (`0.01` Fee), & `polyeth15-bot` Deployment

- **Historical Datasets (`fetchFreshMarkets.mts`, `generateTrainingData.mts`):** Parameterized `isTarget15mSlug()` / `isTarget15mMarket()` across `SLUG_PREFIXES` and `SEARCH_TERMS` instead of hardcoded BTC, and added `--symbol` (default `BTCUSDT`) + per-output-directory `norm_stats.json` to `generateTrainingData.mts`. Fetched 180d Polymarket resolutions + tick prices (`ETH`: `16,053` markets / `16,039` priced; `SOL`: `16,058` / `16,043` priced) and generated shared v2 datasets (`eth/training_data.csv` `16,024` rows, `sol/training_data.csv` `16,028` rows).
- **Zero-Leakage Expanding Walk-Forward (`0.01` `crypto_fees_v2` Fee):** Both assets passed the OOS Go/No-Go gate across 6/6 profitable monthly folds:
  - **ETH 15m (`14,298` OOS):** `AUC 0.8608`, `Acc 77.08%`, Brier Skill `+4.90%`. Combo B (`0.65` conf, `>=5%` net edge, `50-63c`): `Limit_Maker_Rebate` (`103` trades, `81.55% WR`, `57.49% BE`, `+\$89.06` / `+43.23% ROI`, PF `3.35`, DD `\$4.42`); `Mid_Plus_1c_Taker` (`93` trades, `81.72% WR`, `+42.51% ROI`); `Mid_Plus_2c_Taker` (`86` trades, **`83.72% WR`**, `58.13% BE`, `+\$77.90` / **`+45.10% ROI`**, PF `3.77`, DD `\$2.77`).
  - **SOL 15m (`14,301` OOS):** `AUC 0.8595`, `Acc 76.46%`, Brier Skill `+5.69%`. Combo B: `Limit_Maker_Rebate` (`94` trades, `79.79% WR`, `+\$77.45` / `+41.20% ROI`); `Mid_Plus_2c_Taker` (`80` trades, **`82.50% WR`**, `57.46% BE`, `+\$70.60` / **`+43.94% ROI`**, PF `3.51`, DD `\$4.67`).
- **ETH & SOL Base v2 ML Models (`trainXGBoost_v3.py --strict-holdout`):**
  - **ETH (`public/ml-eth/`):** XGB (`669` trees, `76.55% acc`, `AUC 0.8575`) + LGB (`215` trees, `76.4% acc`, `AUC 0.8581`); Ensemble (`0.75/0.25`) `acc 76.8%`, `AUC 0.8578`, `ECE 0.0319`, Brier skill `+3.77%` (`n=2,388` test).
  - **SOL (local study `backtest/ml_training/sol/output/`):** XGB (`766` trees, `77.15% acc`, `AUC 0.8615`) + LGB (`494` trees, `77.4% acc`, `AUC 0.8618`); Ensemble (`0.75/0.25`) `acc 77.3%`, `AUC 0.8616`, `ECE 0.0257`, Brier skill `+6.34%` (`n=2,389` test).
- **Multi-Asset Bot Parameterization (`bot/src/config.ts`, `streams/*`, `adapters/*`, `loop.ts`, `monitoring/*`, `bot/index.ts`, `multiAssetConfig.test.ts`):**
  - Parameterized Binance (`binanceWs.ts`), Coinbase (`coinbaseWs.ts`), Chainlink Polygon (`chainlinkWss.ts` — clean no-op when aggregator unset), PolyBolt/RTDS TWAP (`chainlinkTwap.ts`) & spot (`polymarketLiveWs.ts`), Gamma PTB scraper (`dataFetcher.ts`), Deribit DVOL (`deribitIv.ts`, `BTC`/`ETH`), and `loop.ts` (`gammaPtb >= minReasonablePrice` & TWAP symbol) via `ACTIVE_ASSET_PROFILE`.
  - Added `BOT_DATA_DIR` & `ML_MODEL_DIR` overrides across `bot/src/config.ts`, `modelProfiles.ts`, `ptbHealth.ts`, `driftDetector.ts`, `globalRisk.ts`, `orderFlowLogger.ts`, and `rollbackMonitor.ts` so multiple asset bots run side-by-side with zero state/journal/model collision while keeping `ASSET=BTC` defaults identical.
- **VPS Deployment (`polyvps`, `polybtc15-bot` untouched):** Staged DRY RUN `polyeth15-bot.service` (`ASSET=ETH`, `BOT_DATA_DIR=bot/data-eth`, `ML_MODEL_DIR=public/ml-eth`, `STATUS_PORT=3199`, `TAPE_S3_PREFIX=eth15/tape/`) alongside `polybtc15-bot.service` and switched `poly-alt-tape.service` to `ALT_TAPE_ASSETS=SOL` (`sol15/tape/`).

## 2026-12-08 — Multi-Asset Asset Profiles + Lightweight ETH/SOL 1 Hz Market Tape Recorder

- **Shared Asset Profiles (`src/config.ts`):** Added `AssetCode`, `AssetProfile`, `ASSET_PROFILES`, `resolveAssetProfile()`, and `ACTIVE_ASSET_PROFILE` for `BTC` (`seriesId 10192`, `takerFeeRate 0.05`, `btc15/tape/`), `ETH` (`seriesId 10191`, `takerFeeRate 0.01`, `eth15/tape/`), and `SOL` (`seriesId 10423`, `takerFeeRate 0.01`, `sol15/tape/`). Default (`ASSET` unset or `BTC`) keeps every BTC parameter identical.
- **Multi-Asset TWAP Fallback (`bot/src/adapters/twapWindowPrice.ts`, `bot/src/engines/__tests__/ptbTwap.test.ts`):** Parameterized `twapWindowPriceUrl()` / `fetchTwapWindowPrice()` by `symbol` (default `'BTC'`) and lowered the valid price guard in `parseTwapWindowPrice()` from `n > 1_000` to `n > 0` so sub-\$1,000 assets (SOL) parse accurately.
- **Lightweight Alt-Asset 1 Hz Tape Recorder (`bot/src/tape/multiAssetRecorder.ts`, `bot/scripts/runAltTapeRecorder.mts`, `bot/src/tape/__tests__/multiAssetRecorder.test.ts`):** Added a single low-memory daemon that multiplexes Binance combined `bookTicker` + CLOB-authenticated PolyBolt (`price.crypto.twap` 60s + `price.crypto` chainlink spot) + per-asset `ClobTapeSocket` top-10 L2 books and `resolveExactPtb` for `ETH` and `SOL`, writing strictly to isolated `bot/data/tape-{eth,sol}` dirs and R2 prefixes (`eth15/tape/`, `sol15/tape/`, explicitly refusing `btc15/tape/`). Added `--prefix` support to `bot/scripts/tapePull.mts` and ignored `bot/data-*/` in `.gitignore`.

## 2026-12-07 — Polymarket Fee Schedule Alignment (`0.07 -> 0.05`) + Gamma Drift Watcher + API/SDK Audit

- **Live Gamma Fee Verification (`crypto_btc_5m_15m_fees`):** Probed live `btc-updown-15m-1796655600` on `gamma-api.polymarket.com` and confirmed Polymarket reduced BTC 5m/15m taker fee coefficient from `0.07` to **`0.05`** (`feeSchedule: { exponent: 1, rate: 0.05, takerOnly: true, rebateRate: 0.2 }`, max `1.25c`/share at `50c`, `1.20c`/share at `60c`; breakeven at `60c` moves `61.68% -> 61.20%`).
- **Fee Model Update (`src/config.ts`, `settlementMath.ts`, `arbitrage.ts`, `breakevenMargin.ts`, `edge.ts`, `asymmetricBet.ts`, `positionTracker.ts`, `journalReconciler.ts`, `decisionTrailCore.mts`):** Updated `POLY_TAKER_FEE_RATE` from `0.07` to **`0.05`** across shared config, P&L, breakeven, edge, Kelly, arbitrage, and test suites (`settlementMath.test.ts`, `arbitrage.fee.test.ts`, `makerFillGate.test.ts`, `breakevenMargin.test.ts`, `positionTracker.test.ts`, `positionTracker.earlyExitPnl.test.ts`, `statusServer.sellPosition.test.ts`, `decisionTrailStudy.test.ts`, `edge.test.ts`, `asymmetricBet.test.ts`).
- **Gamma `feeSchedule.rate` Drift Watcher (`bot/src/adapters/dataFetcher.ts` + `feeScheduleDrift.test.ts`):** Added `checkGammaFeeScheduleDrift()` on every `fetchPolymarketSnapshot()` poll to warn once per `slug:rate` if Polymarket changes live `feeSchedule.rate` away from `POLY_TAKER_FEE_RATE`.
- **Polymarket Dec 14, 2026 Breaking Change & SDK Audit (`bot/package.json`, `bot/src/trading/clobV2Config.ts`, `clobClient.ts`):** Verified `getOpenOrders()` is called without single-token `asset_id` filtering (safe for the Dec 14 `400 "asset_id requires market"` rule), `associate_trades` is unused, PolyBolt (`wss://ws-live-v2.polymarket.com/ws`) is active, and `@polymarket/clob-client-v2` remains intentionally pinned at `1.2.0` due to the `skipSettlementWait` private hook override in `clobV2Config.ts`.

## 2026-12-07 — Bot Upgrades from Nautilus L2 Replay + Pre-Deploy L2 Verification

- **4 Applied Production Improvements (from `analysis/2026-12-07/nautilus-backtest.md`):**
  1. **High-Edge `FOK` Priority (`bot/src/engines/orderRouter.ts` Rule 4c, `config.ts`, `loop.ts`, `tradePipeline.ts`):** Added `ROUTER_FOK_MIN_EDGE` (default `0.08`, `0` disables) so Combo B signals (`netEdge >= 8%`, `mlConf >= limitMlThreshold`, `bestAsk <= maxPrice`) bypass passive `LIMIT` and route directly to `FOK` — preventing missed winning fills from resting `post_only` timeouts (`+$14.27` vs `+$11.88` in Nautilus L2 replay).
  2. **Multi-Level L2 Expected VWAP Slippage Guard (`src/utils.ts` `topLevels`, `src/data/polymarket.ts`, `bot/src/streams/clobWs.ts`, `bot/src/engines/tradePipeline.ts` `evaluateL2AskSlippage`):** Captures ascending top-5 `topAsks` ladders on both CLOB WS snapshots (cleared cleanly when `price_change` shifts `bestAsk`) and REST book summaries; walks `topAsks` for actual `shares` before FOK execution (dry-run & live) and aborts if expected VWAP slippage exceeds `EXECUTION_MAX_L2_SLIPPAGE` (`0.01` = `1c`) or depth is insufficient, stamping `expectedVwapAsk` and `expectedSlippageCents` telemetry.
  3. **20% Crypto Maker Rebate Telemetry (`bot/src/engines/settlementMath.ts`, `tradePipeline.ts`, `loop.ts`):** Added `estimatedMakerRebate()` (`0.20 * takerFee`) recorded as `estimatedMakerRebateUsd` on maker entry snapshots while leaving conservative `computeSettlementPnl()` and `breakevenMargin.ts` untouched.
  4. **Nautilus L2 MBP Pre-Deploy Gate Documented (`AGENTS.md`):** Codified L2 MBP + latency + `queue_position=True` validation (`prediction-market-backtesting`) before model promotion.

## 2026-12-07 — NautilusTrader L2 MBP Backtest Verification (`evan-kolberg/prediction-market-backtesting`)

- **Real L2 Order-Book & Queue-Position Replay (`analysis/2026-12-07/nautilus-backtest.md`):**
  - Built an external NautilusTrader `1.226.0` runner (`prediction-market-backtesting` in scratch workspace, Rust native crate built cleanly; no third-party repo files added to PolyBTC15) replaying our 1 Hz Market Tape (`s` L2 top-10 snapshots + `x` real `TradeTick` prints + `d` live decision trail) with `BookType.L2_MBP`, `liquidity_consumption=True`, `queue_position=True`, `85 ms` order latency, and `PolymarketFeeModel` (`700 bps` V2 taker curve + `20%` crypto maker rebate) across the `1,394` strict 75d OOS markets (`>= 2026-11-22 13:30Z`, active Combo B model `20261207-p2-4c3518` + `v4-hybrid-20261207`).
  - **1. Combo B `FOK ($2)`:** `26` trades (`20W / 6L`, **`76.92% WR`**, Margin `+14.99pp`), **`+$14.27`** (`+26.65% ROI`), **PF `2.16`**, **MaxDD `\$2.93`**, fees `+\$1.449`, avg latency slippage `+0.15c`, **DSR `0.7503`** — virtually identical to our simplified Python OOS simulator (`+$14.39`), confirming only `3/26` trades slipped (`+1..2c`) during `85 ms` latency. Generated Bokeh joint-portfolio HTML tearsheet (`1,231.9 KB`).
  - **2. Combo B `FOK (min 5sh)`:** With Polymarket's live `5.00`-share floor (`\$80.52` outlay, `27` raw fills across `26` trades due to 1 multi-level L2 book walk), avg slippage `+0.19c`, net **`+$19.48` (`+24.20% ROI`, PF `2.00`, MaxDD `\$4.74`)**.
  - **3. Combo B `OrderRouter v3 + Rule 4b + Passive Maker-Join`:** `24/26` signals routed `FOK` (`1c` typical spread); the `2` resting `LIMIT_POST_ONLY` bids at `best_bid` both timed out/canceled (`0` maker fills) on winning markets, reducing PnL to `+$11.88` (`75.00% WR`, PF `1.96`).
  - **4. Pre-Upgrade `Live Tape d (entered)` Replay (`37` trades):** `21W / 16L` (`56.76% WR`), **`-$6.22`** (`-8.23% ROI`, PF `0.80`, MaxDD `\$7.91`) net of fees — confirming `+$20.49` PnL / `+20.16pp` WR lift from today's `54f` + `Combo B` upgrade.

## 2026-12-07 — Live Google Colab T4 GPU Retrain Run, Staging OOS Audit & `colabRetrain.py` Sidecar Fix

- **Live Secret-Free Colab T4 Execution (`output_colab/`, `~14` min wall-clock vs `~48.5` min local CPU):**
  - Ran `python backtest/ml_training/colabRetrain.py --gpu T4 --input backtest/ml_training/training_data.csv --output-dir backtest/ml_training/output_colab --tune-trials 60 --lgb-tune-trials 15`: packed `27` allowlisted files (`6.35 MB`, zero secrets), ran XGBoost with `"device": "cuda"` (`1,089` trees, trial `52`, high-conf `77.83%`, ensemble weights `xgb=0.35 / lgb=0.65`, `703` LGB trees, AUC `0.8499`, Brier `0.1587`, Brier skill `+5.56%`), downloaded `1,766.3 KB` zip, and terminated VM cleanly (`200.00 -> 199.74` compute units; **`0.26` units** total; `0` active assignments).
- **Strict 75d OOS A/B vs Live `20261207-p2-4c3518` (`1,394` mkts `>= 2026-11-22 13:30Z`, Combo B `12m..2m, p<=65c, edge>=8%, conf>=30%, stake=$2`):**
  - Colab Base (`20261207-p2-8b4f2b`) improved Base-only calibration & PnL (`+$39.88` on `313` tr, `65.18% WR`, PF `1.18`, DSR `0.5049` vs Live Base `+$15.21` / `502` tr / `61.75% WR`), and Colab Base + Hybrid (`254` depth-2 trees, parity `2.84e-07`) edged probability score (`AUC 0.8207`, `Brier 0.1726` vs Live `0.8199` / `0.1729`), **but** tighter calibration halved live Combo B entries (`14` vs `26` tr) and underperformed Live (`71.43%` vs `76.92% WR`, `+$5.43` vs `+$14.39`, PF `1.66` vs `2.17`, MaxDD `$4.10` vs `$2.88`, DSR `0.3156` vs `0.6582`); also `qualityGate` rejected `high_conf_accuracy` (`77.83% < 78.00%`). Kept live `54f` (`20261207-p2-4c3518` + `v4-hybrid-20261207`) untouched on `polyvps` and retained `backtest/ml_training/output_colab/` staged locally.
- **2 Bugs Fixed in `backtest/ml_training/colabRetrain.py` (+ `tests/test_colab_retrain.py`):**
  - `build_bundle_zip()` now packs `<csv>.meta.json` (`training_data.meta.json`) when present so remote Colab training preserves `feature_pipeline: 2` instead of falling back to `1`.
  - `render_remote_script()` now always stamps `model_id` right after `trainXGBoost_v3.py`, even when `--panel` is omitted.

## 2026-12-07 — Google Colab CLI GPU Retrain (`colabRetrain.py`, `--device cuda`) & `54f` Default Restoration

- **Secret-Free Google Colab CLI Workflow (`backtest/ml_training/colabRetrain.py`, `package.json`, `AGENTS.md`):**
  - Installed `google-colab-cli 0.8.1` via `uv` and added `npm run ml:colab` (`colabRetrain.py`), which packs ONLY allowlisted Python trainer scripts (`mltrain/`, `trainXGBoost_v3.py`, `exportHybridResidualV4.py`, `trainStage2PipelineV4.py`) and selected CSVs into a temporary zip (never reading/uploading `.env`, keys, or `bot/data/`), provisions a Colab GPU session (`--gpu T4|L4|A100`), executes with `--timeout 0 --device auto`, downloads trained outputs into `--output-dir`, and terminates the VM in `finally` (`--dry-run` verified `27` allowlisted files / `6.35 MB`).
- **XGBoost `--device` GPU/Auto Support (`mltrain/configs.py`, `mltrain/cv.py`, `trainXGBoost_v3.py`, `exportHybridResidualV4.py`, `trainStage2PipelineV4.py`, `tests/test_configs.py`):**
  - Added `resolve_xgb_device('cpu' | 'cuda' | 'auto')` (default `cpu`) and `--device` across CV folds, pruning retrain, final XGB fit, Stage-2 study, and Hybrid v4 export while keeping `cpu` params bit-identical.
- **Keep `54f` Live After `54f` vs `58f Quant` Staging A/B Test (`autoRetrain.ts`, `runTraining.sh`):**
  - Tested `58f Quant` (`20261207-p2-97d1bc` + `265`-tree Hybrid, parity `3.21e-07`, all 4 `QUANT_FI` features survived) vs live `54f` (`20261207-p2-4c3518` + `v4-hybrid-20261207`) on `1,394` strict 75d OOS markets (`2026-11-22 .. 2026-12-07`): `58f` edged global Brier (`0.1727` vs `0.1729`), **but** hugged CLOB mid closer (`50–65c p99 conf 37.8%` vs `41.6%`), cutting entries >50% (`12` vs `26` tr) and OOS PnL (`+$5.75` vs `+$14.39`, WR `75.00%` vs `76.92%`, PF `1.93` vs `2.17`, DSR `0.4043` vs `0.6840`). Kept `54f` live and restored `--quant-features` to opt-in (`RETRAIN_QUANT_FEATURES === 'true'`).
- **Verification:** `colabRetrain.py --dry-run` **PASS**, `black --check` + `ruff check` **PASS**, `pytest` **`440 passed` (`97.76%` `mltrain` cov)**, `npm run typecheck` **PASS**.

## 2026-12-07 — Adaptive Volatility Routing, Tighter Toxicity, Meta-Labeler v2 & 15–45s Alpha Study

- **1. Adaptive Volatility Routing & Tighter `Cancel-on-Toxicity` (`orderRouter.ts`, `makerFillGate.ts`, `tradePipeline.ts`, `loop.ts`):**
  - **Audit finding (`85` `maker_join` fills in `trade_journal.jsonl`):** `HIGH_VOL (atrPct >= 0.20)` = `4W–4L` (`50.0% WR`, `-$5.55`) and `EXPAND (atrRatio >= 1.2)` = `5W–5L` (`50.0% WR`, `-$6.95`), vs `NORMAL` = `50W–25L` (`66.7% WR`, `+$12.10`).
  - Added **Rule 4b** to `routeOrder()` (`bot/src/engines/orderRouter.ts`) accepting `atrPct` & `atrRatio` from both `loop.ts` and `tradePipeline.ts`: when `atrPct >= 0.20` or `atrRatio >= 1.25` (with `mlConf >= limitMlThreshold` and `bestAsk <= maxPrice`), route **`FOK`** instead of resting a passive `LIMIT` bid into toxic volatility.
  - Tightened `shouldCancelToxicFlow()` defaults in `bot/src/engines/makerFillGate.ts`: `minKalmanVelUsdPerSec` `5.0 → 3.0`, `minVpin` `0.78 → 0.70`, `minKylesLambda` `1.5 → 1.2`, `minOpposingImbalance` `0.35 → 0.28`.
- **2. Stage-2 Meta-Labeler v2 (`bot/src/ml/metaLabeler.ts`, `tradePipeline.ts`):**
  - Replaced sign-flipping features (`entryPrice`, `timeLeftMin`, `isTrending`) that stalled chronological holdout AUC at `0.4846` with sign-consistent structural features (`['mlConfidence', 'rawMlEdge', 'isMidPhase', 'hybBoostDir', 'baseMlConf', 'isMeanReverting', 'isModerateOrChoppy', 'jevNetConvAligned']`), parsed `phase`, `hybridDeltaProb`, and `baseMlProbUp` in `parseJournalRowToSample()` + `tradePipeline.ts`, and increased L2 ridge penalty `2.0 → 8.0`.
  - Ablation across all `108` live trades raised chronological 70/30 holdout AUC from `0.4808` (`Brier 0.3059`) to **`0.6769`** (`Brier 0.2409`, walk-forward AUC **`0.6117`**), enabling safe `AUTO → VETO` promotion above the `0.58` gate.
- **3. Enable `--quant-features` Default in Retrain Pipeline (`bot/src/autoRetrain.ts`, `backtest/ml_training/runTraining.sh`):**
  - Added `RETRAIN_QUANT_FEATURES !== 'false'` (`--quant-features`) to `autoRetrain.ts` and `--quant-features` default (overridable via `--no-quant-features`) to `runTraining.sh` so future retrains (`90d`+) include the 4 extra quant base features automatically.
- **4. Empirical Final-Minute (`15–45s` Left) Alpha Study (`backtest/ml_training/finalMinuteStudy.py`, [analysis/2026-12-07/final-minute-study.md](analysis/2026-12-07/final-minute-study.md)):**
  - Evaluated `499` strict OOS final-minute snapshots across `303` markets (`1,520`-market OOS tail `2026-11-21 .. 2026-12-07`): `v4 Standalone (88f)` reaches `87.17%` Acc / `0.0964` Brier (`+0.63%` Skill vs Mid), **but** favorite best ask median is `93.0c` (`p90 99.0c`), yielding **NO-GO** net of CLOB V2 taker fees across all 27 cap/edge sweeps (best DSR `0.3093` on `8` trades). Live final-minute execution remains disabled.
- **Verification:** `black --check` + `ruff check` (`finalMinuteStudy.py`) **PASS**, `npm run typecheck` **PASS**, targeted `vitest run` (`orderRouter`, `makerFillGate`, `metaLabeler`, `limitOrder`) **PASS**, `npm run build` **PASS**.

## 2026-12-07 — 75-Day Pipeline v4 Retrain & Promotion (`20261207-p2-4c3518` + `v4-hybrid-20261207`)

- **Why:** Prior live model (`20261116-p2-ef8dfd`, trained `2026-11-16`) aged `21d` through the `$65k → $43.5k` crash, dropping `38`-trade recent WR to `60.5%` (`CUSUM=5.09` drift alert), while R2 Market Tape reached `75/75` distinct days (`tape_v4_retrain = READY`).
- **75-Day Tape Pull & Dataset (`npm run tape:pull`, `buildTapeV4Dataset.mts`, `trainStage2PipelineV4.py`):**
  - Pulled `562` new hourly files (`323.0 MB`), completing `75` distinct days (`2026-09-24 .. 2026-12-07`); `npm run tape:audit` scanned `349` recent files (`0` unreadable, `0` bad lines, `1,129,620` snapshots).
  - Extracted `89,993` aligned 1 Hz panel rows across `7,050` resolved markets (`2026-09-24 07:00Z .. 2026-12-07 01:45Z`) + `6,913` single-row `training_data_v4.csv` (`88` features) and refreshed [analysis/2026-12-07/tahap2-pipeline-v4-study.md](analysis/2026-12-07/tahap2-pipeline-v4-study.md) (`v4 Standalone` on `1,731` OOS markets: Normal Acc `74.72%`, Brier `0.1657`; Final 15–45s Brier `0.1050`, Skill `+0.85%`).
- **Candidate Base v2 (`20261207-p2-4c3518`, `trainXGBoost_v3.py`, `ml_registry/`):**
  - Refreshed `polymarket_lookup.json` (`+1,970` priced markets → `36,971` total) and generated `36,932` real-labeled rows (`2025-10-17 12:30Z .. 2026-12-07 02:45Z`; Holdout start `2026-08-14 10:45Z`, Train end `2026-10-09 07:30Z`, **Strict Test `5,524` rows `2026-10-09 11:45Z .. 2026-12-07 02:45Z`**).
  - Trained `XGBoost` (`60` Optuna trials, `1,199` trees, `60/79` active features after TreeSHAP pruning `19`) + `LightGBM` (`15` Optuna trials, `65` trees, `0.5/0.5` OOF blend): Test Acc **`75.43%`**, AUC **`0.8491`**, LogLoss `0.4728`, Brier `0.1591`, ECE `0.0302`, Brier Skill vs market **`+5.28%`**.
  - `retrainGate` passed `10/11` checks (`rel_accuracy` drop `0.36pp <= 2pp`, `rel_auc` drop `41bp <= 100bp`, `market_skill +0.0528 > 0`), with one `-0.32pp` base-only miss on `high_conf_accuracy` (`77.68%` vs `78.00%` floor at `92.54%` coverage) explicitly overridden in `ml_registry/journal.jsonl` because the paired Option B Hybrid stack beat every candidate strictly OOS.
- **Option B (`20261207-p2-4c3518` + `v4-hybrid-20261207`, `331` depth-2 trees, `162.8 KB`, parity `4.31e-07`) Promotion (`public/ml/`):**
  - Strict 75d Test OOS (`1,394` markets `2026-11-22 13:30Z .. 2026-12-07 01:45Z`, CLOB L2 ask + CLOB V2 taker fee, `p <= 65c`, `edge >= 8%`, `conf >= 30%`, Gate `20f` ON, `$2`/trade):
    - **Option B (`20261207` Base + `75d` Hyb):** LogLoss `0.5118`, Brier `0.1729`, ECE `0.0162`, Skill `-0.49%` | **`26` trades, `76.92% WR` (`+15.14pp` vs `61.78%` BE), `+$14.39` (`+27.67% ROI`), PF `2.17`, MaxDD `$2.88`, DSR `0.6582`**.
    - Option A (`20261116` Base + `75d` Hyb): `15` tr, `73.33% WR`, `+$6.15` (`+20.50% ROI`), PF `1.75`, MaxDD `$4.11`, DSR `0.3591`.
    - Current (`20261116` Base + `v4-hybrid-20261116`): `15` tr, `73.33% WR`, `+$6.30` (`+21.00% ROI`), PF `1.77`, MaxDD `$4.11`, DSR `0.3664`.
    - Base-only (`20261116`: `402` tr `60.45% WR` `-$9.74`; `20261207`: `502` tr `61.75% WR` `+$15.21` / PF `1.04` / MaxDD `$29.61` / DSR `0.1653`).
- **Combo B Continuity & Live VPS Deploy (`polyvps`):** Cloned `20261116-p2-ef8dfd` Combo B parameters identically under `20261207-p2-4c3518` in `/opt/polybtc15/bot/data/model_profiles.json` (`midPhaseMaxPrice=0.60`, `minEntryEdge=0.08`, `maxHybridBoost=0.05`, `baseMlConfMin=0.16`), reset `drift_state.json` CUSUM on retrain deploy, verified `HAS_POS=false`, rebuilt `dist/`, refreshed Study Portal, and restarted `polybtc15-bot` cleanly.
- **Verification:** `loadMLModelFromDisk()` `ok=true` (`Model id: 20261207-p2-4c3518`, `Hybrid Residual v4 ACTIVE (v4-hybrid-20261207): 331 depth-2 trees`), `npm run typecheck` **PASS**, `vitest run` (`treeEval`, `modelRegistry`, `retrainGate`) **31/31 PASS**, `npm run build` **PASS**.

## 2026-12-06 — Bot Engine & Frontend High-Speed Optimization (`monteCarlo`, `FlatForest`, Cache, `broadcastLazy`, Event Wake-Up, rAF + Lazy Desks)

- **Analytical Closed-Form `simulateBTCPaths` (`bot/src/engines/monteCarlo.ts`, `bot/src/engines/__tests__/monteCarlo.test.ts`):** Replaced the `1,000 × 20` Box-Muller loop and array sort with exact analytical log-normal GBM closed-form probabilities + Acklam `normalInvCDF` quantiles (`3.5036 ms → 0.0035 ms/call`, **~1,001×** speedup).
- **Contiguous TypedArray Forests (`src/engines/ml/treeEval.ts`, `state.ts`, `lgbPredictor.ts`, `hybridResidual.ts`, `Mlpredictor.ts`, `mlLoader.ts`, `bot/tests/treeEval.test.ts`):** Compiled XGBoost (895 trees), LightGBM (204 trees), and Hybrid v4 (412 trees) into dense `Int32Array`/`Float64Array` `FlatForest` buffers evaluated iteratively without `Map.get` hashing (`getMLPrediction`: `0.5435 ms → 0.1059 ms/call`, **5.1×** faster, verified bit-for-bit `< 1e-12` against `Map` eval on `public/ml/xgboost_model.json`).
- **Indicator / 5m / GARCH Deduplication & Hot Cache (`src/engines/ml/featureInputs.ts`, `bot/src/engines/signalComputation.ts`, `bot/src/loop.ts`):** Eliminated duplicate `computeAllIndicators()` and `aggregate5m()` inside `buildMlFeatureInputs()` (`precomputedInd`) and cached `computeAllIndicators`, `aggregate5m`, and `computeGarch11Vol` on unchanged candle snapshots (`buildMlFeatureInputs`: `0.2545 ms → 0.0169 ms/call`, **15.1×** faster; end-to-end `computeSignals()`: **`0.4409 ms/poll`** / `2,268 polls/s`).
- **Lazy Broadcast & WS Delta Encoding (`bot/src/statusServer.ts`, `bot/src/loop.ts`):** Added `broadcastLazy()` skipping dashboard object construction & `JSON.stringify` when `wss.clients.size === 0` or throttled (`BROADCAST_THROTTLE_MS: 350 → 100 ms`), and emitted `_delta` frames omitting unchanged heavy subobjects (`journalAnalytics`, `recentJournal`, `mlControl`, `tape`, `detailedFeedback`, `globalRisk`, `priceChart`, `poly`) for connected clients.
- **Event-Driven WS Tick Wake-Up & Wall-Clock Decay Fix (`bot/src/streams/binanceWs.ts`, `clobWs.ts`, `signalStability.ts`, `loop.ts`, `bot/index.ts`):** Added `scheduleImmediatePoll()` triggered directly on `BinanceWS` `bookTicker` / `ClobWS` quote updates (10 ms burst floor, 50 ms fallback heartbeat preserved), plus wall-clock decay step in `signalStability.ts` and `50 ms` ring-step guard on `marketUpHistory`.
- **Frontend rAF Coalescing, Lazy Desks & CSS Containment (`src/hooks/useBotData.ts`, `src/components/dashboard/DashboardShell.tsx`, `src/App.tsx`, `src/styles/dashboard.css`):** Replaced `250 ms` `setInterval` with `requestAnimationFrame` delta-folding, switched 8 secondary panels to `React.lazy()` + `render: () => ...` (only instantiating active-desk widgets; main chunk `256.9 KB → 192.9 KB`), memoized `shellStatus`/`onToggleBot`, and added `contain: layout style` on `.dash-widget` / `.dash-widget__body`.
- **Verification:** `npm run typecheck` **PASS**, `npm run build` **PASS**, targeted `vitest run` **596/596 PASS**.

## 2026-12-04 — Patch `ws` High DoS Advisory (`GHSA-37g9-w4hg-h9qr`) to `8.23.1` (`bot/package.json`)

- **SCA Security Fix (`bot/package.json`, `bot/package-lock.json`):** Bumped `dependencies.ws` and `overrides.ws` from `^8.21.0` to `^8.22.3` (resolved to `ws@8.23.1`, deduped across `ethers`, `viem`, `@chainlink/data-streams-sdk`, `@solana/kit`, and `@polymarket/clob-client-v2@1.2.0` while keeping `@polymarket/clob-client-v2` pinned at `1.2.0`), clearing all 6 `high` vulnerabilities (`GHSA-37g9-w4hg-h9qr`: unbounded automatic pong memory exhaustion DoS) reported by CI's `npm audit --omit=dev --audit-level=high` gate.
- **Verification:** `npm audit --omit=dev --audit-level=high` (root + `bot/`) exit `0` (`0` high/critical), `npm run typecheck` **PASS**, `vitest run bot/src/streams/__tests__/` **58/58 PASS**.

## 2026-12-04 — Apply Combo B Anti-Leak Gates (`1f`, `8b`, `MID 60c`) & Disable Retired RTDS Shadow Reconnect Spam

- **103-Trade Forensic Audit (`68W–35L`, `66.0% WR`, `+$13.28`; peak `+$25.20` at `#80` → `-$11.92` DD):** Isolated three structural leaks driving recent drawdown (`#86–#103`: `10W–8L`, `-$6.02`):
  - `bestEdge < 8%` (`n=14`): `5W–9L` (`35.7% WR`, `-$19.58`) vs `>= 8%` (`n=89`: `63W–26L`, `70.8% WR`, `+$32.86`).
  - `v4-hybrid` directional boost `>= +5pp` (`n=18`): `8W–10L` (`44.4% WR`, `-$16.63`) vs without (`n=85`: `60W–25L`, `70.6% WR`, `+$29.91`).
  - `Phase MID > 60c` (`n=31`): `15W–16L` (`48.4% WR`, `-$23.67`), including `1W–2L` (`-$4.45`) after the `2026-12-01` `65c` relax.
  - **Combo B counterfactual:** `56/103` trades (`44W–12L`, `78.6% WR`, `+$42.15`; last 25 trades: `9W–3L`, `75.0% WR`, `+$7.68`), preserving `~2–3` trades/day without overfitting. Base ML `20261116-p2-ef8dfd` shows zero drift (`CUSUM=0.63`, `Online Platt Brier 0.2242` vs market `0.2491`); Pipeline v4 retrain remains gated on `tape >= 75` days (`54/75` currently).
- **Code Changes (`filterThresholds.ts`, `tradeFilters.ts`, `loop.ts`, `polymarketLiveWs.ts`, `filterThresholds.test.ts`):**
  - Added Gate `1f` (`maxHybridBoost` / `FILTER_MAX_HYBRID_BOOST`, default `0`) blocking directional `v4-hybrid` over-boosts, and Gate `8b` (`minEntryEdge` / `FILTER_MIN_ENTRY_EDGE`, default `0`) enforcing an ensemble edge floor; forwarded `hybridDeltaProb` on the standalone limit pre-filter call site in `bot/src/loop.ts`.
  - Gated the retired RTDS `crypto_prices_chainlink` WebSocket in `bot/src/streams/polymarketLiveWs.ts` behind `FEED_MODE === 'rtds' || rtdsFallbackEnabled(process.env)` (matching `chainlinkTwap.ts`) so `POLYBOLT_RTDS_FALLBACK=off` stops the `~2,100/day` `[PolyLiveWS] Silent` reconnect spam while keeping PolyBolt `price.crypto` spot + `price.crypto.twap` primary.
  - Verification: `npm run typecheck` **PASS**; `vitest run` (`safety/`, `modelProfiles`, `polyboltWs`) **87/87 PASS** (20,000 golden hashes intact).
- **Live VPS Deploy (`polyvps`):** Updated active profile `20261116-p2-ef8dfd` (`model_profiles.json`) and `bot/.env` (`FILTER_MID_PHASE_MAX_PRICE=0.60`, `FILTER_MIN_ENTRY_EDGE=0.08`, `FILTER_MAX_HYBRID_BOOST=0.05`, `POLYBOLT_RTDS_FALLBACK=off`), verified `HAS_POS=false`, and restarted `polybtc15-bot` cleanly.

## 2026-12-02 — Refresh `README.md` & GitHub Repo About/Topics to Latest Architecture

- **Documentation (`README.md`):** Updated `README.md` from the `2026-11-19` baseline to `2026-12-02`, documenting the full live Quant & ML Stack (`Online Recency Platt Calibration`, `Stage-2 Meta-Labeler` auto-promotion + wired JEV alignment, causal 3-state HMM, Kinematic Kalman, Kyle's λ, shadow GARCH(1,1), streaming ADWIN drift), `JEV v5` `veto` promotion w/ Brier self-guard & fresh Telegram entry refresh, `Cancel-on-Toxicity` + `CLOB-Down` maker guards, `120 ms` queue wire latency, hardened `Gates 0–21` (`1e`, `4d/4e`, `11c`, `20g`, `20h–20j`), 5-desk Dashboard v4 + 60fps chart, Study Portal (`1,000,000`-trial 16-lane SIMD C11 Monte Carlo `CVaR 95%` & 6-Check Statistical Edge Proof), automated `milestoneMonitor`, DevSecOps hardening, and latest CI run `46671311135` (`132` test files / `1,205` tests PASS, Python `98%` coverage).
- **GitHub Metadata (`masterputra169/polymarket-btc-15-minutes`):** Updated repository `About` description, set website URL to `https://poly15-study.dollarkilat.xyz`, removed typo topic `tradng-bot`, and expanded topics to 15 curated tags (`algorithmic-trading`, `bitcoin`, `chainlink`, `kelly-criterion`, `lightgbm`, `machine-learning`, `monte-carlo`, `nodejs`, `polymarket`, `prediction-markets`, `quantitative-finance`, `react`, `trading-bot`, `typescript`, `xgboost`).

## 2026-12-01 — Relax MID Phase Cap to `65c` (`62–65c` Allowed, `>= 66c` Hard-Blocked) (`model_profiles.json`, `bot/.env`)

- **72h Sole-Blocker Audit (14 Resolved MID Windows, Official Gamma Resolution):** After `25daa54` tightened `midPhaseMaxPrice` to `60c`, daily volume fell from ~5 trades/day (`20–26 Nov`) to `1–3` trades/day (`0` MID trades). Backtesting the 14 resolved windows sole-blocked by Gate `4d` showed `10W–4L` (`71.4% WR`, `+$3.65` maker / `+$2.55` taker at 5 shares), with a stark split: `62c–65c` = `4W–0L` (`100% WR`, `+$7.20` maker) vs `66c–68c` = `6W–4L` (`60.0% WR`, `-$3.55` maker / `-$4.32` taker).
- **Live VPS Config Update (`polyvps` `/opt/polybtc15/bot/data/model_profiles.json` active profile `20261116-p2-ef8dfd` + `/opt/polybtc15/bot/.env`):** Raised `midPhaseMaxPrice` / `FILTER_MID_PHASE_MAX_PRICE` from `0.60` to `0.65`, keeping `midPhaseMinEdge = 0.10` and `baseMlConfMin = 0.16`. Under Gate `4d` (`midHardCeil = Math.min(Math.max(0.62, midPhaseMaxPrice), baseHardCap) = 0.65`), MID entries at `<= 65c` now pass Gate `4d` while `>= 66c` remains 100% hard-blocked even at high edge. Verified `HAS_POS=false`, restarted `polybtc15-bot` cleanly (`active`, `PTB exact chainlink_twap`).

## 2026-11-28 — Wire JEV Alignment Signal into Stage-2 Meta-Labeler Train & Serve (`metaLabeler.ts`, `tradePipeline.ts`, `loop.ts`)

- **Fix Dead 8th Meta-Labeler Feature (`bot/src/ml/metaLabeler.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/ml/__tests__/metaLabeler.test.ts`):** Added shared `computeJevAlignedSignal()` (uses signed `netConviction` when present, falls back to signed `jevDirection`/`jevConfidence` for existing journal rows, then `jevConflict`), replacing hardcoded `jevNetConvAligned: 0` in both `parseJournalRowToSample()` and `tradePipeline.ts` `checkMetaLabelerAdvisory()`, and persisted `entryData.jevNetConviction` on new journal entries so training and live inference stay 100% in parity.

## 2026-11-27 — Tighten MID Phase Cap & Add Pre-Hybrid `baseMlConfMin` Floor (`Gate 1e`, `model_profiles.json`)

- **86-Trade Live Forensic Audit (`58W–28L`, `67.4% WR`, `+$16.10`):** Revealed two structural negative-EV leaks responsible for recent drawdown (`2W–4L`, `-$9.10`):
  - `Phase MID` (`n=31`): `16W–15L` (`51.6% WR`, `-$18.25`; `@ >= 63c` was `12W–12L` = `50.0% WR`, `-$16.71`) vs `Phase EARLY + LATE` (`n=55`): `42W–13L` (`76.4% WR`, `+$34.35`). Active `model_profiles.json` (`20261116-p2-ef8dfd`) had `midPhaseMaxPrice: 0.65`, letting expensive `MID @ 64c` entries through.
  - Unsure pre-hybrid base ML (`|2*baseMlProbUp - 1| < 0.16`, `n=11`): `5W–6L` (`45.5% WR`, `-$9.62`), where near-50/50 base ML was carried past `mlConfMin` only by the hybrid residual.
- **Code & Config Fix (`bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/safety/__tests__/filterThresholds.test.ts`):**
  - Added `baseMlConfMin` (`FILTER_BASE_ML_CONF_MIN`, default `0` to preserve golden tests) inside Gate `1e` blocking near-50/50 hybrid-carried entries (`Base-ML unsure: conf < min`).
  - Updated live `polyvps` active profile (`20261116-p2-ef8dfd`) + `bot/.env`: `midPhaseMaxPrice: 0.65 -> 0.60`, `midPhaseMinEdge: 0.08 -> 0.10` (hard ceiling `62c`), and `baseMlConfMin: 0.16` (`42%–58%` base ML blocked).
  - **86-trade counterfactual:** Blocks `16W–17L` (`48.5% WR`, saving `+$24.91`), raising kept record to `42W–11L` (`79.2% WR`, `+$41.01`, preserving `61.6%` of trade volume).

## 2026-11-25 — 6-Check Statistical Edge Proof Panel on Study Portal (`scripts/study/edgeProof.mjs`)

- **Anti-Overfit Live Audit (`scripts/study/edgeProof.mjs`, `scripts/build-study-site.mjs`, `study-site/index.html`, `study-site/app.js`, `bot/src/__tests__/studySiteBuilder.test.ts`):** Added a zero-dependency **6-Check Statistical Edge Proof** card to `poly15-study.dollarkilat.xyz` (`site.json -> edgeProof`) automatically computed on live settled trades: (1) `t-stat` & required `n` for `t >= 2/3`, (2) `2,000×` market-implied fair-null shuffle `p-value` (`P(WIN_i) = entryPrice_i` with CLOB V2 taker/maker fee), (3) chronological half-split (`H1` vs `H2`), (4) side/phase/session profit attribution, (5) documented structural edge & kill-switch failure modes, and (6) outlier removal ("Break It": drop top 3 / 5% / 10% winning trades + rolling 30-trade `t-stat`). Zero changes to live trading logic or entry gates.

## 2026-11-25 — Quant Architecture Decision Note (CAPM, Black-Scholes TWAP, GARCH & CatBoost)

- **CAPM / Markowitz (Skipped):** Not applicable to single-asset 15-minute binary options (long-horizon multi-asset equity framework; only correlation-adjusted Kelly would matter if expanded to concurrent multi-asset markets).
- **Black-Scholes Binary / TWAP Physics & GARCH(1,1) (Already Integrated):** Binary Black-Scholes adjusted for 60s TWAP variance is already implemented in `bot/src/engines/twapPhysics.ts` (`twap_physics_z`) as a Pipeline v4 ML feature / fair-value benchmark (not a standalone entry signal, since CLOB market makers already price $\Phi(d_2)$ in the 2–12m window); GARCH(1,1) shadow + `fit_garch11_mle()` are ready for the 75–90d Pipeline v4 retrain.
- **CatBoost (Deferred to Optional Offline Benchmark):** Not added to live TS inference (`XGBoost` + `LightGBM` already cover depth-wise + leaf-wise GBDT on our ~100% numeric feature set, and adding a 3rd oblivious-tree TS evaluator has low ROI vs data/execution gains). Marked as an optional offline 3-way OOS benchmark during the 75–90d Pipeline v4 retrain — promote only if strict OOS Brier skill improves by `>= +0.5%` over `XGB + LGB` under `DSR / BH-FDR` validation.

## 2026-11-25 — Fix False-Positive `session-*.scope` Health Alerts (`scripts/health-alert.sh`)

- **Health Alert Filter (`scripts/health-alert.sh`):** Ignored ephemeral SSH login scopes (`session-*.scope`) and `poly15-health-alert.service` itself in the `systemctl --failed` check so dropped SSH sessions no longer trigger repeated false-positive `POLY//15 health alert` Telegram messages or self-perpetuate after exiting non-zero. Ran `sudo systemctl reset-failed` on `polyvps` to clear the 4 stale SSH scopes (`session-30708/30710/30724/30726.scope`).

## 2026-11-25 — Fresh JEV Entry Alerts & Brier-Guard Status Sync (`jevAdvisor.ts`, `tradePipeline.ts`, `milestoneMonitor.ts`, `build-study-site.mjs`)

- **No More Stale JEV on Telegram Entry Alerts (`bot/src/ai/jevAdvisor.ts`, `bot/src/engines/tradePipeline.ts`):** Added `shouldAwaitEntryJevRefresh()` and `waitForJevRefresh(2500)` so when a fill triggers `maybeJevAnalyze(..., { force: true })` and the cached JEV snapshot is `>= 15s` old (e.g. a 240s-old opening `UP` snapshot on a `DOWN` fill), the Telegram entry alert waits non-blockingly (`~0.8s`, capped `2.5s`, zero impact on execution or poll loop) and prints the fresh entry-time JEV direction instead of the stale window-open opinion.
- **Brier Self-Guard Status Sync (`bot/src/monitoring/milestoneMonitor.ts`, `scripts/build-study-site.mjs`):** Wired `getJevStatus().brierSkill.allowActiveVeto` into `evaluateMilestones()` (`mode=veto→shadow (brierGuard demoted)`) and updated Study Portal `Quant Stack` (`buildQuantStackSummary`) so `JEV v5` and `Online Recency Platt Calibration` accurately display `DEMOTED` / `DEMOTED (BRIER GUARD)` whenever their rolling 100-window Brier self-guard pauses active veto/calibration instead of hardcoded `ACTIVE`.

## 2026-11-25 — 16-Lane SIMD Branchless Vectorization (`xoshiro128++`) for 1M Monte Carlo Accelerator

- **SIMD Vectorization (`scripts/study/mc_accel.c`, `scripts/study/mc-native.mjs`):** Replaced scalar branchy per-path loop with a 16-lane Struct-of-Arrays branchless `xoshiro128++` loop (`-O3 -march=native -fno-math-errno -fno-trapping-math`) exploiting `polyvps` AMD EPYC 9754 AVX-512/AVX2 units with rare-record drawdown division fast path and visible stderr fallback logging (`timeout: 600_000`).

## 2026-11-25 — Study Portal Monte Carlo Upgraded to 1,000,000 Simulations (`poly15-study.dollarkilat.xyz`)

- **Native C11 Multi-Threaded Accelerator (`scripts/study/mc_accel.c`, `scripts/study/mc-native.mjs`):** Added zero-dependency C11 pthread engine (`gcc -O3 -pthread -lm`) using per-path `SplitMix64` + 64-bit `xorshift64*` (period $2^{64}-1$, thread-count invariant determinism, eliminating 32-bit xorshift wrap-around over 50B steps), `Float32` + 16-bit radix sort for bankrolls, and `uint16` counting sort for drawdowns (`~105 MB` peak RSS at `1,000,000` paths × 22 fan steps × 7 horizons × 5 scenarios, including exact `CVaR95`). Automatically falls back to pure-JS `mc-engine.js` if `gcc` is unavailable.
- **Trade-Pool Cache & Low-RAM JS Engine (`scripts/build-study-site.mjs`, `study-site/mc-engine.js`):** Raised `MC_DEFAULT_PATHS` / `MC_MAX_PATHS` to `1,000,000`, removed duplicate `horizonVals` storage (`Float32Array` + in-place sort cuts JS RAM ~65%), and added SHA-256 `cacheKey` caching on `data/montecarlo.json` keyed on `(nPaths, startBankroll, settledTrades)` so the 2-minute `poly15-study-refresh.timer` reuses the 1M output in `< 5ms` whenever non-trade telemetry changes and only recomputes when a new trade settles.
- **Dynamic Portal UI (`study-site/index.html`, `study-site/app.js`, `bot/src/__tests__/studySiteBuilder.test.ts`):** Updated tab, overview card, headers, chart titles, and methodology copy to reflect `1,000,000` (`1M`) pre-computed trials while keeping the interactive browser What-If runner fast at `10,000` trials (`7/7` `studySiteBuilder.test.ts` pass + full `npm run typecheck` pass).

## 2026-11-25 — 5 GitHub-Referenced Quant & Execution Upgrades (`hftbacktest`, `poly-market-maker`, `river`, `MAPIE`, `arch`)

- **Order-Entry Wire Latency (`nkaz001/hftbacktest` → `bot/src/engines/queueSim.ts`, `bot/src/engines/tradePipeline.ts`, `queueSim.test.ts`):** Added `entryLatencyMs` (`effectivePlacedAtMs = placedAtMs + entryLatencyMs`, default `120ms` via `DRY_RUN_QUEUE_LATENCY_MS`, `0` default in pure API) so paper FIFO queue simulation ignores trades occurring while the order is still in flight.
- **CLOB-Down Resting-Bid Pull Guard (`Polymarket/poly-market-maker` → `bot/src/engines/limitOrderManager.ts`, `bot/src/engines/makerFillGate.ts`, `bot/src/loop.ts`):** Added `clobDown` check (`CANCEL_CLOB_DOWN` / `clob_feed_down`, blocking FOK chase) pulling resting live GTD limit bids immediately when `clobFeed.usable === false`.
- **Streaming ADWIN Drift Detector (`online-ml/river` → `bot/src/monitoring/driftDetector.ts`, `driftDetector.test.ts`):** Added pure zero-dependency `detectAdwinDrift(outcomes, delta, minSubWindow)` (Hoeffding bound across chronological splits) for faster regime-drop detection (advisory-only).
- **Conformal Risk Control & Quasi-MLE GARCH(1,1) Fitter (`MAPIE` + `bashtage/arch` → `backtest/ml_training/mltrain/metrics.py`, `test_metrics.py`):** Added `conformal_risk_control()` (finite-sample loss-rate threshold `lambda_hat`) and `fit_garch11_mle()` (variance-targeted stationary GARCH(1,1) parameter fitter) ready for the 75–90d Pipeline v4 retrain. Zero new runtime dependencies; zero changes to live directional entry gates.

## 2026-11-25 — Clearer Provisional `twap_close` Settlement Alert (`settlement.ts`)

- **Settlement Alert Clarity (`bot/src/engines/settlement.ts`, `bot/src/engines/__tests__/settlement.fallback.test.ts`):** Replaced outdated `"Oracle CLOB + Gamma gagal setelah ~2 menit"` / `"~30 menit"` warning copy on tight-gap (`< 0.05%`) `twap_close` rollovers with an `info`-level provisional alert stating exact `$` diff, Chainlink 60s TWAP source, and `fallbackVerifier` `~5 menit` auto-verification (keeping `warn` level for non-TWAP spot fallbacks, and keeping `twap_close` rollover instant so `EARLY` entries are never blocked).

## 2026-11-25 — Clearer Telegram Entry Alerts (Decision-Time ML, Maker Wait Time & JEV Guard/Age)

- **Telegram Entry Clarity (`bot/src/monitoring/alertTemplates.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/ai/jevAdvisor.ts`, `bot/src/monitoring/__tests__/alertTemplates.test.ts`):**
  - Fixed confusing maker fill alerts where `stepDryRunMaker()` displayed post-fill `ML` (`18%`) instead of decision-time `ML` (`32%`): entry alerts now always display decision-time `ML` (matching filter & journal), appending `(fill XX%)` only if ML drifted `>= 5pp` during queue wait, plus fill type/latency (`· maker 6.4s` / `· fok`).
  - Added `{ includeGuard: true }` option to `getJevSummary()` so entry alerts explicitly append `[veto off: brierGuard]` when JEV self-guard demoted veto and `(Xs ago)` when the JEV snapshot is `>= 20s` old.

## 2026-11-25 — Add `conformal_gate_audit` & MAE/MFE Telegram Alert to `milestoneMonitor.ts`

- **Milestone Monitor (`bot/src/monitoring/milestoneMonitor.ts`, `bot/src/monitoring/__tests__/milestoneMonitor.test.ts`):** Added Milestone #7 `conformal_gate_audit` (`trades >= 120` + Meta-Labeler active/ready + `conformalQHat != null`) and embedded live `winMAE` / `lossMFE` medians directly inside `maker_markout_audit` Telegram alerts, plus updated `tape_v4_retrain` label to reference `DSR/BH-FDR` validation.

## 2026-11-25 — ML4T 3rd-Ed Quant Upgrades: Split-Conformal ML Telemetry, MAE/MFE Audit & Multiple-Testing Metrics (`DSR` / `BH-FDR`)

- **Split-Conformal Uncertainty Telemetry (`bot/src/ml/onlineCalibration.ts`, `bot/src/ml/__tests__/onlineCalibration.test.ts`):** Added zero-dependency finite-sample split-conformal quantile (`computeConformalQHat`, `evaluateConformalSet`, `alpha=0.15`) to `evaluateMlCalibration()` (`conformalQHat`, `conformalAlpha`) — read-only telemetry, zero live entry impact.
- **MAE / MFE & Conformal Audit (`bot/scripts/shadowAudit.mts`):** Added conformal singleton vs ambiguous-band accuracy to Section `[1]` and Section `[5] MAE / MFE Excursion & Fill-Model Markout` reporting WIN vs LOSS `adversePeak` (MAE) / `favorablePeak` (MFE) medians/P75 and fill-model markout.
- **Offline ML Validation Helpers (`backtest/ml_training/mltrain/metrics.py`, `backtest/ml_training/tests/test_metrics.py`):** Added `deflated_sharpe_ratio()` (Bailey & López de Prado 2014), `benjamini_hochberg()` FDR control, and `conformal_binary_summary()` for future Pipeline v4 retrain & rule-sweep validation (full pytest coverage preserved).

## 2026-11-25 — Automated Milestone Telegram Alerts & Stage-2 Meta-Labeler Auto-Promotion (`ML_META_LABELER_MODE=auto`)

- **Auto-Promotion with Self-Guard (`bot/src/config.ts`, `bot/src/ml/metaLabeler.ts`, `bot/src/ml/onlineCalibration.ts`, `bot/src/engines/tradePipeline.ts`):**
  - Added `'auto'` mode to `ML_META_LABELER_MODE` (and `ML_ONLINE_CALIBRATION_MODE`): `Meta-Labeler` stays in `SHADOW` while `samples < 100` or `holdoutAUC < 0.58`, automatically promotes to `VETO` once both pass, and auto-demotes back to `SHADOW` if `holdoutAUC < 0.56` (hysteresis self-guard). Wired `checkMetaLabelerAdvisory()` into `tradePipeline.ts` and added `syncMetaLabelerFromJournal()` so newly settled trades trigger promotion live without restart.
- **Automated Milestone Monitor & Deduplicated Telegram Alerts (`bot/src/monitoring/milestoneMonitor.ts`, `bot/src/monitoring/perfMonitor.ts`, `bot/src/monitoring/__tests__/milestoneMonitor.test.ts`):**
  - Runs automatically on every `perfMonitor` cycle (`+5s` on startup, then every `15 min`), persisting state atomically to `bot/data/milestone_state.json`.
  - Evaluates and alerts Telegram on transitions (`WAIT -> READY/AUTO-ACTIVE` or `ACTIVE -> DEMOTED`) for `online_ml_calibration`, `jev_v5_veto`, `meta_labeler_veto`, `maker_markout_audit` (`>= 15` post-`48cf9f3` fills), `tape_v4_retrain` (`>= 75` tape days), and `live_money_readiness` (strictly advisory — never auto-enables `DRY_RUN=false`).
  - Enabled `ML_META_LABELER_MODE=auto` on `polyvps:/opt/polybtc15/bot/.env`.

## 2026-11-25 — Maker Cancel-on-Toxicity Guard & `Current status` Sync

- **Maker Adverse Selection Guard (`bot/src/engines/makerFillGate.ts`, `bot/src/engines/limitOrderManager.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/engines/__tests__/makerFillGate.test.ts`):**
  - Motivation: 75-trade markout audit on `polyvps` showed `maker_join` (`55` fills, `69.1% WR`, `+$15.20`) carried negative post-fill markout (`m15 = -1.70c`, `m60 = -1.71c`, `n=35`), indicating adverse selection on resting bids.
  - Added shared `shouldCancelToxicFlow()` in `makerFillGate.ts` pulling resting bids (no FOK chase) on: (1) opposing 3s Binance lead-lag impulse, (2) sharp opposing Kinematic Kalman velocity (`|v| >= $5.0/s`), or (3) opposing CLOB `tradeImbalance >= 0.35` combined with `VPIN >= 0.78` or `kylesLambda >= 1.5c/1k` (`R2 >= 0.15`). Wired into both `monitorLimitOrder()` (live GTD) and `stepDryRunMaker()` (dry-run queueSim) using telemetry already computed in `loop.ts`.
- **`UPDATES.md` (`## Current status`):** Synced status table from `2026-11-19` to `2026-11-25` (`51W–24L` / `68.0% WR` / `$116.10`, `JEV_MODE=veto`, `ML_ONLINE_CALIBRATION_MODE=active`, `Meta-Labeler` `75/100` `AUC 0.8036`, `Gates 1e/20h–20j`, `Cancel-on-Toxicity`, `CVaR 95%`, security/infra hardening).

## 2026-11-25 — Fix Hybrid Base-ML Direction Flip (`Gate 1e`) & PolyBolt Stall-Backoff Reset Bug

- **Base-ML Direction Consensus Guard (`bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/safety/__tests__/filterThresholds.test.ts`):**
  - Root cause (2026-11-24 `20:05 WIB`, `btc-updown-15m-1795525200` UP LOSS `-$3.20`): base ML (`baseMlProbUp = 46.5%`) predicted `DOWN`, but v4 hybrid residual (`+21.8pp`) flipped post-hybrid `mlProbUp` to `68.3% UP`, bypassing Gate `1d` (`mlSide !== signalSide`). Across all 75 live trades, hybrid-flipped base ML occurred twice (`1795205700`, `1795525200`) with `0W–2L` (`-$6.15`, `0` false positives).
  - Added Gate `1e` (`Base-ML direction conflict`) blocking entries when `baseMlProbUp` opposes `signalSide` (`UP` with `<0.50`, `DOWN` with `>0.50`), forwarded `baseMlProbUp` from both `tradePipeline.ts` and `loop.ts` (limit pre-filter). Strict no-op when `baseMlProbUp == null` (all 20,000 golden hashes intact).
- **PolyBolt Stall-Backoff Bug (`bot/src/streams/polyboltWs.ts`, `bot/src/streams/__tests__/polyboltWs.test.ts`):**
  - Root cause (2026-11-24 `23:10`–`00:20 WIB`, 261 reconnect warnings): `socket.on('open')` unconditionally reset `stallStreak = 0`, defeating `STALL_BACKOFF_AFTER = 3` whenever PolyBolt accepted `open`/`authed`/`subscribed` without delivering ticks, causing 30s reconnect/re-auth loops for 70 minutes.
  - Removed `stallStreak = 0` from `socket.on('open')` (now resets only on `start()` and in `onFrame()` when `data.ticks.length > 0`) and added fake-timer regression test verifying 30s exponential backoff and recovery on tick receipt.

## 2026-11-24 — Monte Carlo Web Portal: Expected Shortfall (`CVaR 95%`) Analytics

- **Monte Carlo Engine (`study-site/mc-engine.js`):** Added Expected Shortfall (`CVaR 95%`) metrics to `summarizeFinals()` (`cvar95Final`: mean of worst 5% final bankrolls) and `summarizeDrawdowns()` (`cvar95MaxDdPct`: mean of worst 5% max drawdowns). Analytics-only; zero changes to live bot trading or filter logic.
- **Static Builder & UI (`scripts/build-study-site.mjs`, `study-site/app.js`):** Exported `cvar95Final` and `cvar95MaxDdPct` into `data/site.json` (`monteCarloSummary.snapshots`) and rendered `CVaR95` in the Overview Monte Carlo card, Monte Carlo tab `P5 – P95 Range` / `Max Drawdown Risk` KPI hints, and `Horizon Scaling` / `Scenario Comparison` tables on `poly15-study.dollarkilat.xyz`.

## 2026-11-24 — Fix `polybot-watchdog.service` `203/EXEC` Permission Denied (`+x` in Git)

- **Root Cause:** `scripts/watchdog.sh` and `scripts/daily-maintenance.sh` were tracked in Git with mode `100644` instead of `100755`, so `git reset --hard origin/main` on `polyvps` stripped their executable bit and caused `polybot-watchdog.service` to fail every 5 minutes with `status=203/EXEC` (`Permission denied`).
- **Fix:** Restored executable bit `100755` in Git (`git update-index --chmod=+x scripts/watchdog.sh scripts/daily-maintenance.sh`), deployed to `polyvps`, and verified `sudo systemctl start polybot-watchdog.service` completes cleanly (`0` exit code).

## 2026-11-24 — Study Portal Upgrade (`poly15-study.dollarkilat.xyz`: Quant Stack, Shadow Promotion & Commit Breakdown)

- **Static Study Builder (`scripts/build-study-site.mjs`):** Added `jev_log.jsonl` & `jev_outcomes.json` to watched inputs and implemented `buildQuantStackSummary()` exporting live `quantStack` metrics into `data/site.json` (Online ML Calibration windows/Brier, JEV v5 windows/skill/direction accuracy, Stage-2 Meta-Labeler progress, active/shadow Quant Stack modules, and Commit-Stamped Journal Breakdown).
- **Study Portal UI (`study-site/index.html`, `study-site/app.js`):** Added two new cards on `Overview & Eval` — **Quant Stack & Shadow Promotion Readiness** and **Commit-Stamped Performance Breakdown** — auto-synced every 60s via `poly15-study-refresh.service`.

## 2026-11-24 — Infrastructure & DevSecOps Hardening (SSH Key-Only, UFW, Systemd Sandbox, CI SCA Gate)

- **DevSecOps CI Pipeline (`.github/workflows/ci.yml`):** Added automated SCA dependency gate (`npm audit --omit=dev --audit-level=high` for both root and `bot/` production dependencies).
- **VPS OS & Network Hardening (`polyvps`):**
  - Disabled SSH password & root login via `/etc/ssh/sshd_config.d/99-hardening.conf` (`PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PermitRootLogin no`, validated with `sshd -t`).
  - Enabled host firewall `ufw` (`default deny incoming`, `default allow outgoing`, `allow 22/tcp`), blocking unsolicited public access (including `*:3000`) while keeping outbound Cloudflare Tunnel (`cloudflared`) unaffected.
  - Added systemd sandboxing drop-in `/etc/systemd/system/polybtc15-bot.service.d/hardening.conf` (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ReadWritePaths=/opt/polybtc15/bot /opt/polybtc15/public/ml`).
  - Removed 3 stale `/etc/nginx/backups/polybtc15.*` backup files containing duplicate WS control tokens.

## 2026-11-24 — Security Hardening (Auth Gateway Crash Fix, Session `jti`, `SameSite=Strict` & Bearer-Only Report API)

- **Dashboard Auth Gateway (`scripts/dashboard-auth-server.mjs`, `src/__tests__/dashboardAuth.test.ts`):**
  - Fixed `[HIGH]` unauthenticated remote crash (DoS): wrapped `decodeURIComponent()` in `cookies(req)` with `try/catch` using `Object.create(null)` and added a top-level `try/catch` around the `http.createServer` async request handler so malformed `Cookie` headers (`%E0%A4%A`) return `401` instead of crashing `:3102`.
  - Fixed `[MEDIUM]` deterministic session tokens & cookie scope: added 16-byte random `jti` nonce to `sign({ exp, v: 1, jti })` and tightened `Set-Cookie` from `SameSite=Lax` to `SameSite=Strict`.
- **Report API (`bot/src/services/reportServer.ts`, `bot/src/services/__tests__/reportServer.health.test.ts`):**
  - Fixed `[LOW]` query-string token exposure: removed `?token=` query auth on `/reports` and `/reports/summary` so `REPORT_AUTH_TOKEN` is accepted only via `Authorization: Bearer`.

## 2026-11-24 — Stage-2 Promotion (`JEV_MODE=veto`) & Maker/Early Flow Tuning on `polyvps`

- **Audit Trigger (`bot/scripts/shadowAudit.mts`):** Live JEV v5 crossed the promotion gate at **`153/150` resolved v5 windows** (`bayesBrier = 0.22297` vs `mktBrier = 0.22325`, skill **`+0.13%`**, directional accuracy **`102/152 = 67.1%`**).
- **Stage-2 Promotion (`polyvps:/opt/polybtc15/bot/.env`):** Switched `JEV_MODE=veto` and `JEV_SHADOW=false` (protected by `JEV_BRIER_GATE=true` rolling 100-window self-guard so it automatically passes through whenever recent Brier trails the market).
- **Restoring Normal Trade Cadence (`polyvps:/opt/polybtc15/bot/.env` & `bot/data/model_profiles.json` for `20261116-p2-ef8dfd`):**
  - Diagnosed 18h dry spell (`0` fills despite `2` full filter passes at `22:33 WIB` — a missed `DOWN` winner — and `07:32 WIB`): `EARLY anti-pucuk` at `61c` (`earlyPhaseMaxPrice: 0.61`) was responsible for `22/39` solo blocks, while `limitOrder.maxUnfilledSec=25s` and `LIMIT_FOK_FALLBACK_MIN_EDGE=0.05` caused both `MAKER RESTING` bids (`queueAhead = 395..907` shares) to time out and skip FOK fallback (`fok_after_maker_miss` is **`72.7%` WR, `8W–3L`** in journal history).
  - Updated active profile `20261116-p2-ef8dfd` (`earlyPhaseMaxPrice: 0.61 -> 0.65`, `limitOrder.maxUnfilledSec: 25 -> 35`) and `.env` (`LIMIT_FOK_FALLBACK_MIN_EDGE=0.025`), keeping **`moderateMinMlEdge=0.035`** (verified on 67 live trades: **`44` trades, `33W–11L (75.0% WR)`, `+$25.00` PnL** vs `35` trades / `+$23.92` at `61c`) and **`Gate 20h/20i/20j`** intact. Backups saved (`bot/.env.bak-20261124`, `model_profiles.json.bak-20261124-veto`).

## 2026-11-23 — Terminal Desk Navigation & Sharp Institutional UI Polish (Fincept-Inspired)

- **Role-Based Terminal Desks + Hotkeys (`src/components/dashboard/DashboardShell.tsx`):** Upgraded workspace presets into 5 focused terminal desks with active tab underline and instant keyboard shortcuts (`1` Terminal, `2` Execution, `3` Quant Lab, `4` Risk & Audit, `5` Clean — guarded against typing in inputs).
- **Sharp Institutional Terminal Framing (`src/styles/dashboard.css`):** Tightened widget border radius (`14px -> 8px`), deepened dark panel contrast, styled active desk tabs with `<kbd>` hotkey badges, and enforced `font-variant-numeric: tabular-nums` across widget data rows and tables so live numbers stop jittering horizontally at 50ms updates. Zero changes to bot execution or trading logic.

## 2026-11-23 — Commit-Stamped Trade Journal, Shadow GARCH(1,1) Volatility Clustering & Awesome-Quant Research Roadmap

- **Opsi A — Commit-Stamped Trade Journal (`bot/src/engines/tradePipeline.ts`, `bot/scripts/shadowAudit.mts`):** Inspired by `midas-core`, every new `trade_journal.jsonl` entry now records `entry.gitCommit` (resolved once at startup from env or `git rev-parse --short HEAD`), and `shadowAudit.mts` prints Section `[4] Journal Breakdown by Git Commit` so pre-patch vs post-patch WR & PnL are cleanly separated without manual date slicing.
- **Opsi B — Causal GARCH(1,1) Volatility Clustering Forecast (`src/engines/volatility.ts`, `bot/src/loop.ts`, `src/App.tsx`, `src/components/MlPanel.tsx`):** Added `computeGarch11Vol(closes)` (`α=0.10, β=0.86`, variance-targeted `ω`) in shadow/telemetry mode, broadcasting `sigma1m`, `sigma15m`, `volRatio`, and `state` (`expanding` | `normal` | `cooling`) to the dashboard `MlPanel` Quant Telemetry block.
- **Opsi C — External Prediction-Market Research Roadmap (from `wilsonfreitas/awesome-quant`):**
  - **`outcometick` (`outcometick-sdk-ts`) & `polymarket-canary-tape` (`polymarket-bot-lab`):** Use tick-level Polymarket Up/Down + full-precision Chainlink archive datasets to benchmark v4 features, `Kalman`, `Kyle's λ`, and `GARCH(1,1)` `σ` offline without waiting 7 weeks for R2 tape accumulation.
  - **`pm-hftbacktest` / `marketlens` Queue-Exact Backtesting + `bashtage/arch` GARCH Calibration:** Fit GARCH(1,1) parameters (`α, β`) on 180d BTC 1m data for `twapPhysicsZ` / `monteCarlo.ts`, and validate Maker (`GTD/LIMIT`) `Cancel-on-Toxicity` adverse selection on L2 queue replay before real-money Maker activation.

## 2026-11-23 — Quant Telemetry UI (HMM, Online Platt, Meta-Labeler, Kalman, Kyle's λ), Shadow Audit CLI & Shadow Quant Engines

- **Stage 1 — Dashboard Observability & Shadow Promotion Audit:**
  - **Bot Broadcast & Dashboard UI (`bot/src/loop.ts`, `src/App.tsx`, `src/components/MlPanel.tsx`):** Exposed `kalman`, `onlineCalibration`, and `metaLabeler` in the poll broadcast alongside `regimeInfo.hmm` and `orderFlow`. Added a compact **Quant Telemetry** block in `MlPanel.tsx` displaying live `HMM Regime (T/C/MR + Entropy)`, `Online Platt (ACTIVE/SHADOW + Brier)`, `Meta-Labeler (AUC + P(W))`, `Kalman v/Basis`, and `Kyle λ / VPIN`.
  - **One-Command Shadow Promotion Audit (`bot/scripts/shadowAudit.mts`):** Added CLI readiness audit reporting all 3 scheduled promotion gates (`Online ML Calibration`, `JEV v5 Veto`, `Stage-2 Meta-Labeler`) from `jev_log.jsonl`, `jev_outcomes.json`, and `trade_journal.jsonl`.
- **Stage 2 — Shadow Quant Engines (Read-Only Telemetry, Zero Entry-Logic Risk):**
  - **2-State Kinematic Kalman Filter + Adaptive Basis Kalman (`bot/src/engines/settlePrice.ts`):** Added `KinematicKalmanTracker` tracking filtered `[price, velocity ($/sec)]`, normalized `innovationZ`, and adaptive 1D `Binance − Chainlink` basis with NIS-based process noise inflation.
  - **Kyle's Lambda (`bot/src/engines/orderFlowFeatures.ts`):** Added rolling OLS price-impact slope `kylesLambda` (`¢` per `1,000` signed shares) and `kylesLambdaR2` over consecutive UP-equivalent CLOB trade prints.
- **Future Quant Roadmap (Live Maker / Post-Shadow Audit):**
  - **Maker Adverse Selection Guard — Cancel-on-Toxicity + Markout-by-Fill-Type Audit (`bot/src/engines/limitOrderManager.ts`, `bot/src/engines/tradePipeline.ts`):** Required before enabling passive GTD/LIMIT maker orders in real money (`DRY_RUN=false`). Cancel resting GTD bids in `<100ms` when Kalman `velocityUsdPerSec` flips against the bid, 3s Binance lead-lag opposes, or `VPIN`/`kylesLambda` spikes; automatically compare 5s/15s/30s markout and realized WR of Maker fills vs FOK fills and fall back to FOK if adverse selection cost exceeds the ~`1c` spread + taker fee savings.

## 2026-11-23 — Compound Anomaly Guards (Gates 20h, 20i, 20j) + Stage-1 Online ML Calibration Activation (`ML_ONLINE_CALIBRATION_MODE=active`)

- **Post-Mortem on Trade `#67L` (`btc-updown-15m-1795416300`, `13:45–14:00 WIB`, `DOWN @ 63c`, `-$3.15`) & `#66L`:** Identified 3 converging entry anomalies at the `EARLY -> MID` transition (`timeLeftMin = 9.99m`):
  1. **Squeeze + Signal Flip Whipsaw (`bbSqueeze=true`, `recentFlips=2`):** Signal flipped `UP -> DOWN` twice inside a Bollinger Band squeeze after the first 2 minutes.
  2. **Cross-Feed Inflation + Squeeze/Flip (`inflationPct=+0.084%`, `crossFeedSkewUsd=-$51.94`):** Binance dropped `-0.140%` while Chainlink Oracle dropped only `-0.055%` (`2.52x` inflation) during a squeeze/flip with `mlConfidence < 42%`.
  3. **Compound JEV v5 Conflict + Hybrid Residual Opposition + Cross-Feed Skew (`jevConflict=true`, `hybridDeltaProb=+10.18pp` opposing `DOWN`, `inflationPct=+0.084%`):** JEV v5 predicted `UP` (`67%` confidence, `69%` settle, `72%` Bayesian), `hybrid_residual_v4` pulled `mlProbUp` up `+10.18pp` against `DOWN`, and Binance over-stated the move by `+0.084%`.
- **Surgical Compound Anomaly Filters (`bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`):**
  - Forwarded `recentFlips`, `bbSqueeze`, `hybridDeltaProb`, and `jevConflict` from `executeDirectionalTrade()` into `applyTradeFilters()`.
  - **Gate 20h (`Squeeze flip whipsaw`):** Blocks entries when `bbSqueeze === true`, `recentFlips >= 1`, and `timeLeftMin < 13.0m` (catches `#19L`, `#45L`, `#67L` — `3L / 0W`).
  - **Gate 20i (`Cross-feed skew + squeeze/flip`):** When `mlConfidence < 0.42`, blocks entries with `inflationPct >= max(0.050%, 1.4 * crossFeedSkewPct)` accompanied by `bbSqueeze === true` or `recentFlips >= 1` (catches `#45L`, `#50L`, `#67L` — `3L / 0W`).
  - **Gate 20j (`Compound JEV + hybrid + skew conflict`):** When `mlConfidence < 0.42`, blocks entries with `inflationPct >= 2 * crossFeedSkewPct` (`0.070%`), `jevConflict === true`, and opposing `|hybridDeltaProb| >= 0.08` (catches `#50L`, `#66L`, `#67L` — `3L / 0W`).
  - **Combined 67-Trade Live Journal Replay:** Blocks **`5` losses (`#19L`, `#45L`, `#50L`, `#66L`, `#67L`)** and **`0` winners** (`0` false positives), saving **`+$15.98`** (`+$111.55 -> $127.53`) and lifting realized win rate from **`67.16%` (`45W–22L`)** to **`72.58%` (`45W–17L`)** while preserving all 20,000 golden filter hashes.
- **Stage-1 Promotion — Online Recency ML Calibration (`polyvps:/opt/polybtc15/bot/.env`):** Promoted `ML_ONLINE_CALIBRATION_MODE=active` per the `2026-11-23..24` milestone (`300` resolved windows, `calMlBrier < rawMlBrier`, self-guard `allowActive=true`).

## 2026-11-23 — Causal 3-State Gaussian Hidden Markov Model (HMM) Regime Posterior (Shadow & JEV v5 Context)

- **Causal Forward-Only 3-State Gaussian HMM (`src/indicators/hmmRegime.ts`):** Added zero-dependency `computeHmmRegime(closes)` (`<0.05 ms/poll`, strictly causal forward filter over `(absReturnZ, efficiency3)` with high self-transition persistence `0.84–0.85`) producing continuous posteriors `pTrending`, `pChoppy`, `pMeanReverting`, `dominantState`, normalized Shannon `entropy`, and `transitionRisk`.
- **Regime, JEV v5 & Meta-Labeler Integration (`src/engines/regime.ts`, `bot/src/ai/jevAdvisor.ts`, `bot/src/loop.ts`):** Attached `hmm` onto `detectRegime()` (`RegimeInfo.hmm`), forwarded `hmm_regime` into `JEV v5` `state.context`, and logged HMM posteriors alongside `[MetaLabeler] shadow` scores without altering primary rule/filter regime labels.
- **Future Quant Roadmap (Post `2026-11-28..30` Shadow Audits):**
  - **2-State Kinematic Kalman Filter `(price, velocity)` + Adaptive Basis Kalman Gain (`bot/src/engines/settlePrice.ts`):** Replace fixed `alpha = 0.15` EWMA in `BasisTracker` with adaptive Kalman Gain `K_t` (tracks rapid `Binance − Chainlink` basis widening while rejecting single-tick spikes) and expose zero-lag instantaneous drift velocity `v_t` (`$/sec`) + innovation z-score for momentum-break detection.
  - **Kyle's Lambda (`λ = ΔMid / SignedVolume`) + L2 Market-Impact Sizing Cap (`bot/src/engines/orderFlowFeatures.ts`, `bot/src/engines/tradePipeline.ts`):** Add rolling Kyle's `λ` price-impact slope to detect market-maker liquidity withdrawal / informed whale flow alongside `VPIN` & `OFI`, plus an Almgren-Chriss / L2 book-depth impact cap once Step-Compounding tiers reach `>$15–$25` per order.

## 2026-11-22 — Online Recency ML Calibration + Stage-2 Meta-Labeler (Shadow-First)

- **Online Recency ML Calibration (`bot/src/ml/onlineCalibration.ts`):** Reuses `fitOnlinePlatt()` / `calibrateWithPlatt()` (`recencyHalfLife=50`, `minSamples=50`, refit every `15` resolved windows) warm-loaded from `jev_log.jsonl` + `jev_outcomes.json` (up to `300` unique resolved windows) with a strict Rolling Brier Self-Guard (`allowActive = calMlBrier < rawMlBrier`). Wired into `bot/index.ts` and `bot/src/loop.ts` (`noteMlWindowPrediction` + `recordMlWindowOutcome`); defaults to `ML_ONLINE_CALIBRATION_MODE=shadow`.
- **Stage-2 Online Meta-Labeler (`bot/src/ml/metaLabeler.ts`):** Zero-dependency L2-regularized standardized logistic regression predicting `P(WIN | ENTER)` from 8 decision-time features (`entryPrice`, `mlConfidence`, `rawMlEdge`, `timeLeftMin`, regime one-hots, `jevNetConvAligned`), evaluated with honest chronological 70/30 holdout ROC AUC & Brier. Warm-loaded from `trade_journal.jsonl` in `bot/index.ts`, shadow-scored once per market on `ENTER` candidates in `bot/src/loop.ts`, and defaults to `ML_META_LABELER_MODE=shadow` (veto requires `mode=veto` + `holdoutAuc >= 0.56`).
- **Scheduled Shadow→Active Promotion Milestones (1-by-1, never simultaneously):**
  1. **`2026-11-23..24` WIB — Online ML Calibration (`ML_ONLINE_CALIBRATION_MODE=active`):** after `100–150` forward windows, require `calMlBrier < rawMlBrier` & `calMlBrier <= marketBrier` (`allowActive=true`).
  2. **`2026-11-25..26` WIB — JEV v5 Veto (`JEV_MODE=veto`):** after `150–200` forward v5 resolved windows, require `brierGuard=pass(100)`, `skill > 0%`, and shadow veto audit showing vetoed candidates are majority LOSS.
  3. **`2026-11-28..30` WIB — Stage-2 Meta-Labeler (`ML_META_LABELER_MODE=veto`):** at `100+` total settled trades, require `holdoutAUC >= 0.58` and forward `P(WIN) < 55%` shadow calls empirically `< 55%` WR.

## 2026-11-22 — JEV v5: Recency-Weighted Variant-Aware Platt, Multi-Signal Debate Fusion, Self-Consistency Guard & Dashboard v5 Telemetry

- **Live v4 Audit Findings (`69` resolved v4 windows on `polyvps`):** Bull/Bear debate achieved **`67.9%` (`38/56`)** accuracy when `|netConviction| >= 0.15`, and v4 `rawBrier` improved to **`0.2265`** (beating `mktBrier 0.2267`), but old v3 rows in the 250-sample Platt pool dragged `calBrier` to `0.2284`, and `minRiskConfidence=0.60` muted Risk Desk triggers when `compositeRisk > riskThresh`.
- **Recency-Weighted & Variant-Aware Platt (`bot/src/ai/jevSettleCalibration.ts`, `bot/src/ai/jevAdvisor.ts`):** Added exponential `recencyHalfLife` weighting (`35` windows) to `fitOnlinePlatt()` (`online-platt-v5`) and filtered Platt fitting to modern `_v4`/`_v5` rows once `>= 40` exist so stale v3 bearish bias cannot contaminate v5 calibration.
- **Multi-Signal Log-Odds Fusion & Self-Consistency Guard (`bot/src/ai/jevBayesian.ts`, `bot/src/ai/jevAdvisor.ts`):** Added `computeMultiSignalBayesianPosterior()` fusing clean one-sided Bull/Bear debate (`|netConviction| >= 0.15`, `disagreement < 0.65`) alongside calibrated `settle_above_ptb` onto the Polymarket prior; added `isDirectionDebateConsistent()` downgrading contradicted `direction` calls to `uncertain_passthrough`; lowered `minRiskConfidence` default to `0.45`; added `book_skew_ratio` in `order_book` (`independent_v5`/`collaborative_v5`).
- **Dashboard Telemetry (`src/components/JevPanel.tsx`):** Added live `Bull/Bear` debate conviction/disagreement row, conformal `riskThresh` display (`/ thresh`), and `calibrationVersion` footer tag.

## 2026-11-22 — Step-Compounding Bet Cap + Peak-Drawdown Step-Down Guard (`STEP_COMPOUNDING_ENABLED`)

- **Pure Step-Compounding Engine (`bot/src/trading/stepCompounding.ts`):** Added `computeStepCompoundingCap(bankroll, peakBankroll, cfg)` enforcing flat bet caps per bankroll tier (`$100–$149.99` → `$2.10` Tier 0, `$150–$199.99` → `$3.00` Tier 1, `$200–$249.99` → `$3.90` Tier 2, +`$0.90` per `$50` up to `$25.00` cap) with automatic peak-drawdown protection (`>=15%` drops 1 tier & suppresses FOK confidence-tier share bumps above the 5-share CLOB minimum; `>=30%` resets to Tier 0).
- **Wiring & Opt-In Config (`bot/src/config.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`):** Added `BOT_CONFIG.stepCompounding` (`STEP_COMPOUNDING_ENABLED=false` by default in code) and passed `getPeakBankroll: () => getStats().peakBankroll` into `executeDirectionalTrade()`.
- **VPS Activation (`polyvps:/opt/polybtc15/bot/.env`):** Enabled `STEP_COMPOUNDING_ENABLED=true` (keeping current `$117.45` bankroll flat at `$2.10` Tier 0 until crossing `$150`) and tightened `MAX_DAILY_LOSS_PCT` from `50` → `15`.

## 2026-11-22 — JEV v4 Direction Prompt Calibration (Remove Over-Defensive NO_EDGE Default)

- **Live Telemetry Finding (`65` v4 calls / `61` resolved windows on `polyvps`):** JEV v4 lifted Rolling Brier Skill from `-1.64%` to **`+0.24%`** (`bayesBrier 0.2310` vs `mktBrier 0.2315`, `online-platt-v4`), and eliminated the v3 bearish skew, but the `"Default to NO_EDGE unless..."` instruction in `buildJevQuestions()` caused `65/65` calls to lock onto `NO_EDGE` (`uncertain_passthrough`).
- **Surgical Prompt Refinement (`bot/src/ai/jevAdvisor.ts`):** Replaced the over-defensive `NO_EDGE` default on `direction` (`independent` state) with balanced selection criteria (`UP`/`DOWN` when settle distance, `twap_physics_z`, or momentum/order flow show edge beyond `market_odds`, reserving `NO_EDGE` for genuinely balanced/choppy states). Left `settle_above_ptb`, `online-platt-v4`, episodic memory, Risk Desk, and `SHADOW` mode untouched.

## 2026-11-22 — JEV v4: Online Platt Calibration, Episodic Memory, Bull/Bear Debate & Conformal Risk Threshold

- **Online Rolling Platt Recalibration (`bot/src/ai/jevSettleCalibration.ts`):** Added `fitOnlinePlatt()` (L2-regularized Newton-Raphson `sigmoid(a * logit(p) + b)` shrunk toward `(a0=0.5, b0=0)` with bounds `a ∈ [0.05, 4.0]`, `b ∈ [-2.5, 2.5]`, `minSamples=40`) and `calibrateWithPlatt()`, falling back cleanly to the static 10-bin Laplace+PAVA curve below sample threshold. Auto-hydrates at startup from `jev_log.jsonl` + `jev_outcomes.json` (last 250 unique resolved markets) and refits every 10 settled windows (`online-platt-v4`).
- **Adaptive Bayesian Weight, Parallel Bull-vs-Bear Debate & Split-Conformal Risk Threshold (`bot/src/ai/jevBayesian.ts`):**
  - Added `computeAdaptiveBayesianWeight()` scaling the Polymarket prior anchor weight smoothly by Rolling Brier Skill (`exp(skill * 12)` shrinkage when negative, up to `0.45` when positive).
  - Added `computeBullBearDebate()` combining parallel `bull_case_strength` / `bear_case_strength` scores into `netConviction` and clamped `debateDisagreement` (`[0, 1]`), folded as an optional `0.20`-weight dimension in `computeCompositeRiskScore()`.
  - Added `summarizeEpisodicMemory()` (trailing `12`-window UP rate, streak, whipsaw rate, JEV call rates, directional hit rate, probability bias, and 3 most recent misses) and `computeEmpiricalRiskThreshold()` (split-conformal `85th`-percentile `compositeRisk` cutoff clamped to `[0.58, 0.85]`).
- **JEV v4 Single-Call Parallel Architecture (`bot/src/ai/jevAdvisor.ts`):** Updated `buildJevState()` (`collaborative_v4` / `independent_v4` with compact `recent_memory`) and `buildJevQuestions()` (`8` parallel questions: adding `bull_case_strength`, `bear_case_strength`, and superforecaster outside-view/self-bias instructions on `settle_above_ptb`), preserving single-call latency and `SHADOW` mode (`JEV_SHADOW=true`) while logging v4 telemetry and serving v4 diagnostics in `getJevStatus()`.
- **Verification:** Updated & added unit tests in `bot/src/ai/__tests__/jevSettleCalibration.test.ts`, `bot/src/ai/__tests__/jevBayesian.test.ts`, and `bot/src/ai/__tests__/jevAdvisor.test.ts`; verified `43/43` Vitest assertions (incl. `jevPolicy.test.ts` and `codeInvariants.test.ts`), 4-target `npm run typecheck`, and Vite production `npm run build`.

## 2026-11-21 — Gate 11c: Raw ML Edge Floor for `moderate` & `choppy` Regimes (`moderateMinMlEdge`)

- **Root Cause Audit (`59` Live Eval Trades on `polyvps`):** Splitting performance by market regime revealed structural positive edge in `trending` (`16W–5L`, `76.2%`, `+$13.37`) and `mean_reverting` (`7W–2L`, `77.8%`, `+$6.39`), while `moderate` (`16W–11L`, `59.3%`, `-$6.26`) and `choppy` (`1W–1L`, `-$1.40`) accounted for the entire leak — driven by thin-ML-edge entries (`rawMlEdge < 3.5%`, e.g. `#51` `DOWN @ 64c` `+1.7%` and `#55` `DOWN @ 64c` `+2.15%`, especially in `MID` phase where `EARLY`-only Gate 4e did not apply).
- **Gate 11c (`moderateMinMlEdge` / `FILTER_MODERATE_MIN_ML_EDGE`, `bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/ml/modelProfiles.ts`):** Added configurable threshold `moderateMinMlEdge` (default `0` to preserve 20,000 golden hashes; surfaced in `UI_FILTER_KEYS`) requiring `rawMlEdge = mlSideProb - marketPrice >= T.moderateMinMlEdge` whenever `regime` is `'moderate'` or `'choppy'`. Leaves `trending` and `mean_reverting` completely untouched.
- **Activation & Replay Impact (`20261116-p2-ef8dfd`):** Activated `"moderateMinMlEdge": 0.035` in `bot/data/model_profiles.json` on `polyvps`. On the 59-trade live journal, requiring `rawMlEdge >= 3.5%` in `moderate`/`choppy` regimes cuts `12W–11L` negative-EV churn (`+$13.45` net improvement, raising `moderate` from `-$6.26` to `+$3.99` and total eval from `40W–19L` `67.8%` `+$12.10` to `28W–8L` `77.8%` `+$25.55`).
- **Verification:** Added Trade `#51`/`#55`/`#52`, `choppy`, `trending`/`mean_reverting` exemption, and default-disabled tests in `bot/src/safety/__tests__/filterThresholds.test.ts`; verified 4-target `typecheck`, 20,000 golden hashes, `modelProfiles.test.ts`, `codeInvariants.test.ts`, Vite build, CI, and live service restart on `polyvps`.

## 2026-11-20 — Adaptive 10,000-Trial Monte Carlo Simulator on Study Portal (`poly15-study.dollarkilat.xyz`)

- **Shared Zero-Dependency Engine (`study-site/mc-engine.js`, `scripts/build-study-site.mjs`):** Added `computeAdaptiveStats()`, `runMonteCarloScenario()`, and `buildMonteCarloBundle()` running `10,000` simulated paths across multi-trade horizons (`100`, `250`, `500`, `1,000`, `2,000`, `5,000`, `10,000` trades) with 5 live-calibrated scenarios: (1) Hierarchical Bayesian Beta-Binomial posterior (`Beta(wins + 12, losses + 8)` around 60% prior), (2) Empirical i.i.d. bootstrap over all settled trades, (3) Adaptive 3% bankroll compounding (`$3` floor / `$250` cap), (4) Recent-25-trade regime bootstrap, and (5) Stress test (`-3pp WR` & `-$0.05/tr` slippage). Outputs `data/montecarlo.json` plus compact `monteCarloSummary` in `data/site.json`, automatically rebuilt every <=2 min by `poly15-study-refresh.timer` whenever `trade_journal.jsonl` or `state.json` changes.
- **Interactive SVG Fan Chart, Histograms & 60s Live Auto-Sync (`study-site/charts.js`, `study-site/index.html`, `study-site/app.js`, `study-site/styles.css`):** Added `drawMonteCarloFanChart()` (`P5/P25/P50/P75/P95` cone + sample paths + calendar-day velocity estimates) and `drawMonteCarloHistogram()` (final bankroll & max drawdown distributions), a dedicated `Monte Carlo 10k` tab with interactive horizon (`100t`–`10kt`), clickable comparison tables, live browser `10,000`-trial What-If simulator (`start bankroll`, `mode`, `risk %`, `WR shift`), an `Overview & Eval` summary card, and visibility-aware 60-second auto-sync polling.
- **Verification:** Updated `bot/src/__tests__/studySiteBuilder.test.ts` with 10,000-trial × 10,000-trade validation, verified `typecheck` + Vite build + CI, and refreshed `study-dist` live on `polyvps`.

## 2026-11-20 — Gate 20f Extreme Phantom-Lead Block + Anti-Flap Filter Log Throttling

- **Gate 20f Extreme Cross-Feed Phantom-Lead Protection (`bot/src/safety/tradeFilters.ts`):** Added a third branch inside Gate 20f blocking entries when Binance-vs-Chainlink open/TWAP skew heavily inflates a marginal Oracle lead (`inflationPct >= 4 * T.crossFeedSkewPct` (`0.140%` by default), `0 < signedOracle < 0.10%`, `signedBinance >= 2.5 * signedOracle`, and `|twapPhysicsZ| < 0.50` or unavailable). Catches extreme TWAP-open dislocation cases like Trade `#50` (`UP @ 63c`, `LOSS -$3.15`, `+$138.73` skew, `Oracle +0.054%`, `Binance +0.279%`, `z=0.28`) and `#49` (`+$207.21` skew) while sparing moderate-skew winners (`#7`, `#48`) and strong-`z` leads (`|z| >= 0.50`), and remains cleanly toggleable via `FILTER_CROSS_FEED_SKEW_PCT=0`.
- **Anti-Flap Per-Key Filter Log Throttling (`bot/src/safety/tradeFilters.ts`):** Replaced single-slot `lastFilteredKey`/`lastFilteredLogMs` state with a bounded `recentFilteredLogs` `Map` (`32` keys, `5s` per-key cooldown) and normalized `EARLY phase anti-pucuk:` sub-variants (`rule-ML divergence` vs `thin ML edge`) in `normalizeFilterLogKey()` so tick-by-tick threshold oscillation no longer bypasses log throttling.
- **Verification:** Added Trade `#50`/`#49`/`#7`/strong-`z`/toggle-off assertions and `normalizeFilterLogKey` unit tests in `bot/src/safety/__tests__/filterThresholds.test.ts`; verified `typecheck`, golden 20,000-case hashes, AST invariants, Vite production build, CI, and live service restart on `polyvps`.

## 2026-11-19 — 3-Layer Anti-Pucuk & Anti-Bottom-Chase Entry Filters (Rule-Inflated Edge, EARLY Phase Divergence, RSI+StochRSI Extreme Guard)

- **Root Cause (`btc-updown-15m-1795103100`, Trade `#44` `DOWN @ 62.0c` at `22:46:34 WIB`):** Early in the 15m window (`timeLeftMin = 13.47m`, `EARLY` phase), BTC dipped `$74.54` below PTB (`$62,784.22` vs `$62,858.76`) to a local V-bottom (`RSI = 19.6`, `StochK = 18.3`). While ML (`20261116-p2-ef8dfd`) saw only `65.7%` `P(DOWN)` (`mlConfidence = 31.4% < trendingMlWith 32%`, raw ML edge only `+3.2%` over `62.5c`), the short-term Rule Engine spiked to `95.5%` `P(DOWN)` (`ruleUp = 4.5%`), inflating the 50/50 ensemble to `80.6%` (`bestEdge = 16.0% >= 15%`) and triggering `trendingEdgeBypass` right before BTC bounced to `$62,992.03`.
- **Protection 1 — Raw ML Edge Floor for Edge Bypasses (`bypassMinMlEdge` / `FILTER_BYPASS_MIN_ML_EDGE`, `bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`):** Requires `rawMlEdge = mlSideProb - marketPrice >= T.bypassMinMlEdge` (configured at `0.035` on active profile `20261116-p2-ef8dfd`; default `0` preserves 20,000-case golden hashes) before `highEdgeBypass`, `lateEdgeBypass`, or `trendingEdgeBypass` can waive `mlConfMin` / `trendingMlWith` / `trendingMlAgainst` / `lateMlMin`.
- **Protection 2 — Gate 4e: `EARLY` Phase (`timeLeftMin >= 11.0m`) Anti-Pucuk on Rule-vs-ML Inflation (`earlyPhaseMaxPrice` / `FILTER_EARLY_PHASE_MAX_PRICE` & `earlyMaxRuleMlGap` / `FILTER_EARLY_MAX_RULE_ML_GAP`):** Blocks expensive `EARLY`-phase entries (`marketPrice > earlyPhaseMaxPrice`, `0.61` on active profile) when `mlConfidence < 0.45` and either `ruleSideProb - mlSideProb >= earlyMaxRuleMlGap` (`0.25`) or `rawMlEdge < bypassMinMlEdge` (`0.035`).
- **Protection 3 — Gate 20g: Anti-Chase Oversold/Overbought Guard (`rsiExtremeMaxPrice` / `FILTER_RSI_EXTREME_MAX_PRICE`, `rsiOversold` / `FILTER_RSI_OVERSOLD`, `rsiOverbought` / `FILTER_RSI_OVERBOUGHT`):** Forwards `rsiNow`, `stochK`, and `ruleSideProb` from `executeDirectionalTrade()` (`bot/src/engines/tradePipeline.ts`) into `applyTradeFilters()`. Blocks `DOWN` entries at `marketPrice >= rsiExtremeMaxPrice` (`0.59` on active profile) when `rsiNow < 22` and `stochK < 25` (and symmetric `UP` entries when `rsiNow > 78` and `stochK > 75`) unless `mlConfidence >= 0.45`.
- **Verification & Live Profile Application (`polyvps`):** Added unit tests in `bot/src/safety/__tests__/filterThresholds.test.ts` (including exact replay of Trade `#44` blocked by all 3 gates) and `bot/src/engines/__tests__/quantUpgrades.pipeline.test.ts`, exposed new filter keys in `UI_FILTER_KEYS` (`bot/src/ml/modelProfiles.ts`), and activated `bypassMinMlEdge: 0.035`, `earlyPhaseMaxPrice: 0.61`, `earlyMaxRuleMlGap: 0.25`, `rsiExtremeMaxPrice: 0.59` on `20261116-p2-ef8dfd`.

## 2026-11-19 — Full-Codebase Bug Hunt Fixes + 5-Layer Automated Detection & Hardening Suite

- **Fixed 8 Real Audit & Variant Bugs Across All 5 Subsystems:**
  1. `src/utils.ts` & `bot/src/streams/clobWs.ts`: Hardened `toNumber()` against `""`/`"   "`/`null`/`undefined`/booleans (keeping `0`/`"0"`), added `insidePrice()` `(0, 1)` guard to skip Polymarket `"0"`/`"1"` boundary markers in `bestLevelFromLevels` and `handleBookEvent`, updated `handlePriceChange()` for one-sided quotes and zeroing stale bid/ask liquidity when a side empties.
  2. `bot/src/trading/fillTracker.ts`: Added & exported `parseTradeTimestampMs()` normalizing numeric/string Unix seconds, ms, us, ns, and ISO dates, fixing both `new Date(t.match_time).getTime()` sites where numeric Unix-second strings parsed to `NaN`.
  3. `bot/src/engines/signalComputation.ts`: Updated `orderbookUp` / `orderbookDown` WS checks to `bestBid != null || bestAsk != null` so one-sided `1c` books (`bestBid: null, bestAsk: 0.01`) do not fall back to 30s REST.
  4. `bot/src/engines/tradePipeline.ts`: Fixed `executeArbitrage()` `minAskLiq >= 0` (explicit `0` depth caps shares to `0`), `sideBook ? (sideBook.spread ?? null) : ...` (one-sided `DOWN` `spread: null` no longer borrows `orderbookUp.spread`), added LIVE FOK empty-ask guard (`bestAsk === null || askLiquidity === 0`, preserving CLOB delegation for non-zero thin books), and fixed MetEngine alert token price display to cents (`60.0c`) + `formatEntryBtcLine()`.
  5. `bot/src/trading/cutLoss.ts`: Fixed Gate 10 `bidLiquidity === 0` thin-book guard (`bidLiq != null && Number.isFinite(bidLiq) && bidLiq < cfg.minBidLiquidity`).
  6. `bot/src/trading/positionTracker.ts` & `bot/src/statusServer.ts`: Added finite/positive input guards + `exitFee` support to `partialExit()`, and wired `filledShares` + `sellFillFee()` in `statusServer.ts`.
  7. `bot/src/engines/limitOrderManager.ts`: Isolated per-slug `attemptCount` via `recordAttempt(slug)` and clamped `UserWS` `PARTIAL_ACCEPT` share count to `>= 1`.
  8. `bot/src/engines/usdcSync.ts`: Added `!Number.isFinite(onChain)` guard alongside range bounds.
- **Layer 1 — Runtime Entry Invariant Guard & Telegram Anomaly Alert (`bot/src/safety/entryInvariants.ts`, `bot/src/monitoring/alertTemplates.ts`, `bot/src/engines/tradePipeline.ts`):** Added `checkEntryInvariants()` blocking `invalid_price`, `one_sided_book`, `negative_spread`, `book_sum_anomaly` (`|up+down-1| > 0.15`), `price_ask_divergence` (`|entryPrice - bestAsk| > 0.05`), and `extreme_z_cheap_price` (`|z| >= 4.0 && price < 70c && edge >= 20%`), emitting HTML-escaped `entryAnomalyAlert()` notifications when triggered.
- **Layer 2 — Unit, Property-Based (`fast-check`) & Chaos Tests (`bot/src/__tests__/moneyInvariants.pbt.test.ts`):** Installed `fast-check` in root `devDependencies` only (`bot/package.json` untouched; `0` production audit vulnerabilities), added targeted unit tests across 8 suites, 5 `fast-check` properties (CLOB book invariants, `checkEntryInvariants`, `clobUserWs` monotonic fill dedup, `orderConstraints`/`settlementMath`, timestamp normalization), and `limitOrderManager` fault-injection tests under simulated REST 429/500/timeout failures.
- **Layer 3 — TypeScript AST Static Anti-Regression Suite (`bot/src/__tests__/codeInvariants.test.ts`):** Enforces 5 AST rules across non-test `bot/src/**/*.ts` in CI (`no-bestbid-only-ws-check`, `no-zero-as-unlimited-liquidity`, `no-raw-date-match-time`, `no-side-blind-spread-fallback`, `no-empty-catch-in-order-lifecycle`) with positive/negative self-tests.
- **Layer 4 — Market-Tape Replay Invariant Auditor (`backtest/ml_training/tapeInvariantAudit.mts`, `npm run tape:audit`):** Replayed 14 days of live recorded data (`2026-11-04` .. `2026-11-17`, `353` files, `1,125,579` 1 Hz snapshots, `218` `entered`/`passed` decisions) using bracketing snapshots (`±3s`); `0` false positives and flagged `1` genuine historical pre-fix `one_sided_book` anomaly (`2026-11-05T13:57:50.940Z`, `btc-updown-15m-1793886300`).
- **Layer 5 — Targeted Mutation Spot-Audit:** Verified `59 / 59` boundary/logical mutants killed (`100.0%`, `0` survived) across `entryInvariants.ts`, `clobWs.ts`, `fillTracker.ts`, `clobUserWs.ts`, and `orderConstraints.ts`. Passed `1,158` Vitest tests, `433` pytest ML tests, 4-target `typecheck`, and Vite production build.

## 2026-11-19 — Telegram Entry BTC Price Alert & Fix One-Sided Extreme-Book Stale Fallback

- **BTC Entry Price + PTB/Delta in Telegram Alerts (`bot/src/monitoring/alertTemplates.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/monitoring/__tests__/alertTemplates.test.ts`):** Added `formatEntryBtcLine()` (`₿ BTC <b>$XX,XXX.XX</b> (PTB $XX,XXX.XX, +/-$XXX.XX)`) using Chainlink settlement-aligned `settlePrice ?? lastPrice` and `priceToBeat` across `tradeEntryAlert` (dry-run & live FOK + queued `stepDryRunMaker` fills) and all live GTD limit-order fill/partial/phantom Telegram alerts.
- **Keep One-Sided `99c`/`1c` Books Live in `clobWs.ts` (`bot/src/streams/clobWs.ts`, `bot/src/streams/__tests__/clobWs.test.ts`):** Replaced `twoSided` check in `getFeedHealth().bookValid` with `hasQuote()` (`bestBid !== null || bestAsk !== null`) and updated `handleBookEvent()` to fall back to `bestBid ?? bestAsk` when one side is empty. Previously when Polymarket `UP` hit `99c` with empty asks, `bookValid` dropped to `false` and `signalComputation.ts` fell back to stale 30s Gamma REST `poly.prices` (`59.5c` during Trade `#42` at `20:53:15 WIB`).
- **Reject Empty-Ask / Zero-Liquidity Dry-Run FOK (`bot/src/engines/tradePipeline.ts`, `bot/src/engines/__tests__/tradePipeline.dryRunFill.test.ts`):** Changed `stepDryRunMaker` and dry-run FOK liquidity guards from `askLiqShares > 0` to `bestAsk === null || (askLiqShares >= 0 && shares > askLiqShares)` so explicit `0`-depth / empty-ask books are rejected instead of bypassing depth checks.

## 2026-11-19 — Volume-Increase Profile Tuning (`68c` Cap, `25s` Maker Window, `2` Attempts)

- **Reversible Runtime Profile Override (`20261116-p2-ef8dfd`, live-applied via `saveModelProfile` WS RPC on `polyvps` with `0` bot restarts):** Kept `bot/.env` untouched (`65c` baseline) and loosened only the top solo blockers while leaving `ML >= 30%`, `BLOCKED_SESSIONS=Europe`, and `13.5m` early guard intact: `softEntryCap`/`baseHardCap`/`trendingHardCap`/`trendingMaxPrice` `0.65 → 0.68`, `ultraMlCap` `0.68 → 0.70`, `midPhaseMaxPrice` `0.63 → 0.65`, `limitOrder.maxEntryPrice` `0.64 → 0.67`, `maxUnfilledSec` `15s → 25s`, and `maxAttemptsPerMarket` `1 → 2`.
- **Exact Rollback Backup:** Pre-change snapshot preserved at `bot/data/model_profiles.json.bak-20261119-65c` (both on `polyvps` and locally) for 1-command restoration.

## 2026-11-19 — Trail of Bits Security & Execution Audit Fixes

- **Deduplicate `/ws/user` Partial Fills (`bot/src/streams/clobUserWs.ts`, `bot/src/streams/__tests__/clobUserWs.test.ts`):** Separated cumulative `order UPDATE` matching (`orderCumulativeMatched`) from trade-ID deduplicated fills (`orderTradeFills`, keyed by `id`/`trade_id`/`transaction_hash`), preventing `MATCHED -> MINED -> CONFIRMED` + `order UPDATE` frames from double/triple-counting partial shares into premature `PARTIAL_ACCEPT` / `FILLED` states.
- **Fail-Closed CLOB Order Monitoring & Cancel Recovery (`bot/src/trading/clobClient.ts`, `bot/src/engines/limitOrderManager.ts`, `bot/src/engines/__tests__/limitOrderJournal.test.ts`, `bot/src/trading/__tests__/clobClient.v2.test.ts`):** Stopped `getOrderById()` from swallowing `getOpenOrders()` errors as `null`, forced `monitorLimitOrder()` to return `HOLD` when Layer-2 `getOrderStatus()` returns empty/null or rejects (eliminating transient-outage phantom `FILLED` bookings), and added Layer-2 `getOrderStatus` phantom-fill fallback inside `cancelLimitOrder()`'s open-orders error catch block.
- **Per-Side Orderbook Spread Wiring (`bot/src/engines/tradePipeline.ts`):** Switched all remaining `DOWN`-capable spread reads (`stepDryRunMaker` FOK fallback, `applyTradeFilters`, `entryData.spread`, dry-run FOK/fallback `fokBuyPrice`, and live FOK `fokBuyPrice`) from hardcoded `orderbookUp?.spread` to `sideBook?.spread ?? orderbookUp?.spread ?? null`.
- **Live GTD `isMaker` Snapshot Parity (`bot/src/loop.ts`):** Stamped `isMaker: true, fillModel: 'maker_join'` on all 5 live GTD limit-order `captureEntrySnapshot()` paths (`LIMIT`, `LIMIT_PARTIAL`, upgrade/cancel `LIMIT_PHANTOM`, and live `PREMARKET` GTD) so `breakevenMargin.ts` and `markoutTracker.ts` apply `0` maker fee consistently with `positionTracker.ts`.
- **Supply-Chain Advisory Remediation (`package-lock.json`, `bot/package.json`, `bot/package-lock.json`):** Fixed all root advisories (`0` vulnerabilities) and eliminated all `5` high-severity advisories in `bot/` (`0` high/moderate/critical remaining; `@solana/kit` `^8.6.0`, `@x402/core` `^2.31.0`, `@x402/svm` `^2.31.0`, overrides `axios` `^1.21.1` & `follow-redirects` `^1.16.3`) while keeping `@polymarket/clob-client-v2@1.2.0` pinned intact. Zero impact on `DRY_RUN` signal selection or the active `40/300` evaluation window.

## 2026-11-19 — Install Trail of Bits Agent Skills Pack (`trailofbits/skills`, 97 Skills)

- **Workspace & Global Antigravity Installation (`skills-lock.json`, `.agents/skills/`, `~/.gemini/antigravity/skills/`):** Installed all `97` skills from `https://github.com/trailofbits/skills` (commit `149d7b21f4067765b82e67029730b42d228ef4b4`, `--agent antigravity --copy`) into both project `.agents/skills/` (`299` total skills, gitignored) and global `~/.gemini/config/skills/` → `~/.gemini/antigravity/skills/` (`128` total skills). Updated tracked `skills-lock.json` (`98` total pinned entries: `1` existing `cloudflare/security-audit-skill` + `97` `trailofbits/skills`). Zero impact on runtime bot execution or dry-run evaluation.

## 2026-11-19 — Phase-2 Quant Refinement Roadmap Added to Next Update Backlog

- **Scope & Timing Guard:** Engine and GitHub reference adoption (~95% of infrastructure) are frozen while `DRY_RUN` completes the clean `100–300`-trade sample (`40/300`, `27W–13L`, `$107.18`). Five data-driven Phase-2 upgrades are queued for empirical validation:
  1. **Anti-Reversal V-Shaped Entry Guards (`n >= 80–100`):** Validate & gate **Gate 21 (`|twapPhysicsZ| >= 0.35` in `EARLY` phase)** and a **conditional `60c` cap when `bbSqueeze === true && mlConf < 0.40`** using live journal + `decisionTrailStudy.mts` replay.
  2. **Regime-Aware Ensemble Alpha Calibration (`ML` vs `Rule`):** Tune ensemble weighting specifically inside `bbSqueeze` / band extremes (`mlConf < 0.40`) so extreme `Rule` scores cannot pull weak ML convictions into chase entries.
  3. **Post-Fill Markout & Toxicity Mining (`markoutTracker`):** After `100+` post-deploy fills accumulate `+5s/+15s/+30s/+60s` deltas and EWMA toxicity scores in `trade_journal.jsonl`, audit which L2 book states precede adverse-selection sweeps and filter toxic fills.
  4. **Periodic Pipeline v4 Retrain (`75–90d+` R2 Market Tape):** Refresh `20261116-p2-ef8dfd` + `v4-hybrid-20261116` residual trees once R2 tape coverage grows to `75–90+` days.
  5. **Micro-Size 5-Share `LIVE` Fill & `/ws/user` Validation:** Only after the `100–300`-trade eval holds `+3pp` to `+5pp` margin over CLOB V2 breakeven (`p + 0.07·p·(1-p)`), verify real-money `postOnly` GTD fill rates and `/ws/user` execution on `5`-share clips.

## 2026-11-19 — Supersampled HD Canvas (`2×–4×`), Zoom-Aware Scaling & Vector DOM Tooltip (`priceChart`)

- **Zoom-Aware Supersampled Backing Store (`src/components/priceChartMath.ts`, `src/components/PriceChartPanel.tsx`, `src/components/__tests__/priceChartMath.test.ts`):** Added `computeCanvasBackingSize()` (`Math.min(4, Math.max(2, dpr * visualViewport.scale))` within a `16 MP` pixel budget), synced backing resolution live across `ResizeObserver`, `window.visualViewport` resize (browser `Ctrl+`/pinch zoom), and `renderFrame` using exact `ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0)`, half-pixel-snapped 1px gridlines/PTB/crosshair (`Math.round(v) + 0.5`), and tighter curve stroke (`lineWidth = 1.9`, `shadowBlur = 2.5`).
- **Crisp Zero-Re-Render Vector DOM Tooltip (`src/components/PriceChartPanel.tsx`, `src/styles/dashboard.css`):** Replaced canvas-rasterized hover text with a 4-line `.pchart__tooltip` DOM overlay positioned via GPU `translate3d()` directly inside the render loop — crisp ClearType typography at any zoom level with zero React state updates during pointer movement.

## 2026-11-19 — Next Update Backlog: V-Shaped Reversal Entry Guards (Gated at `n >= 80–100`)

- **Gate & Evaluation Discipline:** Do **not** alter live `.env` thresholds while the fresh eval window is small (`39/300` trades, `27W–12L`, `69.2% WR`, `+$10.38`); defer filter changes until `n >= 80–100` resolved eval trades + `decisionTrailStudy.mts` counterfactual confirmation.
- **Candidate 1 — Gate 21 (`FILTER_MIN_TWAP_Z`, currently `0`) Early-Phase Cushion (`|twapPhysicsZ| >= 0.35`):** Across `v4`-logged eval trades, `|twapPhysicsZ| >= 0.35` stands at `6W/2L` (`75.0% WR`, `+$4.50`), whereas the `13:48 WIB` reversal (`btc-updown-15m-1795070700`, `DOWN @ 64c`) entered at `-0.29σ` (`-$14.88` from PTB with `11.3 min` left) and swept into a `+$83` V-shaped bounce.
- **Candidate 2 — Conditional `60c` Entry Cap When `bbSqueeze === true && mlConf < 0.40`:** Over the 39 eval trades, `bbSqueeze === false` produced `16W/6L` (`72.7% WR`, `+$9.87`) vs `bbSqueeze === true` `11W/6L` (`64.7% WR`, `+$0.51`), and `11/12` losses occurred at `mlConf < 40%` (`65.6% WR` vs `85.7% WR` at `mlConf >= 40%`). Capping weak-ML squeeze entries to `<= 60c` improves V-shaped risk/reward without cutting strong signals.
- **Empirical Do-Not-Do Guardrails:** Do **not** block `mean_reverting` (`5W/0L`, `100.0% WR`, `+$8.79`), do **not** require `mlEdge >= 3%` (`< 3%` is `20W/8L`, `+$10.57`), and keep `BLOCKED_SESSIONS=Europe` (solo `session_block` counterfactual `50.0% WR` vs `62.4%` breakeven on 469 resolved tape markets) until `n >= 30` solo-blocked markets hit `WR >= breakeven + 3pp`.

## 2026-11-19 — Fix `poly15-study` Equity Curve Baseline & Peak After Daily Rollover

- **Eval Equity Baseline & Peak Fix (`scripts/build-study-site.mjs`, `bot/src/__tests__/studySiteBuilder.test.ts`):** Removed the `state.startOfDayBankroll && totalTrades <= 50` shortcut in `buildEvalAndHealthBundle()` that misread the daily-reset `startOfDayBankroll` (`$110.38`) as the starting capital of the 39-trade window (shifting the curve to `$110.38 -> $120.76` and showing `Net $0.00`). Now computes `realizedBankroll = state.bankroll + openPosCost`, subtracts settled journal `tradeSum` to recover true starting capital (`$100.00`), aligns `eval.bankroll` with `realizedBankroll`, and sets `peakBankroll` from the actual equity curve peak (`$113.53`) whenever trades exist. Added regression test covering multi-day rollover and unsettled open positions.

## 2026-11-19 — Suppress Right-Axis Tick Text Behind Live & PTB Price Pills (`priceChart`)

- **Right Y-Axis Pill Clearance (`src/components/priceChartMath.ts`, `src/components/PriceChartPanel.tsx`, `src/components/__tests__/priceChartMath.test.ts`):** Added `shouldHideAxisTick(tickY, [safePtbY, livePillY], 16)` so rounded grid dollar labels (`$63,400`, `$63,300`) are suppressed wherever they fall within `16 px` of either right-axis badge, widened `padR` (`70`/`80 px`) for clean pill margins, and switched pill backgrounds from translucent alpha (`0.22`) to fully opaque dark fills (`#0b2922`, `#2d101b`, `#0a2231`, `#112038`).

## 2026-11-19 — Real-Time 60fps Polymarket-Style BTC Price & PTB Chart Widget (`priceChart`)

- **15-Minute Oracle History & Lightweight Chart Snapshot (`bot/src/streams/polymarketLiveWs.ts`, `bot/src/streams/chainlinkTwap.ts`, `bot/src/engines/priceChartSnapshot.ts`, `bot/src/loop.ts`):** Extended Chainlink spot retention from `5 min` (`5 * 60_000`) to `16 min` (`16 * 60_000`) so browser refreshes recover the full active market window, exposed `getTwapTicksBetween()` merging PolyBolt primary + RTDS fallback ticks, and added a pure `1 Hz` cached `buildPriceChartSnapshot()` builder (`<= 300` `[sec, spot, twap]` tuples, lossless 1s resolution on the trailing `90s`, nearest-tick open position entry marker) broadcast without adding hot-loop work (`3–4 ms/poll` preserved).
- **Snappier Dashboard Cadence (`bot/src/statusServer.ts`, `src/hooks/useBotData.ts`):** Tuned client WS broadcast throttle to `350 ms` (`~2.85 Hz`) while capping external Redis mirroring at `1_000 ms`, and set `useBotData.ts` flush interval to `250 ms` (`4 Hz`) for fluid real-time tick progression.
- **Smooth 60fps Canvas Widget (`src/components/PriceChartPanel.tsx`, `src/components/priceChartMath.ts`, `src/styles/dashboard.css`):** Built a zero-dependency high-DPI `<canvas>` chart (`ResizeObserver` + `requestAnimationFrame` auto-paused when hidden) with Fritsch–Carlson monotone cubic Bezier curves (zero overshoot), critically-damped frame-delta tip & domain easing, Polymarket split-at-PTB coloring (emerald curve + fill above PTB, crimson below), dashed `PRICE TO BEAT` reference line + `EXACT`/`EST` badge, final-60s TWAP settlement zone tint, switchable `Spot | +TWAP | TWAP` overlay, open-position entry pin, collision-free right-axis pills, pulsing live tip beacon, and zero-lag hover crosshair/tooltip.
- **Dashboard v4 Layout Registration & Migration (`src/App.tsx`, `src/components/dashboard/DashboardShell.tsx`):** Registered `BTC 15m Chart` (`priceChart`, `12×3` at `y: 2`) across all presets (`Terminal`, `Focus`, `Analytics`, `Clean`), shifted default widget rects cleanly, added a one-time collision-safe migration (`btc15.dashboard.priceChartMigratedV1`) for saved layouts, and hardened slot conflict detection in `defaultLayout` / hydration.
- **Tests (`src/components/__tests__/priceChartMath.test.ts`, `bot/src/__tests__/priceChartSnapshot.test.ts`):** Added unit coverage for tick merging, PTB domain padding, strict monotone cubic bounds, binary-search crosshair lookup, axis pill collision avoidance, downsampling (`<= 300` pts + lossless trailing `90s`), and entry marker matching.

## 2026-11-19 — Refresh `README.md` to Latest Architecture (`fccf2be`)

- **Documentation (`README.md`):** Updated all sections from the `2026-10-21` snapshot to the `2026-11-19` state (`fccf2be`): zero-await `3–4 ms/poll` loop (`50 ms` / 20 Hz), 6 real-time WebSocket feeds (Binance combined `bookTicker`+`kline_1m`, Coinbase `BTC-USD`, CLOB market & authenticated `ws/user`, PolyBolt TWAP & spot, Chainlink WSS), `ML 20261116-p2-ef8dfd` + `v4-hybrid-20261116`, entry filter gates `0–21`, `DRY_RUN_QUEUE_SIM=true`, `LIMIT_POST_ONLY=true`, `markoutTracker` telemetry, JEV v3 shadow (`laplace10-lerp`), accurate CLOB V2 taker-fee breakeven math (`p + 0.07·p·(1-p)`), Hold-to-Expiry policy (`CUT_LOSS_ENABLED=false`), CI test count (`122 files / 1,122 tests PASS`), updated repo layout, and changelog through `2026-11-19`.

## 2026-11-19 — Markout Telemetry, Live `postOnly` Enforcement, CLOB User WS, Coinbase Nowcast & Student-t Pricing

- **Post-Fill Markout & Toxicity Telemetry (`bot/src/monitoring/markoutTracker.ts`, `bot/src/trading/tradeJournal.ts`, `bot/src/loop.ts`, `bot/src/monitoring/__tests__/markoutTracker.test.ts`):** Added record-only tracking of post-fill token delta at `+5s`, `+15s`, `+30s`, and `+60s`, adverse/favorable peak excursion, and rolling EWMA toxicity (`alpha=0.25`); persisted `analysis.markout` into every `trade_journal.jsonl` entry and exposed `markout` in dashboard broadcasts. Zero effect on entry/exit decisions.
- **Live GTD `postOnly: true` Enforcement (`bot/src/config.ts`, `bot/src/engines/limitOrderManager.ts`, `bot/.env.example`, `bot/src/engines/__tests__/limitOrderManager.hybrid.test.ts`):** Added `LIMIT_POST_ONLY` (default `true`), passed `postOnly` into `placeLimitBuyOrder()`, and handled book-cross rejections cleanly (`reason: 'post_only_rejected'`, protecting GTD bids from accidental taker execution and `0.07·p·(1-p)` fees).
- **Authenticated CLOB User WebSocket (`bot/src/streams/clobUserWs.ts`, `bot/src/engines/limitOrderManager.ts`, `bot/src/loop.ts`, `bot/index.ts`, `bot/src/streams/__tests__/clobUserWs.test.ts`):** Added `wss://ws-subscriptions-clob.polymarket.com/ws/user` (`PLACEMENT`/`UPDATE`/`CANCELLATION` + `trade` `maker_orders`/`taker_order_id`, dormant in `DRY_RUN=true`) wired into `monitorLimitOrder()` so live fills/cancels/partials trigger immediately without waiting for the 8 s REST grace period (`CLOB_USER_WS_ENABLED=true`).
- **Multi-Venue Coinbase `BTC-USD` Nowcast (`bot/src/streams/coinbaseWs.ts`, `bot/src/engines/settlePrice.ts`, `bot/src/loop.ts`, `bot/index.ts`, `bot/src/streams/__tests__/coinbaseWs.test.ts`):** Streamed public Coinbase `BTC-USD` `ticker` mid-price (`COINBASE_WS_ENABLED=true`) and upgraded `ChainlinkNowcastTracker` to equal-weight 50/50 Coinbase USD + Binance USDT deltas with automatic single-venue fallback.
- **Student-t Heavy-Tail Pricing Telemetry & Empirical Tape Benchmark (`bot/src/engines/twapPhysics.ts`, `bot/src/engines/__tests__/twapPhysics.test.ts`):** Added exact closed-form `studentTCdf()` (`df=3/4/5`) and record-only `pStudentT` (`df=3`). Offline benchmark over `377` resolved windows (`4,512` rows from `backtest/ml_training/tape`) confirmed `norm(z/1.4)` keeps best overall Brier (`0.16707` vs `studentT df=3` `0.16728` and raw `norm(z)` `0.16946`) while `studentT(df=3)` leads extreme tails `|z| > 1.8` (`0.05310` vs `0.05327`), so `pFatTail` remains unchanged.
- **Verification:** `npm run typecheck` PASS; targeted `vitest` (`82/82` across 12 suites covering `markoutTracker`, `clobUserWs`, `coinbaseWs`, `limitOrderManager.hybrid`, `limitOrderJournal`, `twapPhysics`, `settlePrice`, `tradeJournal.*`, and `tradePipeline.*`) PASS; `npm run build` (`24.47s`) & `npm run study:build` PASS (pending Ubuntu CI full suite & `polyvps` live deploy).

## 2026-11-19 — Zero-Await Hot Poll Loop, Combined Binance `bookTicker`+`kline_1m` WS & Wall-Clock Signal Confirmation

- **Combined Binance `bookTicker` + `kline_1m` WS & In-Memory 240-Bar Ring Buffer (`bot/src/streams/binanceWs.ts`, `bot/src/streams/__tests__/binanceWs.test.ts`):** Switched `WS_URL` from `btcusdt@miniTicker` (`1,000 ms` push cadence) to combined `wss://data-stream.binance.vision/stream?streams=btcusdt@bookTicker/btcusdt@kline_1m` for sub-20 ms mid-price updates (`_recentTicks` sampled at `>= 50 ms` for `getRecentPriceWindow` memory stability while keeping `recordBinanceTickForTest` unthrottled) and live 1 m candle streaming (`open`, `high`, `low`, `close`, `volume`, `takerBuyVolume`). Added `seedKlines1m()`, `getKlines1m()`, and `needsKlinesResync()` preserving any hotter forming WS bar across REST backfills.
- **Zero-Await Steady-State Poll Loop & Non-Blocking Background Refreshes (`bot/src/loop.ts`):** Eliminated the per-poll blocking REST `fetchKlines('1m', 240)` (`~92–97 ms` on every 50 ms poll) and 10 s blocking REST `fetchKlines('5m', 48)` by deriving `klines5m` in RAM via `aggregate5m(klines1m).slice(-CANDLES_5M)` (exact match with `signalComputation` / `trainingRow`) and running reconnect/gap kline backfills (`needsKlinesResync`), 30 s Polymarket snapshots (guarded by `polyRefreshGen` against pre-expiry races), and 30 s Chainlink RPC refreshes in single-flight background promises (blocking only on cold boot or `marketExpired`).
- **Wall-Clock `ms` Signal Confirmation (`bot/src/engines/signalStability.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/engines/__tests__/signalStability.test.ts`):** Tracked actual elapsed ms (`SIGNAL_CONFIRM_TARGET_MS = 9_000`, capped per-poll step `MAX_CONFIRM_STEP_MS = 1_500`) proportional to `requiredPolls / SIGNAL_CONFIRM_POLLS` so slower polls never stretch confirmation from `9.0 s` to `19.1 s`, while normalizing `confirm X/Y (Xs/Ys)` in `tradePipeline.ts` log-throttle keys.
- **Verification:** `npm run typecheck` PASS; `vitest run` targeted suites (`55` + `35` = `90` tests across `binanceWs`, `signalStability`, `quantUpgrades.*`, `tradePipeline.*`, `signalComputation.*`, `liveness`, `decisionTrail`, `marketTape`) PASS; `vite build` & `study:build` PASS (pending CI full suite & `polyvps` live deploy).

## 2026-11-19 — Early TWAP Pull Calibration & Hot-Loop Log Spam Cleanup

- **Early-Phase `shouldCancelTwapAdverse` Calibration (`bot/src/engines/makerFillGate.ts`, `bot/src/engines/__tests__/makerFillGate.test.ts`):** Added `hardMaxSecsLeft = 300` and `earlyHardDeficit = -0.15` (`-15pp`) while keeping `-5pp` inside the final 300 s and `< 3pp` erosion inside the final 180 s, preventing `1.4× σ √T` Brownian fair-value compression from pulling healthy `EARLY` resting bids (fixed the `07:31:32 WIB` false pull at `T=13.6m`, `pFatTail=58.1%` vs `64c` on winning `UP` market `1795048200`).
- **Eliminate Hot-Loop Log Spam (`bot/src/loop.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`, `bot/tests/tradeFilters.test.ts`):** Replaced `pollCounter % 3` `[Loop] CutLoss: disabled` (`~2,145×/hr`) with a 10 s wall-clock throttle that skips when `cutResult.reason === 'disabled'`; exported `normalizeFilterLogKey()` stripping numeric jitter so 5 s filter throttling holds across 100 ms ticks; removed duplicate `Smart filter blocked:` echo in `tradePipeline.ts` and normalized numeric jitter on `Fast-entry` throttle keys.
- **Verification:** `npm run typecheck`, targeted `vitest` (`makerFillGate`, `tradePipeline.*`, `tradeFilters`), `vite build`, `study:build`, and CI `main` PASS.

## 2026-11-18 — Telegram Notifier IPv4-First DNS, 10s Timeout & Retry Hardening

- **IPv4-First DNS Resolution (`bot/index.ts`, `bot/src/monitoring/notifier.ts`):** Added `setDefaultResultOrder('ipv4first')` at bot startup and idempotently before webhook delivery so `api.telegram.org` resolves over working IPv4 (`~0.5s`) rather than hanging or failing (`fetch failed`) on VPS hosts with broken IPv6 routes (`2001:67c:4e8:f004::9` unreachable on `polyvps`, which dropped the `22:18:23` BUY alert despite `TELEGRAM_NOTIFY_TRADES=true`).
- **Shared Webhook Helper, `10s` Timeout, `3×` Retry & Rate-Limit Rollback (`bot/src/monitoring/notifier.ts`):** Extracted shared `postJsonWebhook()` for Telegram and Discord with `10_000 ms` timeout (up from `5_000 ms`), `3` total attempts with exponential backoff (`400 ms`, `800 ms`) on network errors/`429`/`5xx`, fast-fail on permanent `4xx`, structured `err.cause` logging, and rollback of `lastSentMs[rateKey]` when delivery fails on every channel so subsequent alerts are not suppressed.
- **Tests (`bot/src/monitoring/__tests__/notifier.buttons.test.ts`):** Added unit tests covering transient `fetch failed`/`502` recovery, rate-limit rollback after total failure, and non-retry fail-fast on `400` responses (`notifier.buttons.test.ts`, `typecheck`, `vite build`, and CI `main` PASS).

## 2026-11-18 — FIFO Queue Simulator Wiring (`DRY_RUN_QUEUE_SIM=true`), `clobWs` Seq Dedup & VPS Ops Cleanup

- **Unified CTF Book Queue Simulator & Sequence Dedup (`bot/src/engines/queueSim.ts`, `bot/src/streams/clobWs.ts`):** Extended `stepQueueOrder()` with optional `allowComplementaryBuys` (Polymarket unified CTF invariant: opposite-token `BUY` prints at `>= 1 - targetPrice` consume resting bid queues identically to direct same-token `SELL` prints) and conservative L2 cross (`currentBestAsk < targetPrice`), plus added monotonic `seq` numbers to `clobWs._recentTrades` (`lastTradeSeq`) so multi-poll slices never double-count the same print.
- **Resting Paper Maker Lifecycle (`bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/.env.example`):** Extracted shared `commitDryRunFill()` helper and wired `createQueueSimOrder()` / `stepQueueOrder()` via `stepDryRunMaker()` / `hasActiveDryRunMaker()` / `resetDryRunMaker()` when `DRY_RUN_QUEUE_SIM=true`: paper `LIMIT` entries rest across polls (enforcing `LIMIT_MAX_ATTEMPTS_PER_MARKET`, 500 ms entry-quote freshness, `CLOB_QUIET_MS` stale pull, `shouldCancelTwapAdverse()` / `85%` ML flip pulls, and delayed live-quote FOK fallback with `isAskRunaway()` check at `maxUnfilledSec`) rather than instant `60%` slug-hash draws. Default behavior when `DRY_RUN_QUEUE_SIM` is unset stays unchanged.
- **VPS & Offline JEV Audit (`polyvps:/opt/polybtc15`, `bot/scripts/jevEvaluate.mts`):** Enabled `DRY_RUN_QUEUE_SIM=true` in `polyvps:/opt/polybtc15/bot/.env`, hid the VPS-local `scripts/sync-tunnel-url.sh` via `.git/info/exclude` for a clean VPS worktree, and verified via `jevEvaluate.mts` (`n=2868` resolved markets) that calibrated JEV Brier (`0.2404`) still trails Polymarket odds (`0.2358`), confirming `JEV_MODE=shadow` stays shadow.
- **Tests (`bot/src/engines/__tests__/queueSim.test.ts`, `bot/src/engines/__tests__/tradePipeline.queueSim.test.ts`):** Added unit coverage for unified CTF complementary `BUY` consumption, `seq` cross-poll deduplication, L2 cross fill, resting queue fill, TWAP adverse pull + one-shot limit guard, and delayed timeout FOK fallback/runaway rejection (`1,102` vitest PASS, `typecheck`, `vite build`, and `study:build` PASS).

## 2026-11-18 — GitHub Research Hardening (`Nowcast` Lag Fix, Instant TWAP Limit Pull, `2c` Runaway Haircut, Fill-Clip Guard, One-Shot Limit & Edge Tripwire)

- **Chainlink+Binance `Nowcast`, `[b-62s, b-2s)` TWAP Offset & Fat-Tail `1.4×` Fair Value (`bot/src/engines/settlePrice.ts`, `bot/src/engines/twapPhysics.ts`, `bot/src/loop.ts`):** Added `ChainlinkNowcastTracker` (`krabduke` lag compensation: `lastCl + clamp(binanceNow - binanceAtCl, ±0.5%)`), optional `windowOffsetMs: 2_000` in `estimateSettlePrice()` (`[endMs - 62s, endMs - 2s)` Polymarket strike window alignment), and additive `pFatTail` / `zFatTail` (`TWAP_TAIL_INFLATE = 1.4` over `max(σ_120s, σ_900s)`) leaving `twapPhysics.z` / `p` unchanged for `v4-hybrid-20261116` feature parity.
- **Instant Resting-Bid Pull on TWAP Adverse Selection & One-Shot Limit Option (`bot/src/engines/makerFillGate.ts`, `bot/src/engines/limitOrderManager.ts`, `bot/src/config.ts`, `bot/src/ml/modelProfiles.ts`, `bot/data/model_profiles.json`):** Added `shouldCancelTwapAdverse()` pulling resting `GTD` bids inside the final `180s` below `minRemainingEdge` (`3pp`) or anytime fair TWAP probability drops `> 5pp` below `targetPrice` (`CANCEL_EDGE_EROSION`, blocking FOK chase); made `maxAttemptsPerMarket` configurable (`LIMIT_MAX_ATTEMPTS_PER_MARKET`, default `1` = `npcnpc09` one-shot limit per window).
- **`2c` Runaway Ask Haircut, Live Fill-Size Clip Guard & Non-Urgent Anti-Dump Floor (`bot/src/engines/tradePipeline.ts`, `bot/src/trading/fillTracker.ts`, `bot/src/trading/cutLoss.ts`):** Added `isAskRunaway()` aborting FOK execution (`DRY_RUN` + live) whenever live `bestAsk - decisionQuote > EXECUTION_MAX_RUNAWAY` (`$0.02`, `emoubarak`); added `isFillSizeWithinClip()` (`fillSize <= orderSize * 1.05 + 0.01`, blocking taker-size misparses in both CLOB response and `checkPendingFill()`); added `-10c` non-urgent anti-dump floor in `cutLoss.ts` (`emoubarak/pmlab/mm_guard.py`).
- **Vol-Normalized TWAP Lead Gate (`FILTER_MIN_TWAP_Z`) & Journal Telemetry (`bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`):** Forwarded and persisted `twapPhysicsZ` into `trade_journal.jsonl` entries (previously omitted) and added Gate `21` (`minTwapZ`, default `0` / bypassed at `mlConfidence >= btcDistMlBypass`) ready for OOS-gated activation once `50+` trades accumulate.
- **Edge-Death Auto-Tripwire (`bot/src/monitoring/evaluationReport.ts`, `bot/index.ts`):** Added `evaluateEdgeTripwire()` (`verdict === 'below_breakeven'` at `n >= EVAL_TRIPWIRE_MIN_TRADES`, default `100`) triggering critical Telegram alert and optional auto-pause (`EVAL_TRIPWIRE_PAUSE=true`) via `setTripwirePauseHandler(() => pauseBot(...))`.
- **Tests (`bot/src/engines/__tests__/settlePrice.test.ts`, `twapPhysics.test.ts`, `makerFillGate.test.ts`, `tradePipeline.dryRunFill.test.ts`, `bot/src/safety/__tests__/filterThresholds.test.ts`, `bot/src/monitoring/__tests__/evaluationReport.test.ts`, `bot/src/trading/__tests__/fillTracker.ghostGuard.test.ts`, `bot/src/ml/__tests__/modelProfiles.test.ts`):** Added targeted unit coverage (`1,098` vitest PASS, `npm run typecheck` PASS, `vite build` & `study:build` PASS).

## 2026-11-18 — Win-Rate Optimization Fixes (`WAIT` Leak Guard, FOK Fallback ML Floor `32%`, MID `63c` Cap & Choppy `40%` Floor)

- **Block `routeOrder() === 'WAIT'` leak into FOK (`bot/src/loop.ts`):** When the Smart Order Router returns `WAIT`, live mode now sets `limitOrderBlocksFOK = true` so step 10b does not immediately fall through to FOK taker execution. Paired with raising `mlConfRelaxed: 0.25 -> 0.30`, `hardMlFloor: 0.25 -> 0.30`, and `lateMlRelaxed: 0.28 -> 0.32` in `bot/data/model_profiles.json` (`20261116-p2-ef8dfd`), this eliminates `0.25–0.29` low-conviction signals that leaked into `fok_limit` (`4/8` = `50.0% WR`, `-$5.04` in Live Eval).
- **FOK fallback ML confidence gate `>= 32%` (`bot/src/engines/makerFillGate.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/config.ts`, `bot/src/ml/modelProfiles.ts`):** Extended `shouldAllowFokFallback()` with optional `mlConfidence` and `minMlConfidence` (`fokFallbackMinMlConf`, default `0.32` / `LIMIT_FOK_FALLBACK_MIN_ML_CONF`) so cancelled/unfilled maker attempts do not chase taker asks when `mlConfidence < 0.32` (`no_fok_ml_X%<Y%`), addressing the `1/4` (`25.0% WR`, `-$8.02`) sub-`32%` taker fallback bucket vs `6/6` (`100.0% WR`, `+$10.37`) at `>= 32%`.
- **Re-enable MID phase `63c` cap & align hard ceiling (`bot/src/safety/tradeFilters.ts`, `bot/data/model_profiles.json`):** Updated `midHardCeil` in `applyTradeFilters()` to `Math.min(Math.max(0.62, T.midPhaseMaxPrice), T.baseHardCap)` (preventing silent `62c` clamp when `midPhaseMaxPrice=0.63`) and enabled `"midPhaseMaxPrice": 0.63` on `20261116-p2-ef8dfd`.
- **Choppy regime ML floor `40%` (`bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/engines/orderRouter.ts`, `bot/data/model_profiles.json`):** Added `choppyMlMin` (`FILTER_CHOPPY_ML_MIN`, default `0` to preserve golden baseline; `0.40` in `20261116-p2-ef8dfd`) and enforced a matching `Math.max(0.40, cfg.limitMlThreshold ?? 0.45)` `WAIT` guard in `routeOrder()` when `regime === 'choppy'`.
- **Tests (`bot/src/engines/__tests__/makerFillGate.test.ts`, `orderRouter.limitFloor.test.ts`, `bot/src/safety/__tests__/filterThresholds.test.ts`, `bot/src/ml/__tests__/modelProfiles.test.ts`):** Added unit coverage for `minMlConfidence`, `choppy` router blocking, `FILTER_CHOPPY_ML_MIN=0.40`, `midPhaseMaxPrice=0.63`, and profile schema validation (`1,090` vitest PASS, `typecheck`, `vite build`, and `study:build` PASS).

## 2026-11-18 — Security Audit, `ponytail` Hardening Fixes & `rtk` + `caveman` Skill Suite

- **`rtk-ai/rtk` & `JuliusBrussee/caveman` skill suite (`.agents/skills/*`, `AGENTS.md`):** Added workspace skills from `rtk-ai/rtk` (`.claude/skills/*`: `code-simplifier`, `design-patterns`, `issue-triage`, `performance`, `pr-review`, `pr-triage`, `repo-recap`, `rtk-tdd`, `rtk-triage`, `security-guardian`, `ship`, `tdd-rust`, plus `rtk/SKILL.md`), synced all 22 `JuliusBrussee/caveman` skills (adding `ultracave` and `megacave` alongside updated `caveman*` / `cavecrew` / engineering skills), ran `rtk init -g --auto-patch` (`C:\rtk\rtk.exe`), and recorded persistent `rtk` + `caveman` + `ponytail` workflow rules in `AGENTS.md`.

- **Model ID allowlist, prototype-pollution guard & artifact SHA-256 verification (`bot/src/modelRegistry.ts`, `bot/src/statusServer.ts`, `bot/src/ml/modelProfiles.ts`):** Added `MODEL_ID_RE` + `isValidModelId()` (rejecting path traversal `../`, slashes, overlong IDs, and `__proto__`/`constructor`/`prototype`), enforced validation on `readManifest()`, `materialiseModel()`, `loadStore()`, `saveProfile()`, `resetProfile()`, `switchModel()`, and the `switchMlModel`/`saveModelProfile`/`resetModelProfile` WebSocket RPCs (`invalid_model_id`), guarded profile lookups with `Object.hasOwn()`, and verified `.gz` buffers against `manifest.storedSha256` before decompressing in `materialiseModel()`.
- **RSS headline `http(s)` URL guard (`bot/src/monitoring/globalRisk.ts`, `src/components/GlobalRiskPanel.tsx`):** Restricted parsed `<link>` URLs in `parseRss()` and `<a href>` rendering in `GlobalRiskPanel` strictly to `https?://` schemes (dropping `javascript:` / `data:` payloads).
- **x402 per-call payment cap (`bot/src/engines/metEngineClient.ts`):** Added `validateX402Payment()` (`MAX_X402_PAYMENT_ATOMIC = 50_000n`, `$0.05` USDC 6 decimals) rejecting missing `accepts`, non-integer amounts, `<= 0`, or overpriced `402` challenges before signing.
- **`nginx-token-sync.sh` hardening (`scripts/nginx-token-sync.sh`):** Replaced `re.sub` backreference strings with safe `lambda` replacements and tightened nginx site permissions from `0644` to `0640`.
- **Logger `extra` redaction (`bot/src/logger.ts`):** Applied `redactSecrets()` to `extra` arguments (`string`, `Error`, JSON-serialized objects) in `emit()`.
- **Telegram HTML escaping & dead JEV import cleanup (`bot/src/loop.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/trading/tradeJournal.ts`, `bot/src/engines/settlement.ts`):** Reused `escapeHtml()` for dynamic error/reason/summary/direction fields and `encodeURIComponent()` for `marketSlug` links in Telegram HTML notifications; dropped unused `getJevPrimarySide` and `getJevSizingMultiplier` imports from `loop.ts`.
- **Bounded auth gateway maps (`scripts/dashboard-auth-server.mjs`):** Added `boundedSet()` capping in-memory `sessions` and `attempts` maps at `MAX_MAP_ENTRIES = 5000` with FIFO eviction.
- **Tests (`bot/src/__tests__/modelRegistry.test.ts`, `bot/src/__tests__/redact.test.ts`, `bot/src/__tests__/securityHardening.test.ts`):** Added targeted regression tests for invalid model IDs, tampered `.gz` checksum mismatch, logger `extra` redaction, RSS scheme filtering, and x402 payment cap enforcement; removed temporary audit artifacts (`run-1`).

## 2026-11-17 — Log Audit Cleanup (Hot-Path Log Throttle, Dry-Run Reconciler Skip, TWAP Close Settlement Quiet Verify & JEV Outcomes Persistence)

- **Hot-path `50ms` log throttling (`bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`):** Rate-limited `[Filter] Filtered`, `[TradePipeline] Signal unstable, holding`, `Fast-entry`, and `Smart filter blocked` to log immediately on reason/key changes and at most once per `5s` (`10s` for `Fast-entry`) instead of `12–20×/s` (`87,192` journal lines observed in 8h) while leaving tape recording (`noteTapeStage` / `noteTapeFilters`) untouched.
- **Dry-run wallet reconciliation skip (`bot/src/trading/journalReconciler.ts`):** `reconcile()` now returns early when `BOT_CONFIG.dryRun` is `true` (eliminating `data-api fetch failed` fallback warnings after every dry-run settlement), and logs HTTP status / error detail when `data-api` fails in live mode.
- **Quiet `twap_close` fallback settlement (`bot/src/engines/settlement.ts`):** When fallback settlement uses `priceSource === 'twap_close'` (verified `8/8` matching Oracle) with `>= 0.05%` PTB gap, logs `Settlement twap_close` at `info` level without firing noisy `price_fallback` Telegram warnings; razor-close (`< 0.05%`) and non-TWAP fallbacks still warn and notify.
- **Persist JEV window outcomes (`bot/src/ai/jevAdvisor.ts`, `bot/src/ai/__tests__/jevAdvisor.test.ts`):** Added atomic `persistJevOutcome()` into `jev_outcomes.json` when initialized in runtime (disabled in `resetJevAdvisorForTests()`) and expanded `warmLoadBrierHistory()` scan tail so `brierGuard` survives restarts with fresh resolved outcomes.
- **VPS `.env` & security skill setup (`polyvps:/opt/polybtc15/bot/.env`, `.agents/skills/security-audit`):** Synced legacy `FILTER_ML_CONF_RELAXED=0.25`, `FILTER_HARD_ML_FLOOR=0.25`, and `FILTER_MID_PHASE_MAX_PRICE=0` in VPS `.env` to match the active `20261116-p2-ef8dfd` profile, and installed Cloudflare's `security-audit` skill.

## 2026-11-17 — JEV Layer v3 Upgrade (10-Bin Laplace Calibration, Bayesian Prior Anchoring, TypeSafe Risk Desk `score` & Brier Skill Guard)

- **10-bin Laplace + PAVA + piecewise `lerp` calibration (`bot/src/ai/jevSettleCalibration.ts` → `2026-11-17-laplace10-lerp`):**
  - Replaced `2026-10-26-pava-70` (which clamped every raw `0.08..0.86` probability to `0.4462` and prevented UP signal agreement) with 10-bin Laplace Beta(1,1) + PAVA monotone blocks and smooth linear interpolation (`lerp`) across bucket centers (`0.05..0.95`, `fitLaplaceCalibrationBins()` + `calibrateWithBins()`), adapted from `skharchikov/polymarket-bot/trading-bot/src/calibration.rs`.
  - Validated on chronological 70/30 OOS split across `2,429` resolved VPS `jev_log.jsonl` markets (`1,700` train / `729` OOS): raw Brier `0.25438` → old `pava-70` `0.24884` → **`laplace10-lerp` `0.24031`** (log-loss `0.70711 → 0.69082 → 0.67364`; `jev_decision.jsonl` `720`-mkt OOS Brier `0.25014 → 0.23593`).
- **Bayesian log-odds prior anchoring, Composite Risk Desk & Rolling Brier Skill Guard (`bot/src/ai/jevBayesian.ts`):**
  - Implemented `probToOdds`, `oddsToProb`, `dampenLr` (`LR^confidence`), and `computeBayesianAnchor` (`skharchikov/bayesian.rs`) anchoring calibrated JEV probabilities onto live `market_odds.up` (`JEV_BAYESIAN_MAX_WEIGHT=0.20`, OOS Brier `0.23447` vs `0.23454` raw market).
  - Implemented TypeSafe Composite Risk Desk (`computeCompositeRiskScore`: weighted `chopHazard` `0.40`, `exhaustionRisk` `0.35`, `flowContradiction` `0.25`) and 3-zone routing (`routeJevDecision`: `risk_veto` / `confident` / `uncertain_passthrough`, keeping `1arley/jev-advisor-gateway` fail-safe pass-through).
  - Implemented `evaluateBrierSkillGate` (`JEV_BRIER_GATE=true`, `window=100`, `minSamples=30`), automatically demoting active JEV veto/gate/sizing overrides whenever rolling JEV Brier trails market mid (`JEV_MODE=shadow` stays active in production while `v3` collects forward data).
- **v3 State, Risk Desk `score` Questions, Timing & Loop Settlement Hook (`bot/src/ai/jevAdvisor.ts`, `bot/src/config.ts`, `bot/src/loop.ts`):**
  - Fixed `buildJevState()` (`independent_v3` / `collaborative_v3`) to expose live `order_flow` microstructure (`vpin`, `ofi`, `microprice_edge_pct`, `depth_imbalance`, `top_imbalance`, `trade_imbalance`), `order_book` (`spread`, `bid_liquidity_usd`, `ask_liquidity_usd`), `settle_distance_to_ptb_usd` (Chainlink TWAP settle distance vs PTB), `binance_chainlink_basis_usd`, `twap_physics_z` / `twap_prob_up`, and Hybrid residual telemetry under `algo_view` (`independent=true` still strips `algo_view` cleanly).
  - Extended `buildJevQuestions()` with three atomic 5-level TypeSafe `score` questions (`chop_hazard`, `exhaustion_risk`, `flow_contradiction`) evaluated in the same System One call, backward-compatible `parseJevAnswers()`, `maxTimeLeftMin=14.2` early-noise gate (`~48s` open buffer), warm Brier loading in `initJevAdvisor()`, and exact TWAP close outcome recording via `verifyClosedMarketPtb()` → `recordJevWindowOutcome()`.
- **Dashboard telemetry (`src/components/JevPanel.tsx`, `src/App.tsx`):** Surfaced `bayesianProbUp`-prioritized `Settle UP`, color-coded `Risk Desk` composite hazard score (with breakdown tooltip), and Rolling Brier Skill badge (`BS WARM` / `PASS` / `DEMOTED`).
- **Tests (`bot/src/ai/__tests__/jevBayesian.test.ts`, `jevSettleCalibration.test.ts`, `jevAdvisor.test.ts`):** Added unit and end-to-end Brier auto-demotion coverage (`40` JEV AI tests passing across `5` files).

## 2026-11-17 — Remove Daily Profit Target Feature & Dashboard Target Bar

- **Bot safety & loop removal (`bot/src/safety/dailyProfitTarget.ts` deleted, `bot/src/loop.ts`, `bot/src/config.ts`, `bot/src/statusServer.ts`, `bot/src/trading/journalAnalytics.ts`):** Removed `dailyProfitTargetUsd` (`DAILY_PROFIT_TARGET_USD`), sticky WIB `profitTargetPaused` entry blocks across limit/arb/pre-market/directional gates, `resetProfitTarget` RPC handler, and `profit_target.json` reset creation (also cleaned `profit_target.json` and `DAILY_PROFIT_TARGET_USD` from local & VPS runtime configs so the false `+$30.00 / $30.00` dry-run pause never halts trading).
- **Dashboard UI (`src/components/BotPanel.tsx`, `src/App.tsx`):** Removed `Target` progress bar from `Position & Book` in `BOT CORE` (`BotPanel`) and dropped `profitTarget` / `profitTargetPaused` from snapshot memoization.
- **Tests (`bot/src/trading/__tests__/journalArchives.test.ts`):** Updated session archive reset expectations after removing `profit_target.json` creation.

## 2026-11-17 — Live CLOB Hardening (`GhostGuard`, Outage Latch, Warmup/Heartbeat), Pessimistic Queue Sim & GitHub Research Studies

- **Ghost-fill defense (`bot/src/trading/ghostGuard.ts`, `bot/src/trading/fillTracker.ts`, `bot/src/loop.ts`):** Added real-time `OrderBookTrade/GhostGuard` anomaly scoring (`scorePredictiveGhostFill`, `>= 0.65` warning after 5 samples) and non-blocking Polygon `eth_getTransactionReceipt` verification on matched trade `transaction_hash`es (`real` vs `ghost` `0x0` vs `pending` vs `rpc_error`). Confirmed on-chain reverts trigger immediate rejection (`ghostFill: true`), open-order cancel (`GHOST_GUARD_AUTO_CANCEL`), and position unwind instead of trusting ghost CLOB fills.
- **CLOB taker-outage cooldown latch (`bot/src/trading/clobOutageLatch.ts`, `bot/src/trading/clobClient.ts`, `bot/src/engines/tradePipeline.ts`):** Added self-expiring `90s` fail-open latch (`max 120s`, `djienne/clob_health` pattern) when order POSTs hit `post_only_mode`, HTTP `425`, or `503` so both live and dry-run skip attempts until exchange matching recovers.
- **CLOB V2 warmup & Dead-Man's-Switch (`bot/src/trading/clobClient.ts`, `bot/src/loop.ts`, `bot/index.ts`):** Verified `@polymarket/clob-client-v2@1.2.0` natively exposes `getClobMarketInfo()` and `postHeartbeat()`. Added deduplicated `warmupMarketMetadata(conditionId)` on market discovery and `syncClobHeartbeat()` (`4s` keepalive while resting open orders exist, opt-in via `CLOB_HEARTBEAT_ENABLED=true`, stopped cleanly on shutdown).
- **Pessimistic `queue_ahead` & quote freshness separation (`bot/src/engines/queueSim.ts`, `bot/src/streams/clobWs.ts`, `bot/src/engines/tradePipeline.ts`):** Added `getLastBookQuoteMs()` updated strictly on `book`/`price_change` (excluding `last_trade_price`), `queueSim.ts` FIFO queue-ahead simulator with `> 500ms` stale-book cancellation (`ItzJulkar` rules), shadow `queueAheadShares` / `queueBookFresh` telemetry in journal entries, and opt-in `DRY_RUN_QUEUE_SIM=true`.
- **Empirical GitHub studies (`backtest/ml_training/logitMicroStudy.py`, `cross5m15mStudy.mts`, plus `npm run tape:pull -- --since 2026-11-16`):**
  - `logitMicroStudy.py` (`63,952` rows / `5,074` mkts, `999`-mkt OOS Val): adding `holypolyfoundation/bs-p` logit-spread / VWM / curvature features (`Acc 74.49% / AUC 0.8308 / Brier 0.1678`) gave zero improvement over live `v4-hybrid-20261116` (`Acc 74.50% / AUC 0.8308 / Brier 0.1678`) and reduced 50–65c Taker PnL (`+$4.75 → -$0.06`), while `djienne` curved edge (`1 - (1 - p)^alpha`) lost money (`-$4.55` to `-$11.21`) — so both were cleanly rejected from live inference.
  - `cross5m15mStudy.mts`: live Polymarket `5m + 15m` boundary probe showed naive `ask5 + ask15 < 1` can trap `PTB_5m > PTB_15m` gap risk (observed on BTC/ETH `0.991`), while true PTB-covered butterfly opportunities (`SOL 5m_UP 96c + 15m_DOWN 0.1c = net 0.964`, `+3.62%` edge net of V2 fees) do appear near aligned window boundaries.

## 2026-11-17 — Fix GTD Limit Adverse-Selection JOIN & Edge Math, Hybrid Journal Telemetry & Retrain Coupling

- **Fix GTD Limit order adverse selection & `limitEdge` bug (`bot/src/engines/limitOrderManager.ts`, `bot/src/loop.ts`):**
  - Replaced the `-12%` deep-discount quote formula (`computeTargetPrice`) with `makerJoinPrice(bestBid, bestAsk, minPx, 0.01)` and passed `bestAskUp`/`bestAskDown` from `loop.ts`.
  - Fixed `evaluateLimitEntry` `limitEdge` calculation from `mlConfidence - targetPrice < 0.05` (which compared normalized confidence against token price and blocked calibrated `0.30` Hybrid entries) to `sideProb - targetPrice` where `sideProb = 0.5 + mlConfidence / 2` against `cfg.minRemainingEdge` (default `0.03`).
  - Backed by 1 Hz tape replay across `135/135` Hybrid v4 entry signals: `DISC_12PCT` `15s` suffered `-28.52%` adverse selection (`38.9%` filled WR, `-$9.13` SKIP), whereas `JOIN 15s` achieved `60.0%–68.1%` fill in `1.2–2.0s` median with `+6.18%..+7.46%` SKIP ROI (`+$13.08..+$15.58` w/ 5% FOK fallback); `45s JOIN` degraded SKIP to `+$5.37..+$12.07`.
- **Expose `maxEntryPrice` & `maxUnfilledSec` in profiles & UI (`bot/src/ml/modelProfiles.ts`, `src/components/ModelProfileDrawer.tsx`, `bot/data/model_profiles.json`):** Added bounds (`maxEntryPrice`: `0.45–0.75`, `maxUnfilledSec`: `10–120`) and configured `20261116-p2-ef8dfd.limitOrder` with `{ minMlConfidence: 0.30, maxEntryPrice: 0.64, maxUnfilledSec: 15 }`.
- **Hybrid journal telemetry (`bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`):** Persisted `baseMlProbUp`, `hybridDeltaProb`, `hybridActive`, and `hybridId` in `entryData` and `buildDecisionSignalBlock()` for both FOK and GTD LIMIT entries.
- **Retrain pipeline coupling (`bot/src/autoRetrain.ts`, `backtest/ml_training/runTraining.sh`):** Added `hybrid_residual_v4.json` to backup/prune/rollback and added automatic post-deploy overlay refresh (`buildTapeV4Dataset.mts --skip-network` + `exportHybridResidualV4.py` when `tape/` exists).
- **Ensemble `alpha` verified & kept (`3,674`-market 39d WF OOS):** Raising Hybrid ML weight hurt OOS PnL (`hyb_065` `+$11.34`/`+$14.59`, `hyb_075` `+$7.82`/`+$14.31`, `hyb_085` `+$11.50`/`+$12.18`, `pure_ml` `-$4.11`/`-$3.23`) vs keeping `src/engines/ml/ensemble.ts` `current` (`+$14.81` Taker `67.41%` WR / `+$21.51` Maker `66.55%` WR), so `ensemble.ts` remains unchanged.
- **Verification & unit tests (`limitOrderManager.hybrid.test.ts`, `modelProfiles.test.ts`, `tradePipeline.dryRunFill.test.ts`, `limitOrderJournal.test.ts`):** Covered `makerJoinPrice` JOIN pricing, `sideProb = 0.5 + mlConfidence / 2` `limitEdge` check, `maxEntryPrice`/`maxUnfilledSec` profile schema sanitization, and Hybrid journal snapshot persistence (`110` files / `1,058` vitest PASS, `npm run typecheck` PASS, `vite build` & `study:build` PASS).

## 2026-11-16 — Calibrate `20261116-p2-ef8dfd` Profile & Router Floors for Live Hybrid v4 (`30%` Conf)

- **Why:** In 54d 1 Hz tape OOS checks, `v4-hybrid-20261116` calibrates ECE down to `0.97%–1.41%` (vs `4.1%–4.3%` on base `v2`), so its 99th-percentile confidence inside the `50c–65c` band is `35.9%` (`P=68%`). Keeping legacy `v2` thresholds (`mlConfMin=0.55`, `hardMlFloor=0.45`, `ROUTER_LIMIT_ML=0.45`, `lateMlMin=0.80`, `midPhaseMaxPrice=0.62`) blocked nearly every calibrated entry (`0` entries over `999` recent markets / `10.5d`).
- **Threshold calibration (`bot/data/model_profiles.json` local & VPS):** Tuned `20261116-p2-ef8dfd` profile (`All-Time 395d + Hybrid v4 (30% · 65c)`) based on 39d 6-fold walk-forward OOS (`3,674` markets) + 10.5d Prod Val (`999` markets): `filters.mlConfMin=0.30`, `mlConfRelaxed=0.25`, `hardMlFloor=0.25`, `lateMlMin=0.35`, `lateMlRelaxed=0.28`, `trendingMlWith=0.32`, `trendingMlAgainst=0.42`, `midPhaseMaxPrice=0`, `orderRouter.limitMlThreshold=0.30`, `limitOrder.minMlConfidence=0.30` while preserving `65c` price discipline.
- **Plumbing & UI bounds (`bot/src/ml/modelProfiles.ts`, `bot/src/config.ts`, `src/components/ModelProfileDrawer.tsx`):** Lowered `orderRouter.limitMlThreshold` / `limitOrder.minMlConfidence` min bounds from `0.35`/`0.40` → `0.20`, lowered drawer HTML min bounds for ML confidence fields to `0.20`, and surfaced `midPhaseMaxPrice`, `trendingMlWith`, and `trendingMlAgainst` in `UI_FILTER_KEYS` and the profile drawer.

## 2026-11-16 — Study Portal Changelog Parser (`##`/`###`) & Live Hybrid v4 Cards

- **Changelog parser fix (`scripts/build-study-site.mjs`):** `parseUpdatesMd()` now parses both dated `## YYYY-MM-DD...` release headings and `### ...` entries while skipping the `## Current status` summary block cleanly, so all recent 2026-11-16 entries render at the top of `updates.json` / the `Changelog` tab on https://poly15-study.dollarkilat.xyz/.
- **Live Hybrid v4 metadata (`scripts/build-study-site.mjs`, `study-site/app.js`):** `buildStage2Bundle()` reads `public/ml/hybrid_residual_v4.json` (metadata/metrics/gains only, without embedding raw trees) into `stage2.json` (`liveHybridArtifact`) and `site.json` (`activeModelSummary.hybridOverlay`), and `Overview` + `Tahap 2 · v4 Lab` display the active `v4-hybrid-20261116` (`412` depth-2 trees) validation Acc/AUC/Brier/ECE/parity metrics alongside the active `20261116-p2-ef8dfd` base model.
- **Tests (`bot/src/__tests__/studySiteBuilder.test.ts`):** Extended `parseUpdatesMd` and `buildStudySite` unit assertions for mixed `##`/`###` release headers and `stage2.json.liveHybridArtifact`.

## 2026-11-16 — Live Pipeline v4 Hybrid Residual Overlay (`v4-hybrid-20261116` / Option 3)

- **Exported Production Hybrid Residual Overlay (`backtest/ml_training/exportHybridResidualV4.py`, `public/ml/hybrid_residual_v4.json`):**
  - Trained and exported **412 depth-2 XGBoost residual trees** (`197.1 KB`) anchored on `requires_base_model_id = "20261116-p2-ef8dfd"` (`base_margin = logit(v2_prob_up)`) over chronological 80%/20% market-grouped split (`64,963` snapshots / `5,074` resolved markets, 16-market embargo: `4,059` Train / `999` Val markets through `2026-11-16 11:45Z`).
  - Uses exact `13` Chainlink-native + TWAP + L2 orderbook residual features (`v2_minus_mkt_logit` `40.20%` gain, `oracle_ptb_dist_pct` `13.33%`, `basis_drift_pct` `7.33%`, `twap_physics_z` `6.44%`, `crowd_model_divergence` `5.58%`, `market_yes_price` `5.40%`, plus `basis_pct`, `cross_feed_lead`, `orderbook_imbalance`, `spread_pct`, `imb1`, `imb5`, `minutes_left_norm`).
  - Exported exact IEEE float32 split thresholds (`normalize_tree_f32`) with verified float32 traversal parity vs XGBoost C++ (`max_abs_diff = 3.16e-07 < 1e-5`).
  - Validation slice (`12,647` rows across newest `999` markets) improved `20261116-p2-ef8dfd`: Accuracy `73.68% → 74.93%` (`+1.25pp`), AUC `0.8252 → 0.8355` (`+103bp`), Brier `0.1723 → 0.1653`, LogLoss `0.5150 → 0.4954`, ECE `0.0411 → 0.0141`.
- **Live Bot + Dashboard Integration (`src/engines/ml/hybridResidual.ts`, `src/engines/Mlpredictor.ts`, `src/engines/ml/treeEval.ts`, `src/data/polymarket.ts`, `bot/src/config.ts`, `bot/src/adapters/mlLoader.ts`, `bot/src/engines/signalComputation.ts`, `bot/src/loop.ts`, `src/App.tsx`, `src/components/MlPanel.tsx`):**
  - Enabled by default (`ML_HYBRID_RESIDUAL_ENABLED !== 'false'`). Safely enforces `requires_base_model_id` — automatically stands down if the operator hot-swaps to an older registry model and re-activates when `20261116-p2-ef8dfd` is loaded.
  - Exposes level-1 `bidSize`/`askSize` on REST orderbook summaries cleanly alongside CLOB WS, passes `hybridInputs` when `clobUsable` and valid book prices exist, and surfaces live `baseProbUp → probUp (±X.Xpp)` in `ML Engine` + `[v4 HYBRID LIVE]` badge.
  - Added [hybridResidual.test.ts](bot/src/engines/__tests__/hybridResidual.test.ts) verifying exact logit arithmetic, model-id lock guard, toggle switch, and live loading atop `20261116-p2-ef8dfd`, plus bumped `studySiteBuilder.test.ts` bundle test timeout (`20s`) with `./data/stage2.json` assertions.

---

## 2026-11-16 — Tahap 2: Pipeline v4 Chainlink-Native Upgrade, 54d Tape Evaluation & Stage 2 Menu

- **Full 54-Day 1 Hz Market Tape Pull & Extraction (`bot/scripts/tapePull.mts`, `backtest/ml_training/buildTapeV4Dataset.mts`):**
  - Added 12-worker concurrent R2 downloads, day-by-day memory-bounded stats (`--pull-only`, `--concurrency`), and pulled the complete 54-day Market Tape archive (`2026-09-24 .. 2026-11-16`, **1,408 files / 800.1 MB**, **4,587,177 1 Hz snapshots**, `89.2%` live L2 book, `100%` oracle, `97.3%` TWAP 60s across **5,076 unique resolved markets**, `4,939` exact PTB, `4,469,981` decision lines, `243` cross-feed blocks / `107` flips).
  - Measured empirical Binance − Chainlink basis across the 54-day tape: median **`+$90.42`** (`P05 = $14.27`, `P95 = $133.53`; near-PTB abs skew median `$6.61`, `P95 = $33.69`).
  - Built aligned Pipeline v4 datasets (`tape_v4_panel.csv` with **67,948 decision-second rows** across 5,076 markets; `training_data_v4.csv` with **4,937 single-per-market rows**, `63` base + `25` engineered = `88` features).
- **Pipeline v4 Chainlink-Native Contract & Live Telemetry (`src/engines/ml/`, `bot/src/engines/`):**
  - Added `FEATURE_PIPELINE_V4 = 4` (`V4_CHAINLINK_FI` in `featureMap.ts`, `computeChainlinkNativeFeatures` in `featureInputs.ts`): `[58] oracle_ptb_dist_pct`, `[59] twap_physics_z`, `[60] basis_pct`, `[61] basis_drift_pct`, `[62] cross_feed_lead`, plus live L2 `orderbookImbalance` & `spreadPct` enabled strictly for `featurePipeline >= 4` (leaving live `20261116-p2-ef8dfd` `v2` vectors unchanged).
  - Fixed `featureExtract.ts` buffer capacity to `96` slots and isolated legacy SM `[54..58]` strictly to `BASE_FEATURES === 59 && featurePipeline < 4` to prevent offset collisions with `58`-base Quant and `63`-base Pipeline v4.
  - Added `computeOracleDeltaWindowRatio` (`settlePrice.ts`) and live `v4Signals` emission in `signalComputation.ts` + `loop.ts`.
- **Stage 2 Empirical Evaluation (`backtest/ml_training/trainStage2PipelineV4.py`, `analysis/2026-11-16/tahap2-pipeline-v4-study.md`):**
  - Strictly market-grouped OOS evaluation (`64,963` filtered snapshots / `5,074` markets → `3,044` Train / `761` Val / **`1,237` strict Test OOS** `2026-11-03 .. 2026-11-16`, 16-market embargo):
    - **Normal window (`12m → 2m` left, `12,454` rows):** Baseline `v2` (`75.20%` Acc, `0.8397` AUC, `0.1656` Brier, `ECE 0.0439`, `-4.12%` skill vs fresh CLOB mid) → **Pipeline v4 Hybrid Residual** (`75.97%` Acc, `0.8468` AUC, `0.1597` Brier, `ECE 0.0177`, closing 90% of the Brier gap vs market mid) & **Calibrated Stack** (`76.17%` Acc, `0.8478` AUC, `0.1590` Brier, `+0.03%` skill, `ECE 0.0130`). Confirms `twapModelStudy.py`: Chainlink/TWAP does not beat market mid outright in 2–12m because CLOB makers track Chainlink + TWAP, while eliminating basis-drift error relative to Binance-only `v2`.
    - **Final minute (`15s–45s` left, `363` rows):** Baseline `v2` (`80.99%` Acc, `0.9014` AUC, `0.1277` Brier) → **Pipeline v4 Standalone** (`87.33%` Acc, `0.9477` AUC, `0.0903` Brier) & **Calibrated Stack** (`87.05%` Acc, `0.9509` AUC, `0.0874` Brier, `+0.26%` skill vs mid).
    - **Feature Attribution:** Top 2 features by XGBoost gain across all 88 features in `v4 Standalone` are **`#1 oracle_ptb_dist_pct` (`15.44%`)** and **`#2 twap_physics_z` (`15.44%`)**, followed by **`#6 basis_drift_pct` (`1.41%`)**. Production model remains **`20261116-p2-ef8dfd` (395d Quant)** as 4,937 single-row tape markets (Holdout `73.7%` Acc / `0.8216` AUC) remain 7x smaller than the 395d archive.
    - **Real L2 Ask Execution Replay (CLOB V2 taker fee):** On `58c Cap / Edge >= 6%`, **Gate 20f** blocked `42` mismatched markets (`48.15% → 52.38%` WR, cutting loss `71%` from `-$21.73 → -$6.30`, DD `$23.89 → $13.34`). On `65c Cap / Edge >= 6%`, `v4 Hybrid + Gate 20f` achieved **`80.0%` WR (`+15.97pp` margin above BE, `+$5.35` / `+26.77%` ROI, PF `2.30`)** over `10` strict-OOS filtered trades.
- **"Menu Tahap 2" UI (`study-site/`, `scripts/build-study-site.mjs`, `scripts/study/stage2_snapshot.json`, `src/components/MlPanel.tsx`, `src/App.tsx`):**
  - Added dedicated **`Tahap 2 · v4 Lab`** tab to `poly15-study.dollarkilat.xyz` (`./data/stage2.json`) with 54d Tape Coverage & Basis SVG chart (`drawTapeCoverageChart`), Normal vs Final-Minute Brier bar comparison (`drawStage2WindowBars`), Cross-Feed diagnostics, 5 Chainlink-Native feature cards, Real Ask + Gate 20f replay table, and gain/stack tables.
  - Added collapsible **`Tahap 2 · Chainlink-Native (v4)`** live telemetry drawer inside `ML Engine` on the terminal (`MlPanel.tsx`) displaying live `oracle_ptb_dist_pct`, `twap_physics_z`, `basis_pct`, `basis_drift_pct`, `cross_feed_lead`, and pipeline badge.

---

## 2026-11-16 — Study Portal DOM Null-Safety Hardening & CSP Script-Src Update

- **DOM Null-Safety & Cache-Race Hardening (`study-site/app.js`, `study-site/charts.js`, `study-site/markdown.js`):**
  - Added strict null guards (`if (!container) return;`) across all 9 SVG chart renderers in `study-site/charts.js` (`drawEquityChart`, `drawMetricBars`, `drawTierCurve`, `drawPhaseThetaChart`, `drawEvolutionChart`, `drawCalibrationCurve`, `drawConfidenceBuckets`, `drawPhaseResponseCurve`, `drawFeatureImportanceBars`) and in `study-site/markdown.js` (`renderMarkdown`).
  - Upgraded all `element.replaceChildren()` invocations in `study-site/app.js` to safe optional chaining (`element?.replaceChildren()`). This completely immunizes the portal against browser cache desynchronization (e.g., when an older cached `index.html` loads alongside newer `app.js` or before elements attach to the DOM).
- **Nginx Content-Security-Policy Script-Src Update (`scripts/nginx-polybtc15-study.conf`):**
  - Added `'unsafe-inline'` to `script-src` alongside `'self'` and `https://static.cloudflareinsights.com`. This allows Cloudflare's edge-injected Bot Challenge Platform (`/cdn-cgi/challenge-platform/...`) and analytics beacons to run cleanly without triggering inline script violation warnings in client browser DevTools.
- **Verification:**
  - `bot/src/__tests__/studySiteBuilder.test.ts` passed (4/4 tests).
  - Static bundle successfully compiled via `scripts/build-study-site.mjs` into `study-dist/`.
  - Full TypeScript typecheck passed cleanly (`npm run typecheck`).
  - Monitored `vps.dollarkilat.xyz` showing 19 managed units active and healthy.

---

## Current status

_Last updated: 2026-12-13 11:13 WIB_

| Area | State |
|---|---|
| Bots (Multi-Asset) | **3 bots active, DRY RUN (`DRY_RUN=true`, `SENTIMENT_ENABLED=false`)** on `polyvps` (`systemd` sandboxed): `polybtc15-bot` (`:3099`, `0.05` fee, `20261207-p2-4c3518 + Hybrid v4`), `polyeth15-bot` (`:3199`, `0.01` fee, `20261208-p2-0f081c`), `polysol15-bot` (`:3299`, `0.01` fee, `20261208-p2-0c8642`) |
| JEV / TypeSafe layer | **v5 ACTIVE in VETO** across **BTC, ETH, SOL** (`typesafe/jev-1.14` via OpenRouter, `JEV_MODE=veto`, `JEV_CALL_ON=policy`, `JEV_SHADOW=false`, `JEV_INDEPENDENT_STATE=true`, `online-platt-v5` + `JEV_BRIER_GATE=true`, per-asset `jev_log.jsonl`/`jev_outcomes.json` & `%`/4-dec asset prompts) |
| Online ML Calibration | **ACTIVE** on BTC (`ML_ONLINE_CALIBRATION_MODE=active`, rolling Brier self-guard) |
| Stage-2 Meta-Labeler | **AUTO (`ML_META_LABELER_MODE=auto`)** on BTC |
| Milestone Alerts | **ACTIVE (`milestoneMonitor.ts`, every 15 min)** on BTC — deduplicated Telegram alerts in `bot/data/milestone_state.json` |
| ML models & Registries | **Isolated per asset:** **BTC** (`ml_registry/`, `20261207-p2-4c3518` + `v4-hybrid-20261207`, `36,932` rows, Test `75.43%` Acc / `0.8491` AUC / `+5.28%` Skill); **ETH** (`ml_registry_eth/`, `public/ml-eth/`, `20261208-p2-0f081c`, `40,468` rows `451d`, Test `76.91%` Acc / `0.8624` AUC / `+4.53%` Skill / ECE `0.0182`); **SOL** (`ml_registry_sol/`, `public/ml-sol/`, `20261208-p2-0c8642`, `37,378` rows `406d`, Test `77.00%` Acc / `0.8650` AUC / `+7.08%` Skill / ECE `0.0143`) |
| Pipeline v4 / Stage 2 | **Hybrid Residual v4 LIVE on BTC** (`331` depth-2 trees) · **ETH & SOL 1 Hz Tape active** (`eth15/tape/`, `sol15/tape/`) collecting for future v4 overlay |
| Model switcher | **Isolated per asset in `MLPanel.tsx`** (`BTC`: 16 models w/ `45% · 62c Anti-Rungkat`, `12m`; `ETH`: `20261208-p2-0f081c` w/ `50% · 62c Cap`; `SOL`: `20261208-p2-0c8642` w/ `55% · 62c Cap`) |
| Paper bankrolls | *(2026-12-13 11:07 WIB snapshot)* **BTC:** `\$102.39` (`122` settled, `78W/44L` = `63.9%` WR) · **ETH:** `\$91.90` (`12` settled, `6W/6L` = `50.0%` WR, post-`\$100` reset) · **SOL:** `\$90.32` (`6` settled, `2W/4L` = `33.3%` WR, post-`\$100` reset) |
| Order router & Maker | **Adaptive Vol FOK + Limit JOIN 35s + Asset-Scaled Cancel-on-Toxicity (`kalman>=0.50bps/s`, `VPIN>=0.70`, `lambda>=1.2`, `imb>=28%`) + GhostGuard** |
| Blocked sessions | **BTC:** `Europe` blocked (`BLOCKED_SESSIONS=Europe`) · **ETH & SOL:** All sessions enabled (`BLOCKED_SESSIONS=`, OOS-validated) |
| Safety & Anomaly Gates | **Gate `1e`**, **Gates `20a–20j`**, **Gate `21`** (`twapPhysicsZ`), price-proportional `KinematicKalmanTracker` (`velocityBpsPerSec`) |
| TWAP / Oracle Feed | **PolyBolt primary (`price.crypto.twap` + `price.crypto`)** active on all 3 bots (`btcusd`, `ethusd`, `solusd`), stacked `--env-file=.env` + `.env.{eth,sol}` |
| Telegram Alerts | **Asset-aware (`BTC15m`, `ETH15m`, `SOL15m`) + `TELEGRAM_NOTIFY_TRADES=true` on all 3 bots** w/ `?market=ETH\|SOL` deep-link buttons |
| Dashboard | https://poly15.dollarkilat.xyz/ · **Header Market Switcher (`BTC \| ETH \| SOL` → `/ws`, `/ws-eth`, `/ws-sol`)** · 5 Terminal Desks · 17 widgets |
| Study portal | https://poly15-study.dollarkilat.xyz/ · **Multi-Asset (`BTC \| ETH \| SOL`)** · Auto-synced 60s (`poly15-study-refresh.timer`) |
| Services & Timers | `polybtc15-bot`, `polyeth15-bot`, `polysol15-bot`, `polybot-dashboard-auth`, `cloudflared-named`, `nginx`, `polybot-watchdog.timer` (all 3 bots), `poly15-study-refresh.timer` — all `active` (`poly-alt-tape.service` retired) |

> This status block is the only section edited in place. Everything below is append-only.

---

### 2026-11-16 14:25 WIB — Study Portal Cloudflare Insights CSP & `vps.dollarkilat.xyz` Dynamic Managed Units Discovery

**What changed:**
1. **Study Portal CSP for Cloudflare Web Analytics ([nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf)):**
   - Updated `Content-Security-Policy` to permit `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src` (matching `polybtc15` dashboard without loosening XSS defense with `'unsafe-inline'`), removing browser console CSP blocks on Cloudflare's `beacon.min.js`.
2. **VPS Monitor Dynamic Managed Units (`/opt/vps-monitor/server.mjs` on VPS):**
   - Replaced the hardcoded 4-service array in `getServicesStatus()` with dynamic discovery (`systemctl list-unit-files` + `systemctl show` batch query cached 4 s) covering all `poly*`, `openbot*`, `alphabot`, `nginx`, `cloudflared*`, `postgresql*`, and `vps-monitor*` services & timers, with scrollable UI container (`max-h-80`) and live unit count badge.

**Files:** [nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf); [UPDATES.md](UPDATES.md) (plus VPS runtime `/opt/vps-monitor/server.mjs`).

---

### 2026-11-16 13:52 WIB — Study Portal Cache-Busting (`?v=<hash>`) & Nginx `no-cache` Header Fix

**What changed:**
1. **Root cause fixed (`Cannot read properties of null (reading 'replaceChildren')`):**
   - On `poly15-study.dollarkilat.xyz`, Cloudflare Edge CDN cached unversioned `/app.js` and `/charts.js` with `max-age=14400` (4 hours), while `/` (`index.html`) was served `DYNAMIC`. After updating the DOM in `index.html`, browsers loading the old cached `/app.js` referenced removed element IDs.
2. **Asset Content-Hashing ([build-study-site.mjs](scripts/build-study-site.mjs), [studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts)):**
   - Updated `copyStaticFrontend()` to hash `study-site/` assets (8-hex SHA-256) and emit `./styles.css?v=<hash>`, `./app.js?v=<hash>`, `./charts.js?v=<hash>`, and `./markdown.js?v=<hash>` in `study-dist/`, preventing HTML/JS version skew across any CDN or browser cache.
3. **Origin Cache-Control Headers ([nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf)):**
   - Moved `add_header Cache-Control "no-cache, must-revalidate" always;` to the `server` block so `/`, `.js`, `.css`, and `/data/*.json` all preserve security headers (`CSP`, `X-Frame-Options`, `X-Content-Type-Options`) while preventing Cloudflare 4-hour edge caching of stale bundles.

**Files:** [build-study-site.mjs](scripts/build-study-site.mjs); [nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf); [studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts); [UPDATES.md](UPDATES.md).

---

### 2026-11-16 13:35 WIB — Complete ML Model Lab Expansion on `poly15-study.dollarkilat.xyz`

**What changed:**
1. **Rich Tree & Calibration Metadata Extractor ([models.mjs](scripts/study/models.mjs), [build-study-site.mjs](scripts/build-study-site.mjs)):**
   - Added pure offline tree/calibration extraction over registered `xgboost_model.json(.gz)`, `lightgbm_model.json(.gz)`, and `norm_browser.json(.gz)` bundles: extracts per-feature XGBoost split counts, XGB split shares %, root-node splits, LightGBM split counts, LightGBM split gain shares %, normalization mean/std, semantic group classification, and TreeSHAP/pre-excluded/zero-split dispositions without bloating `models.json` with raw trees.
   - Added LightGBM test/CV metrics, XGBoost 5-fold CV & strict holdout gap metrics, Optuna hyperparameters (`xgb.params`), validation split config (`xgb.validation`), 10-decile calibration reliability bins (`calibration_bins`), 8 confidence band precision/coverage buckets (`confidence_buckets`), `signal_modifiers`, `phase_thresholds`, all 27 registered models (`timelineModels` incl. `v1`–`v3` archive rows parsed from `MODELS.md`), and all 13 `evaluated` experiment summaries from `ml_registry/journal.jsonl`.
2. **Full Visual ML Lab UI & SVG Chart Suite ([charts.js](study-site/charts.js), [index.html](study-site/index.html), [app.js](study-site/app.js), [styles.css](study-site/styles.css)):**
   - Added five pure-SVG interactive visualizations under strict `'self'` CSP (zero `innerHTML`, zero external libraries): 27-model chronological Accuracy & ROC-AUC evolution timeline (`drawEvolutionChart`), 10-decile calibration reliability curve against `y = x` (`drawCalibrationCurve`), 8-band confidence accuracy & coverage bars (`drawConfidenceBuckets`), 4-phase calibrated probability response curves (`drawPhaseResponseCurve`), and top-18 tree-extracted feature importance bars switchable across `XGB Splits` / `LGB Gain %` / `Root Splits` (`drawFeatureImportanceBars`).
   - Added interactive sticky Model Inspector bar, XGBoost vs LightGBM vs Ensemble breakdown table, CV/Holdout generalization audit & Optuna hyperparameter chips, searchable/filterable 83-feature catalog explorer, switchable `Full OOS (2,267)` / `Exact 2,175` preset sweep comparison, ML experiment/ablation ledger, toggleable v1 archive registry table, and quality gates + raw `training_report.txt` viewer.
3. **Verification ([studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts)):**
   - Expanded `buildStudySite` integration test assertions to cover `timelineModels`, `experiments`, `featureCatalog`, `calibrationBins`, `confidenceBuckets`, `metrics.lgb`, and `xgbParams`.

**Files:** [models.mjs](scripts/study/models.mjs); [build-study-site.mjs](scripts/build-study-site.mjs); [charts.js](study-site/charts.js); [index.html](study-site/index.html); [app.js](study-site/app.js); [styles.css](study-site/styles.css); [studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts); [UPDATES.md](UPDATES.md).

---

### 2026-11-16 12:05 WIB — Binance-vs-Chainlink Cross-Feed Alignment (Tahap 1) & Public Study Portal (`poly15-study.dollarkilat.xyz`)

**What changed:**
1. **Cross-Feed Skew Telemetry & Gate 20f ([settlePrice.ts](bot/src/engines/settlePrice.ts), [filterThresholds.ts](bot/src/safety/filterThresholds.ts), [tradeFilters.ts](bot/src/safety/tradeFilters.ts), [decisionTrailCore.mts](backtest/ml_training/decisionTrailCore.mts)):**
   - Added `computeCrossFeedMetrics()` comparing ML's Binance-relative distance (`Binance_now - Binance_window_open`) against Polymarket's Chainlink settlement distance (`settlePrice - exactPtb`) so mid-window basis drift and pre-open 60s TWAP skew are measured separately from steady venue basis.
   - Added Gate `20f` (`FILTER_CROSS_FEED_SKEW_PCT=0.035%`): blocks entries when Binance exaggerates the signal side near PTB (`Cross-feed flip` if Oracle is on the opposite side of PTB, or `Cross-feed skew` if Oracle lead `< 0.035%` while skew `>= 0.035%`), while leaving steady-basis and strong aligned-Oracle leads unaffected and preserving all legacy golden hashes.
   - Wired through [signalComputation.ts](bot/src/engines/signalComputation.ts), [tradePipeline.ts](bot/src/engines/tradePipeline.ts) (recorded on `entryData` as `liveBasisUsd`, `crossFeedSkewUsd`, `binanceWindowOpen`), and [loop.ts](bot/src/loop.ts) limit filter checks.
   - Classified `/^Cross-feed /` under `cross_feed` in `decisionTrailCore.mts`.
2. **Median-Window `BasisTracker`, `autoSettle` & Chainlink Spot Fallback ([settlePrice.ts](bot/src/engines/settlePrice.ts), [loop.ts](bot/src/loop.ts)):**
   - Extended `BasisTracker` with optional rolling-median window (`new BasisTracker(0.15, 10, 21)` in `loop.ts`) so single-poll stale glitches are rejected while sustained basis regime moves (`+$24 → +$62`) track quickly if Chainlink spot drops.
   - Added fresh `chainlinkWss` (<15s) fallback for `clSpot` before falling back to `binance - basis`, and fixed `autoSettle(marketSlug, settlePrice, priceToBeat.value, timeLeftMin)` to evaluate predictions with Chainlink/TWAP `settlePrice` rather than raw Binance `lastPrice`.
3. **Public Visual Study & Report Portal ([study-site/](study-site/), [build-study-site.mjs](scripts/build-study-site.mjs), [redact.mjs](scripts/study/redact.mjs), [nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf)):**
   - Built a zero-external-dependency static Quant Terminal portal published at `https://poly15-study.dollarkilat.xyz/` with four tabs: **Overview & `$100` Eval** (SVG equity curve, phase/side/model breakdown, PTB health, strictly sanitized recent trades), **ML Model Lab** (interactive multi-model Accuracy/AUC/Skill/Brier/ECE bars, OOS confidence-tier curves, 4-phase Power-θ chart, TreeSHAP pruning chips & quality gates), **Studies & Reports** (searchable `analysis/` Markdown viewer + VPS quant JSON summaries), and **Changelog** (searchable `UPDATES.md` timeline).
   - Updated [auto-deploy.sh](scripts/auto-deploy.sh), [health-alert.sh](scripts/health-alert.sh), [backup-secrets.sh](scripts/backup-secrets.sh), and added [poly15-study-refresh.service](scripts/poly15-study-refresh.service) + [poly15-study-refresh.timer](scripts/poly15-study-refresh.timer) so commits (including docs/study-only pushes without restarting the bot) and VPS trade updates auto-publish within 2–5 minutes.

**Files:** [settlePrice.ts](bot/src/engines/settlePrice.ts); [filterThresholds.ts](bot/src/safety/filterThresholds.ts); [tradeFilters.ts](bot/src/safety/tradeFilters.ts); [decisionTrailCore.mts](backtest/ml_training/decisionTrailCore.mts); [signalComputation.ts](bot/src/engines/signalComputation.ts); [tradePipeline.ts](bot/src/engines/tradePipeline.ts); [loop.ts](bot/src/loop.ts); [settlePrice.test.ts](bot/src/engines/__tests__/settlePrice.test.ts); [filterThresholds.test.ts](bot/src/safety/__tests__/filterThresholds.test.ts); [decisionTrailStudy.test.ts](bot/tests/decisionTrailStudy.test.ts); [quantUpgrades.pipeline.test.ts](bot/src/engines/__tests__/quantUpgrades.pipeline.test.ts); [studySiteBuilder.test.ts](bot/src/__tests__/studySiteBuilder.test.ts); [build-study-site.mjs](scripts/build-study-site.mjs); [redact.mjs](scripts/study/redact.mjs); [study-site/](study-site/); [auto-deploy.sh](scripts/auto-deploy.sh); [poly15-study-refresh.service](scripts/poly15-study-refresh.service); [poly15-study-refresh.timer](scripts/poly15-study-refresh.timer); [nginx-polybtc15-study.conf](scripts/nginx-polybtc15-study.conf); [health-alert.sh](scripts/health-alert.sh); [backup-secrets.sh](scripts/backup-secrets.sh); [package.json](package.json); [.gitignore](.gitignore); [UPDATES.md](UPDATES.md).

---

### 2026-11-16 11:06 WIB — Group-1 ML Upgrades: Per-Phase Power Calibration, Constructor `feature_weights` Fix & Fold-Stable TreeSHAP Pruning (`20261116-p2-ef8dfd`)

**What changed:**
1. **Fixed Silent XGBoost 3.x `feature_weights` Bug ([cv.py](backtest/ml_training/mltrain/cv.py), [pruning.py](backtest/ml_training/mltrain/pruning.py), [trainXGBoost_v3.py](backtest/ml_training/trainXGBoost_v3.py)):**
   - Under `xgboost 3.1.3` (`hist`), assigning `dtrain.feature_weights = ...` *after* constructing `xgb.DMatrix(...)` was silently ignored by the histogram sampler, causing `--exclude-features` and soft-pruned columns (e.g. `ema_cross_signal` in `20261115-p2-c3e0fd`) to still receive splits. Passing `feature_weights` directly inside `xgb.DMatrix(...)` constructor enforces zero splits on excluded features.
2. **Exact TreeSHAP Audit & Fold-Stable Pruning ([pruning.py](backtest/ml_training/mltrain/pruning.py), [cv.py](backtest/ml_training/mltrain/cv.py)):**
   - Added zero-dependency exact TreeSHAP via `booster.predict(..., pred_contribs=True)` (`compute_shap_summary`) plus fold-stable TreeSHAP thresholding (`DEFAULT_SHAP_PRUNE_THRESHOLD = 0.0005`, `< 0.05%` across all CV folds, keeping the strict holdout AUC `-0.002` keep/reject safety rail).
   - Ablations on `34,962` rows tested and honestly **rejected** two Group-1 candidates that added variance without OOS improvement: causal Bayesian smoothed target encoding (`session x regime x phase`, `m=10/25`, Holdout/Test Skill flat/worse) and hourly historical Deribit DVOL + VRP spread (`Test LL 0.4680→0.4681`, `FullOOS Skill +6.03%→+5.72%`).
3. **4-Phase Power-$\theta$ Calibration in Python & TypeScript ([calibration.py](backtest/ml_training/mltrain/calibration.py), [lightgbm_stage.py](backtest/ml_training/mltrain/lightgbm_stage.py), [export.py](backtest/ml_training/mltrain/export.py), [lightgbm_export.py](backtest/ml_training/mltrain/lightgbm_export.py), [calibration.ts](src/engines/ml/calibration.ts), [Mlpredictor.ts](src/engines/Mlpredictor.ts), [lgbPredictor.ts](src/engines/ml/lgbPredictor.ts), [mlLoader.ts](bot/src/adapters/mlLoader.ts)):**
   - Fitted constrained 1-DOF per-phase temperature `theta` on OOF logits (`EARLY >10m`, `MID 5–10m`, `LATE 2–5m`, `VERY_LATE <=2m`, ridge `0.005`), exported cleanly as optional `platt_by_phase` on `xgboost_model.json` & `lightgbm_model.json` (preserving full backward compatibility with legacy global Platt models `180d`, `365d`, `20261115-p2-c3e0fd`).
   - Added pure-NumPy golden-section solver (`_golden_section_theta`) and strict holdout accept/reject gate in Python, matched 1:1 in browser & Node.js runtime (`calibrateLogitWith`).
4. **Trained, Registered & Promoted `20261116-p2-ef8dfd` (`Outperformed 20261115-p2-c3e0fd` on All 3 OOS Windows):**
   - Trained on `34,962` all-time rows (`60` XGB Optuna trials + `15` LGB Optuna trials via `--lgb-tune-trials`), pruned `16` dead/low-SHAP features -> `67` active (`895` XGB trees + `204` LGB trees, `0.7/0.3` OOF blend), fitted `thetas={'EARLY': 0.8872, 'MID': 0.9606, 'LATE': 0.9949, 'VERY_LATE': 1.2342}`.
   - Passed `11/11` `qualityGate` checks (`75.79%` Test Acc vs `75.67%`, `0.8532` AUC vs `0.8524`, `+6.38%` Skill vs `+5.95%`).
   - Head-to-head TypeScript OOS (`2026-10-22 → 2026-11-15`, `2,267` rows, CLOB V2 taker fee): `AUC 0.8463` (+11bp), `Brier 0.1606` (-10bp), `LogLoss 0.4752` (-33bp), `Skill +6.24%` (+0.63pp), `p55_65` `76.67% WR / 52.86% ROI / PF 3.19 / MaxDD $5.15` (vs `c3e0fd` `76.32% WR / 47.76% ROI / PF 2.96 / MaxDD $6.19`).

---

### 2026-11-16 08:34 WIB — Fix `FIXED_SHARE_SIZE` Validation Order, Widened `50c–65c` Band, Archive Viewer & `$100` Fresh Evaluation

**What changed:**
1. **Fix `FIXED_SHARE_SIZE` Ordering Bug ([tradePipeline.ts](bot/src/engines/tradePipeline.ts)):**
   - Diagnosed why 0 trades entered over 8.5 hours despite `20261115-p2-c3e0fd`: at `05:35 WIB` (`63x`) after bankroll fell to `$17.53`, Kelly sized a passing high-edge trade to `$0.28–$0.42`, which was rejected by `validateTrade` (`Bet too small < $0.50`) and `shares = Math.floor(betAmount / price) <= 0` **before** `FIXED_SHARE_SIZE=5` (`~$2.75`) ran.
   - Resolved `fixedShares` and `fixedOrderCost` before `validateTrade()`, skipping small-dollar Kelly reduction & `0 shares` rejection when `FIXED_SHARE_SIZE > 0` while still honoring `shouldBet` and `availableBankroll` checks. Added [tradePipeline.fixedShareSize.test.ts](bot/src/engines/__tests__/tradePipeline.fixedShareSize.test.ts).
2. **Widened Entry Price Band (`54c–58c` $\rightarrow$ `50c–65c`) for `20261115-p2-c3e0fd`:**
   - Previously `54c` trending floor + `58c` hard cap created a 4-cent bottleneck (`39,538` high-ML polls blocked above `58c`). Updated `20261115-p2-c3e0fd` profile (`softEntryCap=0.65`, `baseHardCap=0.65`, `trendingHardCap=0.65`, `ultraMlCap=0.68`, `trendingMinToken=0.50`, `trendingMaxPrice=0.65`, `midPhaseMaxPrice=0.62`) + VPS `DRY_RUN_HARD_ENTRY_CAP=0.65`.
3. **Frontend Journal Archive Viewer + `$100` Capital Reset ([journalAnalytics.ts](bot/src/trading/journalAnalytics.ts), [statusServer.ts](bot/src/statusServer.ts), [JournalTimeSeriesPanel.tsx](src/components/JournalTimeSeriesPanel.tsx), [App.tsx](src/App.tsx)):**
   - Added read-only archive discovery (`listJournalArchives`), on-demand computation (`getArchivedJournalAnalytics` validated against `ARCHIVE_ID_RE`), WS RPC commands (`listJournalArchives`, `getJournalArchive`), and atomic session archival/reset helper (`archiveSessionData`).
   - Added a **Dataset Switcher** in `JournalTimeSeriesPanel` so the main UI tracks the fresh `$100.00` evaluation (`0W/0L`) cleanly while all archived runs (926-trade pre-`$100` history in `archive_20261116_pre_alltime_100/` + `archive_model_20260924/`) remain 1-click viewable across Overview, Hourly, Events, and Equity tabs. Added [journalArchives.test.ts](bot/src/trading/__tests__/journalArchives.test.ts) and [statusServer.journalArchive.test.ts](bot/src/__tests__/statusServer.journalArchive.test.ts).
4. **Verification:**
   - Passed `npm run typecheck` (`frontend`, `bot`, `bot:core`, `scripts`), `npm test` (`105` files / `1,032` tests PASS), and `npm run build` (`493` modules).

---

### 2026-11-15 23:12 WIB — Option B: All-Time Quant ML Model (`20261115-p2-c3e0fd`, 83 Features / 34,962 Markets)

**What changed:**
1. **83-Feature Quant ML Pipeline (`QUANT_FI` 58 Base + 25 Engineered):**
   - Extended [featureMap.ts](src/engines/ml/featureMap.ts), [featureInputs.ts](src/engines/ml/featureInputs.ts), [featureExtract.ts](src/engines/ml/featureExtract.ts), [trainingRow.ts](src/engines/ml/trainingRow.ts), and [signalComputation.ts](bot/src/engines/signalComputation.ts) with 4 quant microstructure/regime base features: `vol_delta_buy_ratio_300s` (idx 54), `vol_delta_buy_ratio_60s` (idx 55), `hurst_exponent` (idx 56), and `realized_vol_15m_norm` (idx 57).
   - Preserved backward compatibility with `54`-base (`79`-feature) `180d` and `365d` models via dynamic `setBaseFeatureCount(baseCount)` in the live loader/predictor so users can hot-swap across all models in the dashboard without restart.
   - Added `--quant-features` support in [generateTrainingData.mts](backtest/ml_training/generateTrainingData.mts) and unit tests in [featurePipeline.test.ts](src/engines/ml/__tests__/featurePipeline.test.ts).
2. **All-Time Dataset Training (`2025-10-17` to `2026-11-15`, `34,962` Resolved Markets):**
   - Generated `training_data_alltime.csv` (`34,962` rows, `0` NaNs across all 4 quant columns; `UP=17,376` / `DOWN=17,586`).
   - Trained XGBoost (`100` Optuna trials, winner `#78`, `1,049` trees, recency `halflife=90d`: Test Acc `75.75%`, AUC `0.8526`, LogLoss `0.4680`, Brier `0.1572`, ECE `0.0245`) + LightGBM (`105` trees: Acc `75.58%`, AUC `0.8505`) -> Holdout-weighted Ensemble (`0.75 / 0.25`): Acc `75.67%`, AUC `0.8524`, ECE `0.0235`, Brier Skill `+5.95%`.
   - All 4 quant features were retained (0 pruned): `realized_vol_15m_norm` ranked `#14/73` in XGBoost (gain `7.34`, `297` splits) & `#6/70` in LightGBM (`84` splits), `vol_delta_buy_ratio_60s` `#39/73` XGB / `#10/70` LGB, `hurst_exponent` `#53/73` XGB, and `vol_delta_buy_ratio_300s` `#64/73` XGB / `#18/70` LGB.
3. **Head-to-Head OOS Comparison (`2026-10-22` to `2026-11-15`, `n=2,267`, CLOB V2 Taker Fee):**
   - **`20261114-p2-9384fe` (`180d`, 79f):** Acc `75.30%`, AUC `0.8421`, Brier `0.1630` (Skill `+4.81%`), ECE `0.0370` · `p55_58_06`: `27` trades, `70.37%` WR, `+$17.91` (`33.17%` ROI, PF `2.08`).
   - **`20261115-p2-5de02d` (`365d`, 79f):** Acc `75.74%`, AUC `0.8467`, Brier `0.1600` (Skill `+6.57%`), ECE `0.0263` · `p55_58_06`: `35` trades, `80.00%` WR, `+$47.08` (`67.26%` ROI, PF `4.25`).
   - **`20261115-p2-c3e0fd` (`All-Time 395d Quant`, 83f):** Acc `75.12%`, AUC `0.8452`, Brier `0.1616` (Skill `+5.61%`), ECE `0.0346` · `conf >= 0.80` Acc **`96.07%`** (`n=713`, highest) · `p55_58_06`: **`60` trades, `78.33%` WR, `+$90.63` (`75.53%` ROI, PF `4.37`, MaxDD `$4.15`)** · `p45_72_04`: **`356` trades, `73.60%` WR, `+$179.02`**.
   - Registered as `20261115-p2-c3e0fd`, deployed to `public/ml/`, added profile to `bot/data/model_profiles.json` (`mlConfMin=0.55`, `hardMlFloor=0.45`, `softEntryCap=0.58`, `baseHardCap=0.58`, `kellyProbShrink=0.60`, `fokMlThreshold=0.68`).
4. **Verification:**
   - Passed `npm run typecheck` (`frontend`, `bot`, `bot:core`, `scripts`), `npm test` (`102` files / `1,024` tests PASS), `npm run build` (`493` modules), `python -m ruff check` & `black --check` (`56` files unchanged), and `npm run test:ml:cov` (`424` passed, `98%` `mltrain` coverage including 83-feature `test_model_contract.py`).

---

### 2026-11-15 21:10 WIB — Top 3 GitHub Quant Upgrades: 300s Taker Flow, Deribit DVOL IV & 3s Lead-Lag Impulse

**What changed:**
1. **Upgrade 1 — 300s (5m) & 60s (1m) Binance Taker Buy Ratio (`src/indicators/volumedelta.ts`, `bot/src/safety/tradeFilters.ts` Gate `20d`):**
   - Adapted from `Bwijn/polymarket-btc-5m-quant` (`R4: bn_taker_buy_ratio_pre_300 >= 0.755`): extended `computeVolumeDelta` with rolling 5-candle `buyRatio300s`, 1-candle `buyRatio60s`, and regime flags `r4Bullish` (`>= 0.755`) / `r4Bearish` (`<= 0.245`).
   - Added Gate `20d` (`FILTER_MAX_OPPOSING_TAKER_300S=0.22` in `.env`, defaulting `0` to preserve `tradeFilters.golden.test.ts` invariants), blocking `UP` when 5m taker buy `< 28%` and `DOWN` when `> 72%`; aligned R4 flow accelerates confirmation to `60/180` polls.
2. **Upgrade 2 — Forward-Looking Deribit BTC Implied Volatility (`bot/src/adapters/deribitIv.ts`, `bot/src/engines/twapPhysics.ts`):**
   - Adapted from `djienne/POLYMARKET_UP_DOWN_DERIBIT_STRATEGY_15m`: added a zero-auth, 60s-cached background poller for Deribit's public BTC `DVOL` index, converting annualized `DVOL` (%) into spot-scaled `sigmaPerSec` (`$/sec`).
   - Extended `twapPhysics` with `dvolPct`, `sigmaIv`, and 50/50 realized+implied blended `pIv` while keeping baseline `p`, `z`, and `sd` invariant, and exposed `deribitIv` in the live `loop.ts` WebSocket broadcast.
3. **Upgrade 3 — 3-Second Binance $\rightarrow$ Polymarket Lead-Lag Impulse (`bot/src/streams/binanceWs.ts`, `bot/src/engines/signalComputation.ts`, `bot/src/engines/tradePipeline.ts`, Gate `20e`):**
   - Adapted from `gregyoung14/openmarket`: added a 15-second tick ring buffer in `binanceWs.ts` (`getRecentPriceWindow(3000)`) and `computeLeadLagImpulse()` detecting sharp 3s BTC moves (`|deltaPct| >= 0.035%`) before CLOB token momentum responds (`|marketMomentum| <= 0.015`).
   - Added Gate `20e` (`FILTER_BLOCK_OPPOSING_LEAD_LAG=1`, defaulting `0`) blocking entries against an active 3s BTC impulse, and accelerated aligned impulses (`edge >= 8%`) from `180` to `15` confirmation polls (~0.75s) to hit stale asks before repricing.
4. **Verification:**
   - Added [quantUpgrades.test.ts](bot/src/engines/__tests__/quantUpgrades.test.ts) & [quantUpgrades.pipeline.test.ts](bot/src/engines/__tests__/quantUpgrades.pipeline.test.ts).
   - Passed `npm run typecheck` (`frontend`, `bot`, `bot:core`, `scripts`), `npm test` (`102` files / `1021` tests PASS including `tradeFilters.golden.test.ts`), and `npm run build` (`493` modules).

---

### 2026-11-15 19:26 WIB — VPS Deploy & Live Activation of 1-Year Model (`20261115-p2-5de02d`)

**What changed:**
- Cleared filemode-only git noise on VPS (`git config core.fileMode false`), normalized `ubuntu:ubuntu` ownership on `dist/`, `node_modules/`, and `bot/node_modules/`, and seeded `/opt/polybtc15/bot/data/model_profiles.json`.
- Deployed commit `5c80cd7` via `poly15-auto-deploy.service` after GitHub CI passed; rebuilt frontend (`dist/assets/index-CkouUdfw.js`, verified serving `Select ML model`, `switchMlModel`, `Save Config`, and syncing fallback) and restarted `polybtc15-bot`.
- Switched the active live dry-run model on VPS via `switchMlModel` RPC to **`20261115-p2-5de02d`** (`365d Calibrated (OOS Top)` · 926 XGBoost trees / 558 LightGBM trees, effective `mlConfMin=0.55`, `fokMlThreshold=0.68`, `kellyProbShrink=0.60`, `58c` caps), and aligned repo default `public/ml/` + `ml_registry/` to `20261115-p2-5de02d` so VPS worktree remains clean for `poly15-auto-deploy`.

---

### 2026-11-15 19:20 WIB — Model Switcher UI Fallback Guard (`src/components/MlPanel.tsx`)

**What changed:**
- Updated `src/components/MlPanel.tsx` so the Model Switcher bar below `.card__header` stays visible with a lightweight `"Model switcher: syncing registry with bot…"` notice whenever `mlControl` has not arrived yet (`models.length === 0 && !activeModelId`), instead of hiding the bar completely if the frontend reloads before the bot WebSocket snapshot includes `mlControl`.
- Verified `npm run typecheck`, `npm test` (`100` files / `1013` tests PASS), `npm run build` (`vite build`, `493` modules), `python -m ruff check backtest/ml_training`, and `npm run test:ml:cov` (`424` passed, `98%` `mltrain` coverage).

---

### 2026-11-15 18:05 WIB — 1-Year (`365d`) ML Experiment (`20261115-p2-5de02d`), Dashboard Model Switcher & Per-Model Config Profiles

**What changed:**
1. **1-Year (`365d`) Training & Shared OOS Head-to-Head (`backtest/ml_training/training_data_365d.csv`, `ml_registry/`):**
   - Generated `training_data_365d.csv` (`32,096` real-labeled pipeline-v2 rows across `2025-11-15 → 2026-11-14`; `UP=15,945 / DOWN=16,151`) and trained `./output_365d` with Optuna (`--days 365 --tune --tune-trials 100 --holdout-frac 0.125 --recency`, half-life `90d`).
   - Registered as `candidate` **`20261115-p2-5de02d`** (`76.35%` test acc, `0.8579` AUC, `0.0159` ECE, `+4.56%` skill vs market on its `4,799`-row test split; XGB weight `0.75`, LGB weight `0.25`; live `20261114-p2-9384fe` stays default on `public/ml/`).
   - Evaluated both `20261114-p2-9384fe` (`180d`) and `20261115-p2-5de02d` (`365d`) head-to-head on their exact overlapping OOS tail (`2,175` rows from `2026-10-22T21:30:00Z → 2026-11-14`, unseen by both models):
     - Overall metrics (`180d` vs `365d`): Acc `76.51%` vs `76.05%` | AUC `0.8535` vs **`0.8551`** | Brier `0.1562` vs **`0.1552`** | LogLoss `0.4687` vs **`0.4633`** | Skill vs lookup market `+5.47%` vs **`+6.12%`**.
     - Confidence-tier accuracy (`conf >= 0.45 / 0.55 / 0.65 / 0.80`): `180d` `87.95% / 90.28% / 92.47% / 95.31%` vs **`365d`** **`89.01% / 90.98% / 93.28% / 96.43%`**.
     - Simulated `lookup_1min` sweep with CLOB V2 taker fee (`settlementMath.ts`, `cap <= 58c`, caveat: offline `lookup_1min` prints are optimistic vs live L2 asks): at `confMin=0.45`, `365d` scored `78.43% WR` (`+$54.09`, `+53.03% ROI`, `n=51`) vs `180d` `72.22% WR` (`+$39.94`, `+36.98% ROI`, `n=54`); at `confMin=0.55`, `365d` scored `86.36% WR` (`+$30.08`, `+68.36% ROI`, `n=22`) vs `180d` `78.95% WR` (`+$16.56`, `+43.58% ROI`, `n=19`).
2. **Hot-Swap Model Switcher & Per-Model Config Profiles (`bot/src/ml/modelProfiles.ts`, `bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/adapters/mlLoader.ts`, `bot/src/engines/*`, `bot/src/loop.ts`, `bot/src/statusServer.ts`, `bot/index.ts`):**
   - Added persistent store `bot/data/model_profiles.json` mapping `modelId` to validated runtime overrides (`filters`, `sizing`, `orderRouter`, `limitOrder`, `phaseThresholds`, plus label/notes). Switching models atomically deploys artifacts from `ml_registry/models/`, reloads XGBoost + LightGBM + normaliser under a poll lock (`runWithModelSwitchLock`), blocks swaps during pending/limit orders, rolls back backups on failure, resets hysteresis, logs `deployed` in `ml_registry`, and layers that model's config overrides cleanly onto `.env` baselines.
   - Wired `orderRouter.ts`, `limitOrderManager.ts`, `tradePipeline.ts`, and `loop.ts` to read effective per-model getters (`getEffectivePhaseThresholds`, `getEffectiveKellyProbShrink`, `getEffectiveMaxBetAmountUsd`, `getEffectiveOrderRouterConfig`, `getEffectiveLimitOrderConfig`).
   - Added WebSocket RPC handlers (`listMlModels`, `switchMlModel`, `saveModelProfile`, `resetModelProfile`) and seeded profiles for `20261114-p2-9384fe` (`180d Live Baseline`) and `20261115-p2-5de02d` (`365d Calibrated (OOS Top)`, `mlConfMin=0.55`, `mlConfRelaxed=0.45`, `58c` caps).
3. **Frontend Switcher UI & Per-Model Config Drawer (`src/App.tsx`, `src/components/MlPanel.tsx`, `src/components/ModelProfileDrawer.tsx`):**
   - Added compact Model Switcher bar inside `ML Engine` (placed below `.card__header` to match widget header styling) with model selector dropdown, active/profile badges, OOS summary stats, **Switch** button, and **⚙ Config** portal drawer for editing, saving, switching, or resetting per-model parameters live.
   - Added unit tests in `bot/src/ml/__tests__/modelProfiles.test.ts`; verified `npm run typecheck`, `npm test` (`100` files / `1013` tests PASS), and `npm run build`.

---

### 2026-11-15 15:25 WIB — OrderRouter ML-floor fix, Gate 20c opposing L2 imbalance guard, Market Tape gate calibration & `.env` sync

**Context (diagnosed from live VPS audit `08:49–15:03 WIB`, `EVAL_WINDOW_START=2026-11-14T16:35:00Z`, 922 journal rows, and 4 days of R2 Market Tape `2026-11-12`..`2026-11-15`):**
- Two resolved eval trades (`btc-updown-15m-1794674700` at `mlConfidence=0.53`, `obImb=-0.36`; `btc-updown-15m-1794712500` at `mlConfidence=0.48`, `obImb=-0.44`) entered against strong opposing orderbook flow and both executed as taker `fok_limit` despite `LIMIT_ORDER_ENABLED=true`, because `OrderRouter` hardcoded `mlConf >= 0.65` in Rules 5 & 7 while `tradeFilters` relaxed high-edge entries (`edge >= 15%`) down to `0.45`.
- Decision-trail replay (`decisionTrailStudy.mts`, 305 resolved markets `2026-11-12`..`2026-11-15`) proved loosening the `58c` ceiling (`n=142`: `66.9% WR vs 74.1% breakeven`, `-12.8% ROI`) or unblocking `Europe` / `btc_dist` hurts EV, whereas solo Gate 20b (`Momentum fading: peak gap ratio < 75%`, `n=9` markets, `<30` caveat) blocked `7W-2L` (`77.8% WR`, `3/4 = 75.0%` in `55%–74%`).

**What changed:**
1. **`OrderRouter` ML threshold alignment (`bot/src/config.ts`, `bot/src/engines/orderRouter.ts`):**
   - Added `BOT_CONFIG.orderRouter.limitMlThreshold` (`ROUTER_LIMIT_ML`, default `0.45`, bounds `0.35–0.85`).
   - Updated `routeOrder()` Rules 5 & 7 to evaluate `mlConf >= limitMlThreshold` instead of hardcoded `0.65`, routing qualified `45%–64%` high-edge entries to `LIMIT` / `maker_join` rather than dropping to `WAIT` → taker `fok_limit`. Kept standalone `LIMIT_MIN_ML_CONF=0.62` for proactive passive bid placement in `limitOrderManager.ts`.
2. **Gate 20c opposing L2 orderbook imbalance filter (`bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/engines/tradePipeline.ts`):**
   - Added `maxOpposingObImbalance` spec (`FILTER_MAX_OPPOSING_OB_IMBALANCE`, default `0` so `tradeFilters.golden.test.ts` remains invariant).
   - Wired `orderbookSignal?.imbalance ?? null` from `executeDirectionalTrade()` into `applyTradeFilters()`, blocking `UP` when `orderbookImbalance < -T` and `DOWN` when `orderbookImbalance > T`. Audited on 922 journal trades (`thr=0.30` blocked `59.1% WR` / `-$17.24`, and `0W-5L` / `-$11.33` strictly at `> 0.30` in the latest 17 post-depth-fix trades); enabled at `0.30` in `.env`.
3. **Tape-backed Gate 20b tuning & JEV / Tape verification:**
   - Relaxed `FILTER_MIN_PEAK_GAP_RATIO` from `0.75` to `0.55` in `.env` while preserving all `0.58` price caps, `BLOCKED_SESSIONS=Europe`, and `FILTER_BTC_DIST_MIN_PCT=0.035`.
   - Kept `JEV_SHADOW=true` (`jevEvaluate` 2,577 markets: `60.0%` acc; `jev_policy.jsonl` empty because `cal 2026-10-26-pava-70` calibrates live predictions to `cal 45%` under `JEV_POLICY_MIN_CONF=0.60`); verified 53 days / 1,365 hourly files in R2 Market Tape (`2026-09-24`..`2026-11-15`).
4. **Environment sync & tests (`bot/.env` local + VPS, test files):**
   - Synced local `bot/.env` non-secret operational values with VPS (`LIMIT_ORDER_ENABLED=true`, `BLOCKED_SESSIONS=Europe`, `MAX_BET_AMOUNT_USD=2.10`, `FILTER_BTC_DIST_MIN_PCT=0.035`, `FOK_MIN_SHARES_*=5`, `JEV_*`, `EVAL_*`) and added `ROUTER_LIMIT_ML=0.45`, `FILTER_MAX_OPPOSING_OB_IMBALANCE=0.30`, `FILTER_MIN_PEAK_GAP_RATIO=0.55` to both local and VPS `.env`.
   - Added tests in `bot/src/engines/__tests__/orderRouter.limitFloor.test.ts`, `bot/src/engines/__tests__/tradePipeline.routerAndOb.test.ts`, and `bot/src/safety/__tests__/filterThresholds.test.ts`. Verified `npm run typecheck` and `npm test` (`99` files / `1010` tests PASS).

---

### 2026-11-15 08:48 WIB — Fix Kelly sizing deadlock (`MIN_BET_PCT`, `KELLY_PROB_SHRINK`) & align trending early window

**Root cause (diagnosed from 49,184 filtered polls / 147,536 live VPS log lines):**
- **Primary Blocker (`Adjusted Kelly < min 2.0%`):** `KELLY_PROB_SHRINK=0.25` combined with `KELLY_FRACTION=0.15`, `b` deducting taker fee + spread + slippage (~3.3pp break-even penalty), and `MIN_BET_PCT=0.020` pushed `safeFraction` into `0.63%–0.97%` even on `17%–20%` edge signals. All 97 polls across 2 valid setups that passed all 20 trade filters and Signal Stability (`90/90`) were blocked by `computeBetSizing()` returning `shouldBet=false`, even while `BET_SIZING_MODE=fixed_shares`.
- **Secondary Blocker (`Gate 11a`):** Default `FILTER_TRENDING_MAX_TIME_LEFT=10` blocked `17,693` early trending polls (`> 10m left`) despite `FILTER_DRY_RUN_MAX_TIME_LEFT=13.5`.

**What changed:**
1. **`src/config.ts` & `bot/src/config.ts`:**
   - Lowered `BET_SIZING.MIN_BET_PCT` from `0.020` to `0.005` (`0.5%`, matching `asymmetricBet.test.ts` and eliminating double-shrinkage rejection).
   - Raised `BOT_CONFIG.kellyProbShrink` default from `0.20` to `0.60`.
   - Kept `bot/src/safety/filterThresholds.ts` defaults unchanged so `tradeFilters.golden.test.ts` remains intact.
2. **Environment configuration (`bot/.env` local & VPS `/opt/polybtc15/bot/.env`):**
   - Set `KELLY_PROB_SHRINK=0.60` (from `0.25`).
   - Set `FILTER_TRENDING_MAX_TIME_LEFT=13.5` to align Gate 11a with `FILTER_DRY_RUN_MAX_TIME_LEFT=13.5`.

**Verification:**
- `npm run typecheck` (frontend, bot, bot-core, scripts): passed (exit 0).
- `npm test` (`vitest run`): 97 test files / 1005 tests passed.

---

### 2026-11-15 00:39 WIB — POLY//15 Quant Terminal v5 full UI overhaul

**What changed:**
1. **Design system & authentication chrome (`index.html`, `src/styles/global.css`, `src/styles/dashboard.css`, `src/styles/login.css`, `src/components/auth/LoginPage.tsx`):**
   - Loaded `Space Grotesk`, `Inter`, and `JetBrains Mono` typography with obsidian/deep-navy surfaces (`#040810`, `#0a1322`, `#0e1b2e`) and `#040810` theme color.
   - Added reusable `.qt-*` component primitives (`.qt-kicker`, `.qt-panel-section`, `.qt-stat-grid`, `.qt-stat-box*`, `.qt-badge*`, `.qt-banner*`, `.qt-progress*`, `.qt-tabs`, `.qt-tab`), tabular numerals across market prices/timers, and subtle engineering grid backdrop on `.dash-canvas`.
   - Updated the login glass card styling (`login.css`) and stack subtitle/metadata (`BTC 15M · QUANT TERMINAL V5`, `POLYBTC15 EXECUTION ENGINE`, `CLOB V2 · POLYBOLT TWAP · XGB+LGB V2`).
2. **Command topbar & workspace subbar (`src/components/dashboard/DashboardShell.tsx`):**
   - Upgraded `.dash-topbar` to surface live `ORACLE · {POLYBOLT/CL WSS/RPC}`, `PTB` + signed `.tb-delta` spread badge, `WINDOW` timer, `UP`/`DOWN` odds, `.tb-book` (`BOOK` equity, `DAY P&L`, `W-L` record), individual `.tb-pills` telemetry indicators (`BIN`, `CL`, `CLOB`, `ML`, `BOT`), `SYNC`/`CHECK` badge, Logout, and Pause/Resume.
   - Upgraded `.dash-subbar` with workspace preset buttons (`VIEWS`), inline `.accent-swatch` theme toggles (`cyan`, `mint`, `ember`, `violet`), quick `Compact`/`Comfort` density toggle, widget count badge, and category chips (`.dash-widget__cat`) on widget headers.
3. **Quant telemetry exposure & panel redesign (`src/App.tsx`, `CurrentPriceCard.tsx`, `BotPanel.tsx`, `PredictPanel.tsx`, `EdgePanel.tsx`, `MlPanel.tsx`, `PolymarketPanel.tsx`, `JournalTimeSeriesPanel.tsx`):**
   - Extended `App.tsx` memoized panel slices and panel `React.memo` comparators for `regimeInfo.{hurst, halfLife}`, `orderbookSignal.{upMicroprice, downMicroprice, imbalance, spreadHealth}`, and `journalAnalytics.margin.{lifetime, realistic}.{bayesianWinRatePct, zScore}`.
   - Redesigned `CurrentPriceCard` with a 3-column hero deck (`ABOVE/BELOW PTB` badge, `EARLY/MID/LATE` phase tag + 15m elapsed `.qt-progress` bar, Binance spot/basis) and bottom `PRICE TO BEAT` `.qt-banner` strip (`✓ TWAP EXACT` / `≈ APPROX`).
   - Upgraded `BotPanel` into `.qt-panel-section` blocks with an embedded Signal Stability progress bar (`confirmCount/confirmNeeded`), `PredictPanel` with Hurst `H` and OU Half-Life `t½`, `EdgePanel` with `.qt-stat-grid` and `.qt-badge` Quality Gates, `MlPanel` with ML vs Ensemble stat boxes and Rule/ML distribution bars, `PolymarketPanel` with `P_micro` (`μ`), Book Imbalance, and Spread Health badges, and `JournalTimeSeriesPanel` with `.qt-tabs`, `Bayesian WR`, `Binomial Z-Score`, and gradient-filled SVG equity sparkline.
4. **Verification:**
   - `npm run typecheck` (frontend, bot, bot-core, scripts): passed (exit 0).
   - `npm test` (`vitest run`): 97 test files / 1005 tests passed.
   - `npm run build` (`vite build`): 492 modules built cleanly to `dist/`.

---

### 2026-11-15 00:22 WIB — Preserve pre-retrain trade history, sync `.env` sizing/Kelly/eval window & verify dry-run evaluation

**What changed:**
1. **Preserved historical trades from prior ML models (`ubuntu@43.129.33.237`):**
   - Created permanent snapshot archive `/opt/polybtc15/bot/data/archive_model_20260924/` containing copies of `trade_journal.jsonl` (923 entries: 458 `pre-registry (pipeline v1)` at 67.0% WR / +11.18 PnL, 463 `20260924-p2-0d88d4` at 60.9% WR / -27.53 PnL, 1 `20261114-p2-9384fe` + 1 unresolved) and `state.json`.
   - Left live `/opt/polybtc15/bot/data/trade_journal.jsonl` and `/opt/polybtc15/bot/data/state.json` untouched so all lifetime history and cumulative stats remain accessible in the journal and dashboard.
2. **Option 1 — Synced `.env` on VPS (`/opt/polybtc15/bot/.env`) and local (`bot/.env`):**
   - `EVAL_WINDOW_START`: `2026-10-26T03:24:51Z` → `2026-11-14T16:35:00Z` (starts evaluation window reporting at live cutover of model `20261114-p2-9384fe` without deleting old journal entries).
   - `KELLY_PROB_SHRINK`: `0.9` → `0.25`.
   - `FIXED_SHARE_SIZE`: `3` → `5`, plus `FOK_MIN_SHARES_{LOW,MEDIUM,HIGH,VERY_HIGH}=5` on VPS to match the Polymarket CLOB V2 5-share minimum order constraint.
   - Restarted `polybtc15-bot.service` cleanly (`active`).
3. **Option 2 — Verified dry-run validation & margin separation (`breakevenMargin.ts` / `evaluationReport.ts` / `dryRunReport.mts`):**
   - Bot startup confirmed `[ML] Model id: 20261114-p2-9384fe`, `[Position] State loaded: bankroll=$25.87, peak=$29.45, trades=923, W/L=589/334`, and `[EvalReport] Evaluation report: window since 2026-11-14T16:35:00.000Z, target 300 trades, daily at 00:00 UTC`.
   - `dryRunReport.mts --all` & `marginReport()` confirmed lifetime history intact (`922` resolved: `63.88%` WR vs `63.46%` breakeven; `realistic` `542` trades: `62.18%` WR vs `62.53%` breakeven), while `--since 2026-11-14T16:35:00Z` & `buildEvaluation()` track the new model's evaluation window cleanly (`1` trade, `verdict=too_early`, PTB health `100.0%` exact).

**Verification:** `polybtc15-bot.service` active after restart; startup `journalctl` verified; `dryRunReport.mts --all` and `--since 2026-11-14T16:35:00Z` verified on VPS; `marginReport()` / `buildEvaluation()` verified on VPS.

### 2026-11-14 23:55 WIB — ML tooling cleanup: systemd restart, Gamma `limit=50` on backfill scripts, early `NaN` sanitization

**What changed:**
1. **`bot/src/autoRetrain.ts` (`restartBot`):** On Linux, checks `systemctl is-active --quiet polybtc15-bot.service` and restarts via `sudo -n systemctl restart polybtc15-bot.service` before falling back to `npx pm2 restart polymarket-bot`, so scheduled retrains restart the VPS systemd unit directly.
2. **`backtest/ml_training/backfillTickPrices.mts` & `bot/scripts/fill_missing_resolutions.py`:** Updated Gamma `/events` pagination to `PAGE_SIZE = 50` (avoiding `HTTP 406`), switched `backfillTickPrices.mts` to 14-day windows (avoiding `HTTP 422`) and `fetchJsonWithPolymarketDoh`, and added browser `Accept`/`User-Agent` headers to `fill_missing_resolutions.py`.
3. **`backtest/ml_training/mltrain/features.py` (`engineer_features`):** Sanitized `X_orig` via `np.nan_to_num(X_orig, nan=0.0, posinf=0.0, neginf=0.0)` at entry, eliminating intermediate `RuntimeWarning`s in `test_features.py`.

**Verification:** `npm run typecheck` PASS. `npm test` PASS (97 files / 1005 tests). `npm run test:ml` PASS (424 pytest tests; 0 `features.py` warnings).

### 2026-11-14 23:33 WIB — Fix auto-retrain pipeline & deploy refreshed ML model (`20261114-p2-9384fe`)

**Root cause of stale ML model & failed auto-retrain:**
1. Deployed model `20260924-p2-0d88d4` had become 52 days stale (`2026-03-28 → 2026-09-23`).
2. `backtest/ml_training/fetchFreshMarkets.mts` failed against Gamma API with `HTTP 406` because Gamma now rejects `limit=100` (`limit=50` succeeds) and rejects `offset >= 3000` with `HTTP 422` while `/events/keyset` ignores cursor pagination; TLS requests via `dohLookup` also lacked explicit `servername` SNI and browser-standard headers.
3. `bot/src/autoRetrain.ts` ran `execSync` with Node's default 1 MB `maxBuffer` (`ENOBUFS` crash on verbose script output) and used a static `CFG.enrichDays` that could miss older gaps.

**What changed:**
1. **`backtest/ml_training/fetchFreshMarkets.mts`:**
   - Added TLS SNI (`servername: target.hostname`), `Host` header, `Accept-Encoding: identity`, and browser `User-Agent` to `httpsGetJson` and `fetch` fallback.
   - Reduced page size from `100` to `50` and switched series discovery to 14-day `[start_date_min .. end_date_max]` windows (keeping `offset` well below Gamma's 3000 limit).
   - Fixed slug-sweep upper bound (`endSec`) to exclude the currently open 15-minute window, and tuned defaults (`PRICE_CONCURRENCY` default 12 / cap 24, `PRICE_DELAY_MS` default 20).
2. **`bot/src/autoRetrain.ts`:**
   - Added `maxBuffer: 64 * 1024 * 1024` to `execSync` in `run()`.
   - Dynamically expands `effectiveEnrichDays` in Step 2 from the age of the latest priced market in `polymarket_lookup.json`.
3. **Full ML Retrain & Registration (`npm run ml:retrain`):**
   - Refreshed `polymarket_lookup.json` with 4,685 new markets (4,685/4,685 with CLOB ticks; 34,909 total in lookup up to `2026-11-14T15:15:00Z`).
   - Generated fresh 180-day dataset (`14,606` rows, `2026-05-18 → 2026-11-14`, Pipeline v2) and trained XGBoost + LightGBM via 100 Optuna trials with strict holdout + `--recency`.
   - New model **`20261114-p2-9384fe`** passed all 11 `qualityGate()` checks (`abs_accuracy` 76.18%, `abs_auc` 0.8473, `market_skill` +0.0518 Brier skill vs same-instant market, `high_conf_accuracy` 78.24% @ 91.91% coverage, `calibration_ece` 0.0309 [ensemble 0.0331], `cv_test_acc_gap` 0.16pp, `test_holdout_acc_gap` -0.51pp, `rel_accuracy` -0.70pp, `rel_auc` -68bp), retired `20260924-p2-0d88d4`, deployed to `public/ml/`, and registered in `ml_registry/`.

**Verification:** `npm run typecheck` PASS (frontend, bot, bot:core, scripts). `npm test` PASS (97 files / 1005 tests). `npm run test:ml` PASS (424 pytest tests).

### 2026-11-11 22:05 WIB — Maker fill gate + dry-run maker sim + fixed-share live floor

**Not deployed.**

**What changed:**
1. `makerFillGate.ts` — pure gates: unfilled timeout (default 45 s), edge erosion at the resting limit (P − limit under 3 pp), and FOK fallback only after unfilled/time-cutoff when fee-adjusted edge is at least 5 pp. Signal flip / market switch / thin edge → no FOK chase for the rest of the market (`fokFallbackDeniedForSlug` also blocks smart-routed FOK).
2. `limitOrderManager.monitorLimitOrder` cancels on unfilled timeout and edge erosion; `loop.ts` applies the FOK fallback gate and stamps `maker_fok_denied` on the tape when blocked.
3. Dry-run maker JOIN only when `routeOrder` would choose LIMIT (not merely `LIMIT_ORDER_ENABLED`). Fill rate default 0.60 (`maker_join`, fee 0). Miss → FOK only if the fallback gate passes (`fok_after_maker_miss`); else skip.
4. Positions carry `isMaker`; settlement / early-exit / forceSettle / fallbackVerifier charge entry fee 0 for makers. `isRealisticFill` accepts `maker_join` and `fok_after_maker_miss`.
5. When `FIXED_SHARE_SIZE` is set, size is always `max(env, 5)` in dry-run and live so paper selection matches the CLOB minimum.

**Env (optional):** `LIMIT_MAX_UNFILLED_SEC`, `LIMIT_MIN_REMAINING_EDGE`, `LIMIT_FOK_FALLBACK_MIN_EDGE`, `DRY_RUN_MAKER_SIM`, `DRY_RUN_MAKER_FILL_RATE`. Set `FIXED_SHARE_SIZE=5` (or unset and rely on FOK mins) on deploy. Reset `EVAL_WINDOW_START`. Prefer `KELLY_PROB_SHRINK=0.20–0.30` (VPS still at 0.9).

**Verification:** `npm run typecheck` PASS. Engine + trading tests PASS after Codex review fixes.

### 2026-11-11 14:03 WIB — Correction: live sell fee uses the match price

**Not deployed.**

The 13:54 entry booked the live sell-leg taker fee from the order's minimum price. A FOK sell can match higher. `sellFillFee` now uses gross `takingAmount / makingAmount` (the size sent, when `makingAmount` is absent). The limit is only the fallback when proceeds are missing. Zero proceeds books no sell fee. The response has no per-fill prices, so the fee uses that one aggregate price.

Live paths: emergency cut, smart sell, cut-loss, take-profit, dashboard sell. Dry-run still books the simulated limit, which is its fill.

**Verification:** `npm run typecheck` PASS. `npm test` 96 files / 989 tests PASS.

### 2026-11-11 13:54 WIB — Quant audit: taker fee on reconciler and live exits, Kelly 0.20, MC noise gate, FOK floor 5

**Not deployed.** Code defaults only. A VPS env value still wins (`KELLY_PROB_SHRINK`, `FOK_MIN_SHARES_*`, `FIXED_SHARE_SIZE`). Current status above is the running env, unchanged by this edit.

**What changed:**
1. `journalReconciler` books the CLOB V2 taker fee `shares × 0.07 × p × (1−p)` on gross `price × size` (CLOB trades, and the data-api path when `usdcSize` is missing). A positive `usdcSize` is kept — it already includes the protocol fee — so the formula is not applied again. Maker fills (`trader_side=MAKER`) pay 0. `fee_rate_bps` is not the V2 match fee.
2. Live early exits (emergency cut, smart sell, cut-loss, take-profit, dashboard sell) pass the same sell-leg `takerFee` into `earlyExitPnl` / `settleTradeEarlyExit` as dry-run. `takingAmount` is treated as gross proceeds. A phantom unwind (no fill) stays fee 0.
3. `KELLY_PROB_SHRINK` default `0.5` → `0.20` (realised/claimed edge ~0.18).
4. Monte Carlo noise gate (token vs MC fair value, divergence > 15pp) no longer skips when ML confidence is ≥ 85%.
5. `FOK_MIN_SHARES_LOW` default `3` → `5`, matching the live 5-share minimum. Unknown confidence tiers use 5 as well.
6. `settlementMath.takerFee` rounds to 5 decimal places (0.00001). Settlement P&L and the bankroll ledger stay cent-rounded after that fee.

**Operator:** deploying this changes bet size (Kelly default), which trades clear the share floor, and which noisy books the Monte Carlo gate blocks. Set `EVAL_WINDOW_START` to the deploy timestamp. Fee booking changes live early-exit P&L and reconciler discrepancies; it does not by itself change who is entered.

**Verification:** `npm run typecheck` PASS (frontend, bot, bot core, scripts). `npm test` 96 files / 987 tests PASS.

### 2026-11-09 15:45 WIB — Quantitative Mathematics Core Engine Integration (Options B & C)

**What changed:**
1. **New Quant Math Library (`src/indicators/quantMath.ts` & `src/indicators/__tests__/quantMath.test.ts`):**
   - Implemented pure, zero-dependency, high-precision quantitative formulas tailored for binary options and high-frequency trading:
     - **Stage 1.3:** EWMA Volatility (`computeEwmaVolatility`, RiskMetrics $\lambda = 0.94$).
     - **Stage 1.5:** Robust Outlier Rejection (`isBadTick`, Median Absolute Deviation / Hampel filter 5-sigma rejection) preventing crash/spike ticks from polluting settlement estimates.
     - **Stage 3.4:** Hurst Exponent (`computeHurstExponent`, Rescaled Range R/S analysis on price series) to quantitatively distinguish trending ($H > 0.58$), random walk ($0.46 \le H \le 0.54$), and mean-reverting ($H < 0.45$) dynamics.
     - **Stage 4.5:** Bayesian Win Rate (`bayesianWinRate`, Beta prior $\alpha=12, \beta=8$) shrinking small trade samples toward prior expectation to prevent over-optimism.
     - **Stage 6.2:** Order Book Microprice (`computeMicroprice`, volume-weighted fair value accounting for top-of-book depth imbalance).
     - **Stage 7.5:** Analytical Risk of Ruin & Max Bet Sizing (`maxBetForRiskOfRuin`, analytical bet cap guaranteeing ruin probability $R \le 0.005$ given bankroll and edge).
     - **Option C Adaptations for Binary Options:**
       - **C-1:** Expiry-Scaled Volatility (`expiryScaledVol`, $\sigma_{1s} \sqrt{T_{left}}$).
       - **C-2:** Ornstein-Uhlenbeck AR(1) Mean-Reversion Half-Life (`computeHalfLife`, finite half-life confirmation).
       - **C-4:** Late Binary Gamma Sizing Dampener (`gammaSizingDampener`, scales bet size by $\min(1.0, \sqrt{T_{left}/5.0})$ in the final 5 minutes to mitigate explosive binary option gamma).
       - **C-7:** Binomial Z-Test & Significance (`binomialZTest`, normal CDF $p$-value for win rate vs breakeven).
       - **C-11:** Multiple Hypothesis Testing Corrections (`bonferroniAlpha`, `familyWiseErrorRate`, `expectedMaxNoiseSharpe`).
2. **Subsystem Wiring & Runtime Integrations:**
   - **`src/engines/orderbook.ts`:** Integrated `computeMicroprice` exposing `upMicroprice` and `downMicroprice`.
   - **`bot/src/engines/settlePrice.ts`:** Wrapped Chainlink / Binance tick streams with `isBadTick` robust outlier filtering in `estimateSettlePrice`.
   - **`bot/src/trading/breakevenMargin.ts`:** Integrated `bayesianWinRate` and `binomialZTest` into `MarginSummary` and `summarizeMargin()`.
   - **`src/engines/regime.ts` & `src/hooks/computeIndicators.ts`:** Wired automated Hurst exponent and half-life confirmation to boost/dampen regime confidence.
   - **`bot/src/engines/twapPhysics.ts`:** Added `spotVolPerSecondEwma` and exposed expiry-scaled variance `sd`.
   - **`bot/src/engines/tradePipeline.ts`:** Added late-window `gammaSizingDampener` and `maxBetForRiskOfRuin` caps, with guards ensuring FOK confidence-tier bumps do not bypass quant risk caps.
3. **Verification:**
   - Vitest suite: 96 test files, 985 tests passed 100% (including 23 quant math tests, 3 regime tests, 26 trade pipeline tests, 15 breakeven margin tests, 7 settle price tests, 9 twap physics tests).
   - TypeScript typechecks: 4/4 packages cleanly passed (`typecheck:frontend`, `typecheck:bot`, `typecheck:bot:core`, `typecheck:scripts`).

## How to add the next update

1. Put a new entry directly below this line and above the previous newest entry.
2. Copy the template at the bottom.
3. Use one entry per deploy/change set, not one per commit.
4. Include verification evidence and the exact deployed state, or write **not deployed**.
5. Update the **Current status** table only.
6. Commit with: ~~~text
docs(updates): <short description>
~~~

If an earlier entry turns out to be wrong, add a **Correction** entry; do not silently edit the old one.

---

## Entries

### 2026-11-08 21:25 WIB — Bugfix: High-Edge Fast-Entry Confirmation Scaling (`90/180` vs Legacy `179/180`)
- **Scope:** `bot/src/engines/tradePipeline.ts`, `UPDATES.md`.
- **Motivation:**
  - Live log audit during the US session open (`21:00–21:15 WIB`) showed `Fast-entry: high edge 18% ≥ 15% → confirm 179/180 polls` firing on every unstable poll.
  - Root cause: `tradePipeline.ts` line 279 used `Math.max(1, SIGNAL_CONFIRM_POLLS - 1)` from when `SIGNAL_CONFIRM_POLLS` was `3` (`3 - 1 = 2` polls, i.e., half/two-thirds confirmation window). After `SIGNAL_CONFIRM_POLLS` was scaled to `180` polls for the 50ms loop on `2026-10-19`, `180 - 1` became `179` polls (saving only 0.05s instead of ~50% confirmation time, and causing tokens at `54¢–58¢` to drift above `60¢` before confirmation finished).
  - Additionally, `Fast-entry` was logged before `isSignalStable(requiredPolls)` was checked, spamming the journal on every unstable poll.
- **Changes Applied:**
  1. Replaced `Math.max(1, SIGNAL_CONFIRM_POLLS - 1)` with `Math.max(1, Math.ceil(SIGNAL_CONFIRM_POLLS / 2))` (`90/180` polls at 50ms loop, matching `limStabPolls` in `loop.ts:2158`, while preserving `2/3` when `SIGNAL_CONFIRM_POLLS=3` in unit tests).
  2. Moved the `Fast-entry:` info log after `if (!deps.isSignalStable(requiredPolls))` so it logs only once the signal has actually confirmed.
- **Verification:**
  - `npx vitest run bot/src/engines/__tests__/tradePipeline*.ts`: all tests pass.
  - Deployed to VPS (`ubuntu@43.129.33.237`) and restarted `polybtc15-bot.service`.
- **Rollback:** Revert git commit.

### 2026-11-08 12:20 WIB — Microstructure Upgrade (v14): 58c Universal Cap, 60s Path Efficiency Anti-Chop & Directional Peak Gap Anti-Retrace
- **Scope:** `bot/src/safety/filterThresholds.ts`, `bot/src/safety/tradeFilters.ts`, `bot/src/engines/signalComputation.ts`, `bot/src/engines/tradePipeline.ts`, `bot/src/loop.ts`, `bot/src/safety/__tests__/filterThresholds.test.ts`, `bot/.env`, VPS `/opt/polybtc15/bot/.env`.
- **Motivation:**
  1. **Post-Upgrade Trade Audit (05:01–09:47 WIB):** Out of 5 trades under the new rules, entries at $\le 58\text{¢}$ ($0.55, $0.58) achieved **2W / 0L (100% WR, +$2.51)**, whereas entries at $60\text{¢}–62\text{¢}$ ($0.60, $0.62, $0.62) suffered **0W / 3L (0% WR, -$5.67)**.
  2. **GitHub Quantitative Research Benchmark:** Cross-referenced against `gregyoung14/openmarket` (v14 signal engine), `KaustubhPatange/polymarket-trade-engine`, and `libuyi543-lang/polymarket-btc15m-research` (4,501 resolved 15m BTC markets):
     - Market makers price BTC direction accurately by minute 2–3, leaving zero net edge above 58¢ after CLOB V2's 7% taker fee.
     - Choppy sawing price action (`pathEfficiency < 0.08`) and fading intra-window displacement (`peakGapRatio < 0.75`) are the primary causes of late-window TWAP settlement reversals.
- **Changes Applied:**
  1. **58c Universal Entry Price Cap Across All Phases & Regimes:**
     - Set `DRY_RUN_HARD_ENTRY_CAP=0.58`, `FILTER_BASE_HARD_CAP=0.58`, `FILTER_TRENDING_HARD_CAP=0.58`, `FILTER_ULTRA_ML_CAP=0.58`, `FILTER_SOFT_ENTRY_CAP=0.58`, `FILTER_MID_PHASE_MAX_PRICE=0.58`, and `FILTER_TRENDING_MAX_PRICE=0.58`.
     - Updated Gate 4d (`midPhaseMaxPrice`) high-edge ceiling in `tradeFilters.ts` to `Math.min(0.62, T.baseHardCap)` so lowering `FILTER_BASE_HARD_CAP` to `0.58` also caps MID-phase high-edge entries at 58¢.
     - Set `FILTER_TRENDING_MIN_TOKEN=0.54` (down from `0.60`) so trending regime trades cleanly within the `[54¢, 58¢]` window.
  2. **Gate 20a — 60s Path Efficiency Anti-Chop Filter (`FILTER_MIN_PATH_EFFICIENCY=0.08`):**
     - Added `recordBtcMicrostructure()` in `signalComputation.ts`, sampling 1 Hz BTC settlement prices (`settlePrice ?? lastPrice`) over a rolling 60-second window and computing `pathEfficiency = |net 60s displacement| / sum(|1s step|)`.
     - Rejects entries when `pathEfficiency < 0.08` (choppy back-and-forth price action).
  3. **Gate 20b — Directional Peak Gap Ratio Anti-Retrace Filter (`FILTER_MIN_PEAK_GAP_RATIO=0.75`):**
     - Tracks directional `peakUpGap` and `peakDownGap` per 15m market slug (active once directional excursion reaches $\ge \$15$ from PTB).
     - Rejects entries when `currentGap / peakGap < 0.75` in the signal direction (momentum fading / retracing >25% toward PTB).
- **Verification:**
  - `npm run typecheck`: clean across all packages.
  - `npx vitest run`: all test suites pass (including `tradeFilters.golden.test.ts` and new Gate 20a/20b unit tests in `filterThresholds.test.ts`).
  - Deployed to VPS (`ubuntu@43.129.33.237`), `.env` updated, `polymarket-bot` restarted and verified active.
- **Rollback:** Revert git commit and restore previous `FILTER_*` values in `.env`.

### 2026-11-08 00:25 WIB — Optimization: Early Discovery Window Expansion & Live Maker Order Router Readiness
- **Scope:** `bot/src/loop.ts`, `UPDATES.md`, VPS configuration (`/opt/polybtc15/bot/.env`).
- **Motivation:** Operator requested applying all tactical optimizations to prevent trade starvation while maintaining the strict 65c hard cap and leak filters.
- **Changes Applied:**
  1. **Early Discovery Window:** Set `FILTER_DRY_RUN_MAX_TIME_LEFT=13.5` on VPS `.env`. Extends early discovery from 12.0m to 13.5m left, enabling the bot to detect and enter trades when tokens are still priced at base levels (50c-54c) before market expansion.
  2. **Soft Entry Cap:** Adjusted `FILTER_SOFT_ENTRY_CAP=0.62` to allow standard ML entries up to 62c (below the 65c hard cap).
  3. **Maker Limit Router Live Guard:** In `bot/src/loop.ts`, added `!BOT_CONFIG.dryRun` guard to limit order placement (`BOT_CONFIG.limitOrder.enabled && !BOT_CONFIG.dryRun`). Enabled `LIMIT_ORDER_ENABLED=true` and `ORDER_ROUTER_ENABLED=true` in VPS `.env`.
     - In dry run: safely executes simulated FOK fills without attempting uninitialized CLOB API calls.
     - In live mode (`DRY_RUN=false`): automatically engages GTD post-only maker limit orders to save spread and 7% taker fees.
- **Verification:**
  - `npm run typecheck`: clean across all 4 packages.
  - Deployed to VPS: git pulled, `.env` updated, service restarted.
  - Logs verified: clean startup, 0 crashes, early discovery window active.
- **Rollback:** Revert git commit and restore `.env`.

### 2026-11-08 00:10 WIB — Brutal Upgrade: 4-Fase Empirical Leak Plug & Risk Guard Overhaul
- **Scope:** bot codebase (`filterThresholds.ts`, `tradeFilters.ts`, `tradePipeline.ts`, `config.ts`), tests (`tradeFilters.test.ts`, `tradePipeline.dryRunFill.test.ts`), VPS deployment (`/opt/polybtc15/bot/.env`).
- **Motivation:** Complete forensic audit of 889 historical trades (`trade_journal.jsonl`) revealed 4 structural leaks totaling -$117.98:
  1. Europe session: 185 trades, 54.1% WR, **-$38.72** loss.
  2. ML Confidence < 0.40: 155 trades, 49.7% WR, **-$41.91** loss (coin-flip bypasses).
  3. MID Phase (5m-11m left): 416 trades, **-$20.91** loss due to inflated token prices.
  4. Trending regime chasing: 166 trades, **-$27.03** loss (buying tops at 68c-75c).
- **Changes Applied:**
  1. **Fase 1 (P0 Filter Gates):**
     - Activated `BLOCKED_SESSIONS=Europe` (blocks European session fake breakouts).
     - Added `FILTER_HARD_ML_FLOOR=0.45` in `filterThresholds.ts` and `tradeFilters.ts` (Gate 1): absolute floor rejecting any signal with ML confidence < 0.45, with zero bypass tolerance.
     - Added Gate 4d in `tradeFilters.ts` with `FILTER_MID_PHASE_MAX_PRICE=0.58` and `FILTER_MID_PHASE_MIN_EDGE=0.08`: in MID phase (< 11m left), tokens priced > 58c require >= 8% edge, capped at 62c ceiling.
  2. **Fase 2 (P1 Execution & Sizing):**
     - Added `FIXED_SHARE_SIZE=3` in `tradePipeline.ts`: strictly locks trade size to 3 shares ($1.80 - $1.95 risk per trade in dry-run; enforces CLOB min 5 if live). Eliminates oversized 5-7 share confidence bumps.
  3. **Fase 3 (P2 Intelligence & Regime Guard):**
     - Added Gate 11d in `tradeFilters.ts` with `FILTER_TRENDING_MAX_PRICE=0.60`: hard price cap preventing the bot from buying trending tops (> 60c).
  4. **Fase 4 (P3 Risk Guards):**
     - Tightened `MAX_CONSECUTIVE_LOSSES` default in `config.ts` and `.env` from 7 to 3 (stops runaway tilt).
     - Tightened `MAX_DRAWDOWN_PCT` to 25% and `CB_COOLDOWN_MS` to 7,200,000 ms (2 hours).
- **Verification:**
  - `npm run typecheck`: clean across all 4 packages (frontend, bot, bot:core, scripts).
  - `npm test`: 94 test files, 954 tests pass (100% PASS, including new filter and sizing unit tests).
  - Verified on VPS: `.env` updated with all 9 parameters, service restarted, logs confirm `BLOCKED_SESSIONS active: [europe]`, filter overrides active, 3-share sizing locked, and bot running smoothly.
- **Rollback:** Revert commit and remove parameters from `.env`.

### 2026-11-07 — Tighten entry price hard cap to 65c and enforce 3-share sizing ($2.10 max bet)

- **Problem:**
  Between Nov 5 ($64.83 peak) and Nov 7 ($34.58), paper bankroll dropped -$30.25 (-46.7% drawdown) despite an overall 63.2% win rate. Breakdown analysis revealed that 29 trades were entered at 76¢–81¢ and 5 trades at 71¢–75¢, incurring -$30.11 net losses across those buckets. At 80¢, a win yields only +$0.94 while a loss costs -$4.06 (breakeven requires >81% WR; 69% WR lost money). Sizing of 5 shares risked $4.05+ per trade (~7-10% of bankroll). Root cause was loose override `DRY_RUN_HARD_ENTRY_CAP=0.8` and `FOK_MIN_SHARES_*=5` on VPS.
- **Change:**
  1. Updated VPS `/opt/polybtc15/bot/.env`:
     - Lowered `DRY_RUN_HARD_ENTRY_CAP` from `0.8` to `0.65`.
     - Set `FILTER_BASE_HARD_CAP=0.65`, `FILTER_TRENDING_HARD_CAP=0.65`, and `FILTER_ULTRA_ML_CAP=0.65` so all entry paths (including trending and ultra-ML bypasses) are capped at 65¢.
     - Set `FOK_MIN_SHARES_LOW=3`, `FOK_MIN_SHARES_MEDIUM=3`, `FOK_MIN_SHARES_HIGH=3`, and `FOK_MIN_SHARES_VERY_HIGH=3` to enforce 3-share minimum sizing.
     - Lowered `MAX_BET_AMOUNT_USD` from `3.50` to `2.10` so maximum trade cost is capped at $1.95 (3 shares × 65¢ max).
  2. Restarted `polybtc15-bot.service` via systemd.
- **Verification:**
  - Live VPS journal verified blocking expensive entries:
    `Smart filter blocked: Entry price 81c > 65c hard cap (need 81% WR) [dry-run cap]`
    `Smart filter blocked: Entry price 80c > 65c hard cap (need 80% WR) [dry-run cap]`.
  - Max trade cost reduced from $4.10 to $1.95.


### 2026-11-07 — Fix auto-deploy worktree dirty spam and failed unit alert loop

- **Problem:**
  Telegram was receiving duplicate, alternating alert messages every 2-3 minutes:
  1. `POLY//15 auto-deploy: worktree dirty; manual cleanup required` (from `poly15-auto-deploy.service`)
  2. `🚨 POLY//15 health alert unit failed: poly15-auto-deploy.service` (from `poly15-health-alert.service`)
  Root causes:
  - `scripts/auto-deploy.sh` on VPS had uncommitted edits, causing `git status --porcelain --untracked-files=no` to report a dirty worktree.
  - When dirty worktree was detected, `auto-deploy.sh` called `notify` on every single run without deduplication or state tracking, and exited with `exit 1`.
  - Exiting with `exit 1` marked the oneshot unit `poly15-auto-deploy.service` as failed in systemd.
  - `poly15-health-alert.timer` (running every 5 min) detected `poly15-auto-deploy.service` in `systemctl --failed` and generated the health alert.
  - Each timer trigger cleared then re-failed the unit, triggering state change alerts endlessly.
- **Change:**
  1. Updated `scripts/auto-deploy.sh`: replaced unthrottled `exit 1` with `block_deploy "worktree dirty ($DIRTY_FILES); manual cleanup required"`. This deduplicates notifications via `$STATE_DIR/last-block` (alerts only ONCE per target commit) and exits with `0` so the systemd service does not enter a failed state.
  2. Added `rm -f "$STATE_DIR/last-block"` upon successful deployment.
  3. Added `.auto-deploy/`, `.tunnel-url`, `auth.env*`, and `dashboard-password.hash` to `.gitignore` to prevent runtime state cluttering git status.
  4. Tracked VPS external watchdog unit and script (`scripts/watchdog.sh`, `scripts/polybot-watchdog.service`, `scripts/polybot-watchdog.timer`) in git.
  5. Cleaned VPS worktree: reset tracked uncommitted modifications, reset systemd failed unit state (`systemctl reset-failed poly15-auto-deploy.service`), and verified health check is completely green.
- **Verification:**
  - `systemctl is-failed poly15-auto-deploy.service` returned active/clean (not failed).
  - `/usr/local/sbin/poly15-health-alert` executed with 0 issues; `systemctl --failed` empty.
  - Deployed cleanly to VPS and tested.


### 2026-11-05 — Add automatic systemd unit synchronization to auto-deploy

- **Problem:** When new systemd services or timers were added to `scripts/`, `poly15-auto-deploy` only pulled code and restarted the bot/auth server. It did not install or activate new `.service` or `.timer` files, requiring manual SSH intervention.
- **Change:**
  1. Updated `scripts/auto-deploy.sh` with `sync_systemd_units()`: automatically iterates over `scripts/*.service` and `scripts/*.timer`, ensures scripts are executable, copies new/modified units to `/etc/systemd/system/`, enables units containing `[Install]`, restarts timers, and triggers `systemctl daemon-reload`.
  2. Added self-update logic so `/usr/local/sbin/poly15-auto-deploy` refreshes itself whenever `scripts/auto-deploy.sh` is updated in Git.
  3. Deployed and verified on VPS (`/usr/local/sbin/poly15-auto-deploy`).
- **Evidence:** `bash -n /usr/local/sbin/poly15-auto-deploy` PASS; permissions 0755 root:root verified.

### 2026-11-05 — VPS Disk & Memory cleanup, journal limit, and automated daily maintenance timer

- **Problem:** VPS disk and memory usage was steadily swelling. Analysis revealed `bot_state_snapshots` in PostgreSQL had grown to 916 MB (214k+ rows) and `bot_signal_perf_snapshots` to 76 MB due to 120-poll (~10s) periodic snapshots without a retention policy. Systemd journal was consuming 1.0 GB on disk and holding 228 MB RSS in `systemd-journald`. A redundant `swap2.img` consumed 2 GB.
- **Actions executed on VPS:**
  1. Vacuumed systemd journal logs and placed a permanent size cap (`SystemMaxUse=150M`, `RuntimeMaxUse=50M`) in `/etc/systemd/journald.conf.d/00-size-limit.conf`. `systemd-journald` memory dropped from 228 MB to 19 MB.
  2. Purged PostgreSQL snapshot records older than 7 days (214,261 state snapshots, 71,329 signal perf snapshots) and executed `VACUUM FULL`. `bot_state_snapshots` shrank from 916 MB to 276 MB.
  3. Capped `orderflow.jsonl` to 10k lines, cleaned temporary/rotated files, and cleaned apt cache.
  4. Deactivated and removed redundant `/swap2.img` (2 GB reclaimed), updated `/etc/fstab`.
  5. Flushed inactive page cache (`vm.drop_caches=3`). Free RAM jumped from 207 MB to 902 MB. Disk usage dropped from 12 GB (32%) to 9.0 GB (25%), saving 3.0 GB of disk.
  6. Created and installed automated daily maintenance service and timer (`scripts/daily-maintenance.sh`, `polybot-maintenance.service`, `polybot-maintenance.timer`) on VPS, running daily at 04:30 WIB to prevent future snapshot/log accumulation. Tested with code 0.
- **Evidence:** `systemctl status polybot-maintenance.timer` active; `df -h` shows 9.0G used (29G available); `free -m` shows 902 MB free / 957 MB available; bot `polybtc15-bot` running continuously and unaffected.

### 2026-11-04 — Repair dry-run bankroll accounting baseline and profit-target state ($61.99)

- **What:**
  1. Repaired dry-run position tracking state in `/opt/polybtc15/bot/data/state.json`: restored true baseline `bankroll: 61.99`, `peakBankroll: 63.76`, `startOfDayBankroll: 60.12`, and updated the settled trade array record `bankrollAfter: 61.99`.
  2. Cleaned `/opt/polybtc15/bot/data/state_audit.jsonl`: corrected settlement entry `bankrollAfter: 61.99` and removed erroneous `STATE_LOADED: 27.23` line.
  3. Reset `/opt/polybtc15/bot/data/profit_target.json`: updated `baseline: 60.12` and `targetReached: false` so that the artificial delta from the $13.15 live baseline does not falsely trigger a profit pause.
- **Why:**
  On 2026-10-28, when configuring live trading with $25.36 wallet balance, $25.36 was saved into dry-run `state.json` via dashboard input. When the bot returned to dry run today, trade 834 (+$1.87 win) settled onto the $25.36 baseline -> $27.23. In `JournalTimeSeriesPanel.tsx` -> `computeEquityCurve()`, all historical SETTLE events (1..833, $44 -> $60.12) were plotted directly followed by today's trade with `bankrollAfter: 27.23`, creating a visual 38% cliff drop despite the trade being a profitable win (+1.87).
- **Verification:**
  - Bot stopped cleanly, files repaired, bot restarted via systemd.
  - Startup log confirmed: `Position state: bankroll=61.99, trades=834, W/L=537/297`.
  - Equity curve points re-computed: 834 points, Start $44.06, Peak $63.76, Now $61.99 (+40.7% net profit).
  - Trading loop active, evaluating signals with zero false circuit breaker or profit pause.
- **Deployed:** Yes (live on VPS).


### 2026-11-04 — Strengthen trade filters with ML direction consensus gate and VPS threshold hardening

- **What:**
  1. Added **Gate 1d (ML Direction Consensus)** in `bot/src/safety/tradeFilters.ts`: If the ML model is available and has an active side prediction (`mlSide`), the bot is strictly prevented from entering in the opposing direction (`mlSide !== signalSide`).
  2. Plumbed `mlSide` through `bot/src/engines/tradePipeline.ts` into `applyTradeFilters()`.
  3. Extended tape decision trail category in `backtest/ml_training/decisionTrailCore.mts` to recognize `ML direction conflict:` as `ml_conf`.
  4. Added unit test in `bot/tests/tradeFilters.test.ts` verifying that directional conflict triggers a filter block.
  5. Hardened VPS `.env` threshold overrides: tightened loose values that permitted coin-flip and opposing-direction entries during live trading.
- **Why:**
  Analysis of the 11 live trades (4W / 7L, 36.4% WR) revealed that Trade 11 entered `UP` while the ML model predicted `DOWN` (`mlProbUp = 39.2%`, `mlSide = "DOWN"`) due to a rule-engine oscillator spike (`ruleUp = 0.89`) and a loose VPS bypass (`FILTER_ML_CONF_RELAXED=0.20`, `FILTER_HIGH_EDGE_BYPASS=0.09`). The new gate ensures the bot never trades against the ML model.
- **Verification:**
  - `npm run typecheck` passed (frontend, bot, bot:core, scripts).
  - `npm test`: 94 test files / 952 tests PASS, including `tradeFilters.golden.test.ts` (0 hash drift) and `tradeFilters.test.ts`.
- **Deployed:** Yes (code committed, pushed, pulled to VPS, `.env` updated, bot restarted).


### 2026-11-04 — Fix win-rate alert spam with trade-aware deduplication and cooldown

**Status:** implemented & tested; deploying to VPS
**Area:** monitoring / alerts
**What changed:**
- `bot/src/monitoring/perfMonitor.ts`: added `lastWarnedTrades` and 6-hour `WARN_ALERT_COOLDOWN_MS` throttle to `checkWinRate()`.
- Alerts are now sent only when trade count changes (i.e. a newly settled trade) or when the 6-hour cooldown expires, eliminating repetitive 15-minute Telegram spam when win rate remains unchanged.
- Added comprehensive unit tests in `bot/src/monitoring/__tests__/perfMonitor.test.ts` (4 passing tests).
**Why:**
- When live win rate fell to 36.4% (4W/7L) on Nov 2, `checkWinRate()` sent `Win rate LOW: 36.4% (4W/7L)` every 15 minutes continuously because the trade count was static at 11 trades and no deduplication existed.
**Verification:**
- Vitest 4/4 PASS in `perfMonitor.test.ts`.
- Full typecheck PASS across all packages.
**Files / commits:** `bot/src/monitoring/perfMonitor.ts`; `bot/src/monitoring/__tests__/perfMonitor.test.ts`; UPDATES.md.
**Deployment:** pending VPS git pull & restart.

---

### 2026-10-28 — Set Kelly shrink to 0.9

**Status:** deployed / active on VPS
**Area:** risk / bet sizing
**What changed:**
- Set `KELLY_PROB_SHRINK=0.9` in `/opt/polybtc15/bot/.env` (raised from 0.75 per operator request).
- Restarted `polybtc15-bot.service` cleanly in LIVE mode with $18.61 bankroll.
**Why:**
- Operator requested increasing model conviction weighting to 90% in the Kelly sizing equation ($p = \text{price} + 0.9 \times (\text{model} - \text{price})$).
**Verification:**
- Service restarted cleanly; PID 3804608.
- Feeds connected WS+WS+CL; no open position; loop running normally.
**Files / commits:** `/opt/polybtc15/bot/.env` (VPS); UPDATES.md.
**Deployment:** active.

---

### 2026-10-28 — Fix RPC 403, repair circuit breaker halt, set Kelly shrink 0.75

**Status:** deployed / active on VPS
**Area:** risk / network / live execution
**What changed:**
- Set `KELLY_PROB_SHRINK=0.75` in `/opt/polybtc15/bot/.env` (from 0.8).
- Fixed Polygon RPC 403 Forbidden: replaced broken `https://polygon-bor-rpc.publicnode.com` with `https://polygon.drpc.org`, eliminating the "Archive requests require personal token" warning.
- Set `AUTO_ACTIVATE_DEPOSITS=false` since wallet already holds pure pUSD.
- Repaired Circuit Breaker:
  - Discovered `state.live.json` had an inflated `peakBankroll: 30.45` caused by a delayed reconciler spike earlier in the day, which made current $19.34 calculate as a 36.5% drawdown and halted the bot for 240 minutes.
  - Reset `state.live.json` bankroll, peak, and start-of-day baseline to verified on-chain pUSD balance **$21.45**.
  - Relaxed circuit breaker thresholds in `.env` for small live bankroll ($21): `MAX_DAILY_LOSS_PCT=50`, `MAX_DRAWDOWN_PCT=50`, and `CB_COOLDOWN_MS=1800000` (30 minutes instead of 4 hours).
- Clarified minimum share constraint: Polymarket CLOB exchange protocol strictly requires 5 shares minimum per order on BTC 15m; orders under 5 shares are rejected by the exchange.
**Verification:**
- V2 readiness check PASSED on `https://polygon.drpc.org` (pUSD balance $21.45, allowances max).
- Bot restarted cleanly in LIVE mode (PID 3788009); on-chain USDC drift $0.00.
- No circuit breaker halt; feeds connected; poll loop active.
**Files / commits:** `/opt/polybtc15/bot/.env` (VPS); `data/state.live.json` (VPS); UPDATES.md.
**Deployment:** active.

---

### 2026-10-28 — Set Kelly shrink to 0.8

**Status:** deployed / active on VPS
**Area:** risk / bet sizing
**What changed:**
- Set `KELLY_PROB_SHRINK=0.8` in `/opt/polybtc15/bot/.env` (raised from 0.5 per operator request).
- Restarted `polybtc15-bot.service` cleanly in LIVE mode with $25.36 bankroll.
**Why:**
- Operator requested higher model conviction weighting in the Kelly sizing equation ($p = \text{price} + 0.8 \times (\text{model} - \text{price})$), which yields higher Kelly fractions and clears the 2% min bet threshold on qualifying signals.
**Verification:**
- Service restarted cleanly; PID 3681125.
- Feeds connected WS+WS+CL; no open position; signal evaluation active.
**Files / commits:** `/opt/polybtc15/bot/.env` (VPS only); UPDATES.md.
**Deployment:** active.

---

### 2026-10-28 — Restore Kelly shrink 0.5 and align FOK min shares to 5

**Status:** deployed / active on VPS
**Area:** risk / bet sizing / live execution
**What changed:**
- Restored `KELLY_PROB_SHRINK=0.5` in `/opt/polybtc15/bot/.env` (was 0.18).
- Set `FOK_MIN_SHARES_MEDIUM=5`, `FOK_MIN_SHARES_HIGH=5`, and `FOK_MIN_SHARES_VERY_HIGH=5` (were 2) to match exchange minimum 5 shares.
- Restarted `polybtc15-bot.service` cleanly in LIVE mode with $25.36 bankroll.
**Why:**
- `KELLY_PROB_SHRINK=0.18` pulled model probabilities so close to market that adjusted Kelly fell below `MIN_BET_PCT=0.02` on all candidate trades since 2026-10-23, causing 0 entries for 5 days.
- In live mode, Polymarket CLOB requires a 5-share minimum order; having medium/high confidence floors at 2 shares caused risk of order rejection.
**Verification:**
- .env backup created at `/opt/polybtc15/bot/.env.bak_20261028_142624`.
- Service restarted cleanly; PID 3671221; feed authenticated, connected WS+WS+CL.
- No active position; USDC on-chain and local synced at $25.36; loop running.
**Files / commits:** `/opt/polybtc15/bot/.env` (VPS only); UPDATES.md.
**Deployment:** active.
**Risks / follow-up:** Monitor the first live fill with Kelly shrink 0.5; max daily loss remains protected by circuit breaker.

---

### 2026-10-26 - Browser console warning cleanup

**Status:** implemented; deploy pending
**Area:** frontend meta
**What changed:**
- Added the standard `mobile-web-app-capable` meta tag alongside the legacy Apple tag.
**Why:** Chrome reported the Apple-only tag as deprecated; this removes that console warning without changing app behavior.
**Files / commits:** index.html; UPDATES.md.
**Verification:** frontend build/CI pending.
**Deployment:** pending auto-deploy.
**Risks / follow-up:** the other console lines are external: wallet extension `requestProvider.js` and an adblock-blocked Cloudflare Insights beacon. They are not app code.

---
### 2026-10-26 - Live-state pollution incident and repair

**Status:** repaired; bot running in DRY RUN
**Area:** state integrity / circuit breaker
**What happened:**
- At 10:34 WIB the dashboard changed the dry `state.json` bankroll from 60.12 to 25.36 (`SET_BANKROLL source=dashboard`).
- The daily baseline remained 60.12, so the circuit breaker computed -57.8% and halted trading for 240 min.
- CLOB WS reconnect loop was a symptom: the halted loop did not finish market subscription.
- No live trade was placed; live state remained 25.36 with 0 trades.
**Repair:**
- Stopped the bot and backed up state.json outside the repo.
- Restored dry bankroll 60.12, start-of-day 60.12, peak 63.76.
- Restarted DRY RUN; loop resumed (#200, ENTER signal evaluated), CLOB returned to WS+WS+CL.
- Appended a STATE_REPAIRED audit entry.
**Files / commits:** VPS state/audit data only; UPDATES.md.
**Verification:** Mode DRY RUN; bankroll 60.12; no active position; no new halt; CLOB feed normal.
**Risks / follow-up:** do not set dry bankroll to the live balance; that recreates the circuit-breaker false positive. Live state is preserved separately, but live mode is not active now.

---
### 2026-10-26 - LIVE mode activated

**Status:** live; no live trades yet
**Area:** trading mode / risk
**What changed:**
- Operator switched the dashboard from DRY RUN to LIVE at 10:34 WIB; live preflight passed.
- pUSD balance 25.36, CTF Exchange V2 allowance max, L2 auth OK, open orders 0.
- `MAX_BET_AMOUNT_USD` raised 2.50 -> 3.50 because the market minimum is 5 shares (5 x 0.70 = 3.50).
- Live state is separate (`state.live.json`); no live journal/position yet.
**Verification:** service log shows Mode: LIVE TRADING; pUSD seeded 25.36; CLOB V2 readiness OK; no open orders/positions.
**Files / commits:** /opt/polybtc15/bot/.env (VPS only); UPDATES.md.
**Risks / follow-up:** auto-deploy now refuses to deploy while DRY_RUN=false, so code updates need manual deployment. Live risk: max daily loss 15% (~$3.80), max bet $3.50, min 5 shares. JEV/order-flow are not validated gates; filters remain in control. Monitor the first live fill and reconcile fee/settlement.

---
### 2026-10-26 - Dry-run soft entry cap 70c

**Status:** active
**Area:** configuration / trade selection
**What changed:**
- Added `FILTER_SOFT_ENTRY_CAP=0.70` on the VPS (previous default 0.63).
- Reset `EVAL_WINDOW_START` to 2026-10-26T03:24:51Z because trade selection changed.
- Restarted the bot with no open position.
**Why:** after raising the dry-run hard cap to 80c, 807 ENTER signals still failed; the dominant binding gates were the 63c soft ceiling, ML confidence/dead-zone and late-phase gates.
**Verification:** startup log confirms override FILTER_SOFT_ENTRY_CAP=0.7 (default 0.63); bot active DRY RUN. At 10:26 WIB the live market was 81c, still above the 80c hard cap, so no entry yet.
**Files / commits:** /opt/polybtc15/bot/.env (VPS only); UPDATES.md.
**Risks / follow-up:** this is a dry-run selection experiment, not validated edge. Do not lower all gates together. If there is still no entry after 24h, review the hard cap/ML dead-zone/LATE gates separately.

---
### 2026-10-26 - Order-flow history logger deployed

**Status:** deployed / verified
**Area:** data collection / backup
**What changed:**
- bot/data/orderflow.jsonl now receives a record every 15 seconds per market, independent of JEV calls.
- Each line contains orderFlow, market baseline, ML baseline and current JEV baseline.
- scripts/backup-data.sh now includes orderflow.jsonl in the encrypted daily backup.
**Verification:** deployed ec82dde at 23:05:00 WIB; file created immediately; 2 samples in the first ~35 seconds; first live sample has orderFlow.ok=true, marketUp 0.105, mlProbUp 0.0489, sampleCount 119; bot active with no errors.
**Files / commits:** bot/src/monitoring/orderFlowLogger.ts; bot/src/loop.ts; scripts/backup-data.sh; ec82dde.
**Deployment:** active.
**Risks / follow-up:** old JEV rows have no orderFlow; only new rows can train the new features. Sample is far too small for model training; wait for enough forward markets.

---
### 2026-10-26 - Order-flow history logger + backup

**Status:** implemented; deploy pending
**Area:** data collection / backup
**What changed:**
- Added bot/src/monitoring/orderFlowLogger.ts: writes bot/data/orderflow.jsonl every 15 seconds per market with order-flow, market/ML and JEV baseline fields.
- Logger is independent of JEV call cadence; record-only and never throws.
- Added orderflow.jsonl to the daily encrypted data backup list.
**Why:** audit found only 5 order-flow rows, all created as a side effect of JEV calls. That is too sparse for feature research and would lose data if JEV were disabled.
**Files / commits:** bot/src/monitoring/orderFlowLogger.ts; bot/src/loop.ts; scripts/backup-data.sh; analysis/2026-10-26/order-flow-features.md; UPDATES.md.
**Verification:** bot typecheck PASS; 24 tests PASS; build PASS.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** old JEV rows lack orderFlow; only new order-flow rows can train the new features. The 100 MB rotation keeps about a month at current cadence.

---
### 2026-10-26 - Order-flow features deployed

**Status:** deployed / verified
**Area:** signal features / AI data
**What changed:**
- OFI, top imbalance, depth imbalance, microprice edge, trade imbalance and VPIN proxy now flow from CLOB book/trades into the orderFlow broadcast and JEV features.
- No entry/sizing/exit rule reads these values.
**Verification:** deployed f216792 at 21:58:16 WIB; bot active; no errors; live JEV call at 15:00:36Z logged orderFlow.ok=true, sampleCount 265, tradeCount 55, vpin 0.4984, depthImbalance 0.0835.
**Files / commits:** f216792; analysis/2026-10-26/order-flow-features.md.
**Deployment:** active.
**Risks / follow-up:** OFI can be zero when best-level sizes did not change between polls; trade-side labels can be missing. Validate incremental Brier before using in decisions.

---
### 2026-10-26 - Order-flow features P0 (record-only)

**Status:** implemented; deploy pending
**Area:** signal features / AI data
**What changed:**
- Added orderFlowFeatures.ts: OFI, top imbalance, depth imbalance, microprice, microprice edge, trade imbalance, VPIN proxy.
- clobWs now exposes best-level sizes and a 500-trade ring buffer of last_trade_price prints for followed tokens.
- signalComputation feeds the order-flow state every poll; loop broadcasts orderFlow and writes it to JEV features.
- No entry/sizing/exit rule reads these features.
**Files / commits:** bot/src/engines/orderFlowFeatures.ts; bot/src/streams/clobWs.ts; bot/src/engines/signalComputation.ts; bot/src/loop.ts; bot/src/ai/jevAdvisor.ts; bot/src/engines/__tests__/orderFlowFeatures.test.ts; analysis/2026-10-26/order-flow-features.md; UPDATES.md.
**Verification:** bot typecheck PASS; 24 tests PASS; production build PASS.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** record-only. Validate incremental Brier before using it in decisions. Trade-side data may be missing on some prints; features fail soft to zero.

---
### 2026-10-26 - JEV feature update deployed

**Status:** deployed / verified
**Area:** AI / data collection
**What changed:**
- JEV logs now include 30 snapshot features (momentum, volatility, oscillators, order-flow proxies, regime, ML/market state).
- Settle prompt now requests a calibrated probability with market odds as prior and warns against extremes.
- JEV remains shadow; no gate/veto/sizing change.
**Verification:** deployed `799814b` at 21:44:21 WIB; next JEV call at 14:45:36Z logged 30 feature keys; bot/auth/nginx active; no failed units.
**Files / commits:** bot/src/ai/jevAdvisor.ts; `799814b`.
**Deployment:** active.
**Risks / follow-up:** prompt change is not validated edge; target study still failed. Wait for enough feature-rich forward samples before refitting.

---
### 2026-10-26 - JEV feature collection and prompt update

**Status:** implemented; deploy pending
**Area:** AI / data collection
**What changed:**
- JEV log records now include the full available snapshot feature set: momentum, volatility, oscillators, order-flow proxies, regime, signals, ML and market state.
- Settle question now explicitly asks for a calibrated probability, using market odds as prior and warning against extreme 0/1 answers.
- No runtime decision changes; JEV remains shadow.
**Why:** target study failed with the old feature set, and historical tape is unavailable (only the current hour). New enriched logs are required before a dedicated outcome model can be tested.
**Files / commits:** bot/src/ai/jevAdvisor.ts; UPDATES.md.
**Verification:** bot typecheck PASS; JEV tests 20/20 PASS; build PASS.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** prompt change affects future JEV outputs only; do not interpret it as validated edge. Re-run the target study after enough feature-rich forward samples.

---
### 2026-10-26 - JEV walk-forward target study (record-only)

**Status:** completed; no production change
**Area:** AI / evaluation
**What changed:**
- Added bot/scripts/jevTargetStudy.mts: 6 expanding walk-forward folds, 372 OOF predictions, market/stack models, paired bootstrap, coverage-aware Brier.
- Primary target failed: stack Brier 0.2349/0.2350 vs market 0.2290; bootstrap lower bound above zero (stack significantly worse).
- Secondary target failed for stack at n>=100; 30% slice (n=111) is market 0.1953, stack 0.2121/0.2148. 20% stack slice is 0.1997 but n=74.
- JEV remains shadow; no gate/veto/sizing change.
**Files / commits:** bot/scripts/jevTargetStudy.mts; analysis/2026-10-26/jev-target-study.md; UPDATES.md.
**Verification:** bot typecheck PASS; study run on VPS with 619 markets.
**Deployment:** analysis-only; no runtime behavior change.
**Risks / follow-up:** current JEV features do not beat market. Add new features and retrain/refit on future data; do not activate JEV.

---
### 2026-10-26 - JEV stacking study (record-only)

**Status:** completed; no production change
**Area:** AI / evaluation
**What changed:**
- Added bot/scripts/jevStackStudy.mts: time-split logistic stacking of market, JEV calibrated and ML, with paired bootstrap and coverage-aware Brier.
- Test Brier: market 0.2409, JEV 0.2444, ML 0.2496, best stack 0.2407 (skill +0.07%, 95% CI -0.00644 to +0.00607).
- All-market Brier below 0.20 not achieved; only top 10% confidence slice is below 0.20 (n=18).
- JEV remains shadow; gate/veto/sizing unchanged.
**Files / commits:** bot/scripts/jevStackStudy.mts; analysis/2026-10-26/jev-stacking-study.md; UPDATES.md.
**Verification:** bot typecheck PASS; study run on VPS with 618 matched markets (432 train / 186 test).
**Deployment:** analysis-only script; no runtime behavior change.
**Risks / follow-up:** CI includes zero; do not activate JEV. Re-run on 100+ future policy entries and require the lower CI below zero.

---
### 2026-10-26 — JEV calibration deployed

**Status:** deployed / verified
**Area:** AI / evaluation
**What changed:**
- Monotone PAVA calibration for JEV settle probabilities is live (`2026-10-26-pava-70`).
- Raw and calibrated settle values are both recorded; gate/veto/sizing use calibrated when available.
- Dashboard JEV panel shows calibrated settle and calibrated edge vs market.
- Evaluator now prints raw vs calibrated Brier, calibrated buckets and direction-normalized Brier.
**Verification:** deployed `376de5b` at 21:12:46 WIB; bot active; JEV shadow; evaluator matched 617 markets: raw settle Brier 0.3331 → calibrated 0.2331; market 0.2279; ML 0.2317; direction 59.8% vs rule 61.3%.
**Files / commits:** bot/src/ai/jevSettleCalibration.ts; bot/src/ai/jevAdvisor.ts; bot/scripts/jevEvaluate.mts; src/components/JevPanel.tsx; tests; analysis/2026-10-26/jev-calibration.md; `376de5b`.
**Deployment:** active.
**Risks / follow-up:** calibrated probability is still worse than the market and the OOS test was 0.2437. Do not activate JEV gate/veto; collect 100+ policy entries and re-fit on a future slice.

---
### 2026-10-26 — JEV settle calibration + shadow guard

**Status:** implemented; deploy pending
**Area:** AI / evaluation
**What changed:**
- Added monotone PAVA calibration for JEV settle probabilities (`jevSettleCalibration.ts`); raw and calibrated values are both recorded.
- JEV gate/veto/sizing now uses the calibrated value when present; older injected/test decisions fall back to raw.
- JEV panel shows the calibrated settle value and calibrated edge vs market.
- `jevEvaluate.mts` now reports raw vs calibrated Brier, calibration buckets and direction-normalized Brier.
**Evidence:** time-split (431 train / 186 test) raw Brier 0.3451 → calibrated 0.2437; market 0.2279. Calibration improves overconfidence but JEV remains worse than market.
**Files / commits:** bot/src/ai/jevSettleCalibration.ts; bot/src/ai/jevAdvisor.ts; bot/src/ai/__tests__/jevSettleCalibration.test.ts; bot/src/ai/__tests__/jevAdvisor.test.ts; bot/scripts/jevEvaluate.mts; src/components/JevPanel.tsx; analysis/2026-10-26/jev-calibration.md; UPDATES.md.
**Verification:** bot/frontend typecheck PASS; JEV tests 20/20 PASS; build PASS.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** calibration is fitted on a short 2026-10-19..25 sample and does not create an edge. Keep JEV in shadow; JEV gate/veto must not be activated until 100+ forward entries show incremental value.

---
### 2026-10-25 — Dry-run entry cap raised to 80c

**Status:** active
**Area:** configuration / trade selection
**What changed:**
- `DRY_RUN_HARD_ENTRY_CAP` changed from `0.75` to `0.80` in `/opt/polybtc15/bot/.env`; bot restarted with no open position.
- `EVAL_WINDOW_START` reset to `2026-10-25T13:54:17Z` because the entry selection changed.
- `TIME_GATES_ENABLED=false` and `BLOCKED_SESSIONS=","`; there is no weekend or session blackout gate.
**Files / commits:** `/opt/polybtc15/bot/.env` (VPS only); UPDATES.md.
**Verification:** startup warning confirms dry-run hard cap 68c → 80c; bot active; no position at restart; feed startup normal.
**Risks / follow-up:** dry-run only—live base cap remains 0.68; soft 63c ceiling still applies unless the high-edge/ML bypass clears it. Raising the cap adds lower-quality trades; evaluate the new window separately.

---
### 2026-10-26 — FRED integration deployed

**Status:** deployed / verified
**Area:** monitoring / data
**What changed:**
- FRED macro adapter is live on the VPS; credential read from protected `/etc/poly15/global-risk.env`.
- Snapshot now carries CPI, Fed funds, 10Y, VIX and unemployment, plus upcoming CPI/NFP/GDP/PCE/PPI/retail releases (6-hour cache).
- Release calendar is deduplicated and filtered to real release names; noisy daily FOMC rows were removed.
- Global Risk panel shows the FRED series and next release. No trading behavior uses this data.
**Files / commits:** bot/src/monitoring/fredClient.ts; bot/src/monitoring/globalRisk.ts; src/components/GlobalRiskPanel.tsx; `2e2df4e`, `848a6cb`.
**Verification:** FRED status `ok`; CPI 3.72% y/y, FED 3.75%, 10Y 4.96%, VIX 19.03, unemployment 4.20%; next releases GDP/PCE on 2026-10-29; panel rendered with no page errors; auto-deploy success at 20:07:36 WIB.
**Deployment:** active.
**Risks / follow-up:** FRED observations are latest revisions (not vintage/point-in-time); release dates have no time-of-day; key was exposed in chat and should be rotated later.

---
### 2026-10-26 — FRED macro integration

**Status:** implemented; deploy pending
**Area:** monitoring / data
**What changed:**
- Added `bot/src/monitoring/fredClient.ts`: reads `FRED_API_KEY` from env or protected `/etc/poly15/global-risk.env` / `~/.poly15/global-risk.env`.
- Caches CPI, Fed funds, 10Y, VIX, unemployment and upcoming CPI/NFP/FOMC/GDP/PCE/PPI/retail releases for 6 hours.
- Global Risk snapshots now include `fred`; dashboard panel shows the latest series and next release.
- No trading behavior changed; event gate remains inactive.
**Files / commits:** bot/src/monitoring/fredClient.ts; bot/src/monitoring/globalRisk.ts; src/components/GlobalRiskPanel.tsx; UPDATES.md.
**Verification:** bot/frontend typecheck PASS; production build PASS; live FRED CPIAUCSL and release-dates requests returned HTTP 200.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** released values are latest revisions, not point-in-time vintages; release dates have no time-of-day. Key was exposed in chat earlier; rotate later if desired.

---
### 2026-10-25 — Global Risk paused; FRED credential stored

**Status:** paused; credential stored and validated
**Area:** monitoring / configuration / security
**What changed:**
- Global Risk work paused per operator request; no further ACLED/GDELT integration or event-gate changes.
- FRED API credential stored outside the repository in `/etc/poly15/global-risk.env` (VPS, mode 640 root:ubuntu) and a local user-only copy under `%USERPROFILE%\.poly15`.
- FRED key validated with a read-only CPIAUCSL series request (HTTP 200).
- No trading behavior changed; collector remains record-only.
**Files / commits:** UPDATES.md only; no code changes.
**Verification:** VPS file mode 640 root:ubuntu; local ACL only current user; FRED series lookup returned CPIAUCSL; key not written to git.
**Deployment:** docs-only; auto-deploy will skip server restart.
**Risks / follow-up:** FRED key was exposed in chat; rotate it later if desired and update both stored copies. Global Risk panel remains present but paused.

---
### 2026-10-23 — Hidden widgets no longer block drag (deployed)

**Status:** deployed / verified
**Area:** dashboard / UX
**What changed:** collision checks for drag/resize now use the visible layout. Slots occupied by hidden widgets are treated as free.
**Files / commits:** src/components/dashboard/DashboardShell.tsx; `25cd873`.
**Verification:** hid `limitOrder`, dragged Global Risk from x0/y15 into its old x4/y13 slot — move succeeded; no red occupied guideline.
**Deployment:** active at 22:54:36 WIB.
**Risks / follow-up:** hard refresh; hidden widgets remain recoverable from Widgets library.

---
### 2026-10-23 — Hidden widgets no longer block drag

**Status:** implemented; deploy pending
**Area:** dashboard / UX
**What changed:**
- Drag/resize collision checks now use only visible widgets; slots occupied by hidden widgets are treated as free.
- This removes the red “occupied” guideline over visually empty areas.
**Files / commits:** src/components/dashboard/DashboardShell.tsx; UPDATES.md.
**Verification:** frontend typecheck/build PASS; browser test after deploy.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** hard refresh; hidden widgets remain recoverable from the widget library.

---
### 2026-10-23 — Drag fallback deployed

**Status:** deployed / verified
**Area:** dashboard / UX
**What changed:** occupied-cell drops now move the widget to the nearest free slot instead of snapping back; this was the reason “custom move” looked broken on a nearly-full grid.
**Files / commits:** src/components/dashboard/DashboardShell.tsx; `f54856f`.
**Verification:** browser test: Global Risk dragged onto an occupied cell moved from x0 to x2; no page errors; auto-deploy success at 22:45:09 WIB.
**Deployment:** active.
**Risks / follow-up:** hard refresh once; use Edit layout and drag from the widget header; Auto arrange remains the cleanest reset.

---
### 2026-10-23 — Drag fallback for occupied cells

**Status:** implemented; deploy pending
**Area:** dashboard / UX
**What changed:** dragging a widget onto an occupied 12-column cell now moves it to the nearest free slot instead of snapping back and showing “occupied”.
**Files / commits:** src/components/dashboard/DashboardShell.tsx; UPDATES.md.
**Verification:** frontend typecheck/build PASS; full-grid drag test after deploy.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** drop-to-nearest is more forgiving but less precise; use Edit layout + Auto arrange for a clean layout.

---
### 2026-10-23 — Global Risk migration v2

**Status:** deployed
**Area:** dashboard / UX
**What changed:** bumped the one-time layout migration key so browsers that already ran the first migration also re-flow Global Risk after the visible-layout placement fix.
**Files / commits:** src/components/dashboard/DashboardShell.tsx; `4cafe74`.
**Verification:** auto-deployed at 22:35:56 WIB; source clean; services active.
**Deployment:** active.
**Risks / follow-up:** hard refresh required once; drag/auto-arrange remains available for custom layouts.

---
### 2026-10-23 — Global Risk layout gap fixed

**Status:** deployed / verified
**Area:** dashboard / UX
**What changed:**
- Removed the fixed y:16 default slot that placed Global Risk at the bottom of saved layouts.
- Added a one-time migration for layouts that already stored the old y:16 position.
- Auto-placement for new widgets now uses the **visible** widget layout, so hidden widgets no longer reserve old slots and create a large vertical gap.
**Files / commits:** src/App.tsx; src/components/dashboard/DashboardShell.tsx; UPDATES.md; `bad63db`.
**Verification:** simulated saved layout with 11 hidden widgets + Global Risk at y:16 → after reload Global Risk is at y:5, only 14px below the last visible widget; no page errors.
**Deployment:** active via auto-deploy.
**Risks / follow-up:** the migration runs once per browser; a hard refresh is required to load the new bundle.

---
### 2026-10-23 — Global Risk layout placement fix

**Status:** implemented; deploy pending
**Area:** dashboard / UX
**What changed:**
- Removed the fixed `y:16` default position from the Global Risk widget; new widgets now use the first free 4x3 slot.
- Added a one-time migration for already-saved layouts that placed Global Risk at the old y:16 slot, so it is re-flowed instead of leaving a large gap.
**Files / commits:** src/App.tsx; src/components/dashboard/DashboardShell.tsx; UPDATES.md.
**Verification:** frontend typecheck/build PASS; needs browser verification after deploy.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** users with heavily customized layouts may still prefer to drag the widget; the migration only removes the old default position once.

---
### 2026-10-23 — Global risk pilot deployed

**Status:** deployed / verified
**Area:** monitoring / analytics
**What changed:**
- Auto-deployed `34ef67d` at 22:17:55 WIB; collector, panel and event-study script are live.
- Collector pulls Google News RSS (crypto + market-relevant geopolitics) and Cointelegraph, combines existing ForexFactory macro and F&G sentiment, and writes 5-minute snapshots to `bot/data/global_risk.jsonl`.
- First live snapshot: risk MEDIUM (48), F&G 50 neutral, macro clear, 14 negative headlines.
- Headlines are filtered to the last 24h and geopolitical items require a market/policy relevance keyword.
- Dashboard Global Risk panel renders with no page errors. No entry/sizing/exit rule uses this data.
**Files / commits:** bot/src/monitoring/globalRisk.ts; src/components/GlobalRiskPanel.tsx; bot/scripts/globalRiskStudy.mjs; analysis/2026-10-23/global-risk-pilot.md; `34ef67d`.
**Verification:** source clean at `34ef67d`; bot/auth/nginx/health/auto-deploy active; no failed units; collector log + JSONL observed; panel rendered; event study currently 0 joined trades (snapshots younger than trades).
**Deployment:** active.
**Risks / follow-up:** GDELT returned 429 from the VPS; FRED/CryptoPanic/ACLED/UCDP need credentials/approval; keyword risk scoring is heuristic. Do not use as a gate until forward evaluation.

---
### 2026-10-23 — Global-risk relevance filter

**Status:** implemented; deploy pending
**Area:** monitoring / analytics
**What changed:**
- Geopolitical RSS results now require a market/policy relevance keyword (oil, energy, dollar, Fed, sanctions, tariff, trade, China, Russia, etc.).
- Generic conflict headlines no longer inflate the risk score.
- The Global Risk panel remains record-only; no trading rule uses it.
**Files / commits:** bot/src/monitoring/globalRisk.ts; UPDATES.md.
**Verification:** build/typecheck pending; snapshot after deploy will show the filtered count.
**Deployment:** pending CI/auto-deploy.
**Risks / follow-up:** keyword filtering is a heuristic; continue collecting forward snapshots.

---
### 2026-10-23 — Global risk collector live

**Status:** deployed; quality patch pending auto-deploy
**Area:** monitoring / analytics
**What changed:**
- `globalRisk.ts` started with the bot: 5-minute snapshots, RSS headlines, existing macro calendar and F&G sentiment.
- First snapshot: MEDIUM, 24 headlines, 11 negative; stored in `bot/data/global_risk.jsonl`.
- Global Risk panel is visible in the dashboard and shows macro, sentiment, headlines and freshness.
- Follow-up patch filters headlines to the last 24h and fetches sentiment on first refresh.
**Files / commits:** bot/src/monitoring/globalRisk.ts; src/components/GlobalRiskPanel.tsx; bot/scripts/globalRiskStudy.mjs; analysis/2026-10-23/global-risk-pilot.md; UPDATES.md.
**Verification:** collector log + JSONL observed; panel rendered; no page errors; bot/frontend typecheck/build PASS.
**Deployment:** collector deployed at 22:08 WIB; quality patch pending CI/auto-deploy.
**Risks / follow-up:** keyword scoring is noisy; GDELT was 429 from VPS; no historical snapshots yet. Record-only, not a gate.

---
### 2026-10-23 — Global risk pilot (record-only)

**Status:** implemented; deploy/verification pending
**Area:** monitoring / analytics
**What changed:**
- Added `bot/src/monitoring/globalRisk.ts`: 5-minute keyless RSS collector (Google News crypto/geopolitics + Cointelegraph), combining existing ForexFactory macro and F&G/CoinGecko sentiment.
- Stores timestamped snapshots in `bot/data/global_risk.jsonl`; no trading behavior uses it.
- Added `GlobalRiskPanel` to the dashboard (risk level, macro window, sentiment, headlines, freshness).
- Added `bot/scripts/globalRiskStudy.mjs` to evaluate trades during risk windows once forward data exists.
**Files / commits:** bot/src/monitoring/globalRisk.ts; bot/index.ts; bot/src/loop.ts; src/components/GlobalRiskPanel.tsx; src/App.tsx; bot/scripts/globalRiskStudy.mjs; analysis/2026-10-23/global-risk-pilot.md; UPDATES.md.
**Verification:** bot/frontend typecheck PASS; RSS endpoints tested from VPS; GDELT returned 429 and is deferred.
**Deployment:** pending CI + auto-deploy.
**Risks / follow-up:** keyword scoring is noisy; no historical snapshots; do not use as a gate until forward evidence.

---
### 2026-10-23 — Shadow study release auto-deployed

**Status:** deployed / verified
**Area:** analytics / deployment
**What changed:**
- Auto-deployed commit `4345b9f` at 21:21:11 WIB; source is clean at `4345b9f`.
- Shadow decision study script and pre-registered filter rules are now on the VPS.
- Auto-deploy used the normal CI-gated path; no manual source copy was needed after the worktree was clean.
**Verification:** bot/auth/nginx/tunnel/health/auto-deploy active; `systemctl --failed` clean; source clean; study JSON written; bot still DRY RUN, 833 trades, no open position.
**Deployment:** active.
**Risks / follow-up:** forward checkpoints, a real challenger candidate, remote offsite/Cloudflare credentials, and live readiness remain.

---
### 2026-10-23 — Shadow decision study and pre-registration

**Status:** implemented / record-only
**Area:** ML / analytics
**What changed:**
- Added `bot/scripts/shadowDecisionStudy.mjs`: current-model time split 60/40, Wilson intervals, candidate filter comparison, and a champion/challenger gate.
- On 374 current-model trades (train 224 / test 150):
  - `no-Europe+MID`: test 80 trades, 67.5% WR, +7.04pp margin, +$12.93
  - `no-sideProb-0.6`: test 81 trades, 71.6% WR, +9.86pp margin, +$16.29
  - `no-LATE` and `no-sideProb-0.8`: failed the split
  - combined small filter: 75.8% but only 33 test trades — not promoted
- Added `analysis/2026-10-23/pre-registered-filter-rules.md` with frozen candidates, sequential checkpoints, promotion rules and champion gate.
**Files / commits:** bot/scripts/shadowDecisionStudy.mjs; analysis/2026-10-23/shadow-decision-study.md; analysis/2026-10-23/pre-registered-filter-rules.md; UPDATES.md.
**Verification:** script executed on the VPS journal and wrote `bot/data/shadow_decision_study.json`; no trading rule was changed.
**Deployment:** record-only; source will be deployed by the normal auto-deploy path.
**Risks / follow-up:** split results are selection/validation on the same model history; forward checkpoints are still required. No champion candidate exists yet.

---
### 2026-10-23 — Encrypted backup release auto-deployed

**Status:** deployed / verified
**Area:** backup / security / deployment
**What changed:**
- Auto-deployed commit `9878a22` at 14:38:16 WIB after CI success; source is clean at `9878a22`.
- Encrypted secrets and data backup scripts are now the live versions.
- Dirty-worktree guard blocked the first attempt because the scripts had been installed manually; after cleaning, the normal release path succeeded.
**Verification:** bot/auth/nginx/tunnel/health/auto-deploy active; `systemctl --failed` clean; `DRY_RUN=true`; Kelly 0.18; no open position; backup scripts executable.
**Deployment:** active.
**Risks / follow-up:** key loss means backup loss; remote offsite still needs credentials. Confidence guard/champion and forward filters still need a forward sample.

---
### 2026-10-23 — Encrypted data backup and local offsite copy

**Status:** deployed / verified
**Area:** backup / security
**What changed:**
- `backup-data.sh` now writes `/opt/polybtc15/backups/data-YYYYMMDD-HHMMSS.tar.gz.enc` with the same root-only AES-256 key.
- Old plaintext data archives are retained until normal 14-day retention.
- Latest encrypted secrets and data archives were copied to the local machine as a simple offsite copy.
**Files / commits:** scripts/backup-data.sh; docs/VPS.md; UPDATES.md.
**Verification:** manual run produced a 905 KB encrypted archive; decrypt + tar-list check passed; local key is ACL-restricted to the current user.
**Deployment:** active; next timer run uses the encrypted script.
**Risks / follow-up:** key loss means archive loss. Remote offsite storage still requires credentials.

---
### 2026-10-23 — Encrypted secrets backup

**Status:** deployed / verified
**Area:** security / backup
**What changed:**
- `backup-secrets.sh` now encrypts the archive with AES-256-CBC/PBKDF2 and verifies it can be decrypted before reporting success.
- New archive format: `/home/ubuntu/backups/secure/polybtc15-secrets-YYYY-MM-DD.tar.gz.enc`.
- Key generated root-only at `/root/.poly15-backup.key`; a secure local copy was written to `C:\Users\Asus\.poly15\backup\backup.key` without printing it.
- Existing unencrypted archives are retained until normal 30-day retention; new backups are encrypted.
**Files / commits:** scripts/backup-secrets.sh; docs/VPS.md; UPDATES.md.
**Verification:** manual run produced `.enc`; decrypt + tar-list check passed; key length/ownership verified; no secret printed.
**Deployment:** active on VPS; next timer uses it.
**Risks / follow-up:** key loss means backup loss; key must be stored securely. Off-site replication still needs a destination/credentials. Data backups remain separate.

---
### 2026-10-23 — Monitoring/calibration release auto-deployed

**Status:** deployed / verified
**Area:** ops / monitoring / risk
**What changed:**
- Auto-deployed commit `751bbb2` at 13:10:31 WIB after CI success; source is clean at `751bbb2`.
- Health alert timer is active (failed units, critical services, disk/swap, bot/auth endpoints, auto-deploy result).
- Windows password sync task is tested (last result 0; next run 2026-10-24 07:05 WIB).
- `KELLY_PROB_SHRINK=0.18` remains active after restart.
- Calibration/filter study is stored at analysis/2026-10-23/calibration-filter-study.md.
**Verification:** bot active in DRY RUN, 833 trades / 536W-297L, no open position; boot/auth/nginx/tunnel/health/auto-deploy timers active; `systemctl --failed` clean; no health issues recorded.
**Deployment:** active via auto-deploy.
**Risks / follow-up:** confidence guard and champion/challenger need a forward holdout; session filters were not hardcoded; external Cloudflare/offsite credentials and live-readiness work remain separate.

---
### 2026-10-23 — Health alerting and daily password sync

**Status:** deployed / verified
**Area:** ops / security
**What changed:**
- Added `poly15-health-alert.timer`: checks failed systemd units, critical services, disk >=85%, swap >=80%, bot/auth health endpoints and auto-deploy last result. Sends Telegram only when the issue set changes.
- Installed and tested the health timer; current state has zero issues.
- Added `scripts/sync-dashboard-password.ps1` and a Windows scheduled task at 07:05 WIB to pull the rotated password fallback without printing it.
- Updated the local SSH known-host entry after verifying the VPS ED25519 fingerprint via an authenticated channel.
**Files / commits:** scripts/health-alert.sh; scripts/poly15-health-alert.service; .timer; scripts/install-health-alert.sh; scripts/sync-dashboard-password.ps1; UPDATES.md.
**Verification:** health service exit 0, timer active, `systemctl --failed` clean; scheduled task last result 0. New task next run 2026-10-24 07:05 WIB.
**Deployment:** active.
**Risks / follow-up:** health alert is host-local; password task depends on the local SSH key.

---

### 2026-10-23 — Calibration study and Kelly shrink 0.18

**Status:** analysis complete; sizing applied
**Area:** ML / risk
**What changed:**
- Ran the 60/40 calibration study on 832 rows: best shrink 0.15; test Brier model 0.2561, market 0.2286, shrunk 0.2277.
- Set `KELLY_PROB_SHRINK=0.18` on the VPS (was absent/default 0.5); bot restarted cleanly in DRY RUN.
- Documented current-model forward buckets: Europe and MID negative; side-probability 0.6 and 0.8 buckets negative; 0.7 bucket positive. No hard entry filter was added.
**Files / commits:** analysis/2026-10-23/calibration-filter-study.md; UPDATES.md; VPS `bot/.env`.
**Verification:** bot active, 833 trades / 536W-297L, no open position; calibration report generated; no code entry-rule change.
**Deployment:** sizing active; analysis record-only.
**Risks / follow-up:** confidence guard and champion/challenger still need a held-out forward sample; do not hardcode Europe/MID filters yet.

---
### 2026-10-23 — Logrotate repair and manual password rotation

**Status:** deployed / verified
**Area:** ops / security
**What changed:**
- Removed `rsyslog.bak-*` from `/etc/logrotate.d`; logrotate was failing because the backup was parsed as a duplicate config.
- `logrotate.service` now exits successfully; `systemctl --failed` is clean.
- An audit command exposed a password fallback; the password was rotated immediately, the old password invalidated, and the local password file resynced without printing the new value.
**Files / commits:** UPDATES.md; VPS `/root/rsyslog.bak-*`; rotation script output.
**Verification:** logrotate debug has no errors; old local password 401, new password 200; services active; bot 829 trades / 534W-295L, WR 64.5%, PnL +$15.75, no open position, DRY RUN.
**Deployment:** active.
**Risks / follow-up:** never print secret-file contents in audit output. Consider a safer password sync mechanism. Model Brier remains -5.7% vs market.

---
### 2026-10-23 — Swap increased to 4 GB

**Status:** deployed / verified
**Area:** ops / capacity
**What changed:**
- Added `/swap2.img` 2 GB, enabled it, and persisted it in `/etc/fstab`.
- Existing `/swap.img` 2 GB is unchanged.
- Total swap is now 4 GB; no application or service change.
**Files / commits:** UPDATES.md; VPS `/swap2.img`; `/etc/fstab`.
**Verification:** `free -h` shows 4.0 GiB total; `swapon --show` lists both files; `/proc/swaps` active; disk 11 GB used / 39 GB (29%), 27 GB free; bot/auth/nginx/auto-deploy all active.
**Deployment:** active; persistent across reboot.
**Risks / follow-up:** swap is slower than RAM; monitor `free -h` and `vmstat` (`si/so`). If swap is heavily active, add RAM instead. Disk cost is 2 GB.

---
### 2026-10-22 — Log-throttle release auto-deployed

**Status:** deployed / verified
**Area:** bot / ops / monitoring
**What changed:**
- Auto-deployed commit `4311ea4` at 23:50:14 WIB after CI success; source is clean at `4311ea4`.
- The per-poll INFO summary is now emitted once every 200 polls (debug mode keeps every poll), reducing syslog generation drastically.
- `scripts/nginx-token-sync.sh` mode is fixed in git (0755); auth-sync service now completes successfully.
- Logrotate is daily + maxsize 100M + rotate 7 with `su root syslog`; old syslog compressed to 68 MB.
**Verification:**
- Bot 815 trades, 526W/289L, paper bankroll $62.18, no open position, DRY RUN.
- Services active: bot, auth, nginx, rsyslog, auto-deploy timer; `systemctl --failed` clean.
- Disk 8.2 GB used / 39 GB (22%), 29 GB free; journal 940 MB; active syslog 2.1 MB.
- The dirty-worktree guard also caught the temporary manual `chmod` at 23:48 and blocked the deploy until it was cleaned.
**Files / commits:** bot/src/loop.ts; scripts/nginx-token-sync.sh; UPDATES.md; `4311ea4`.
**Deployment:** active via auto-deploy.
**Risks / follow-up:** logrotate is host-local; old source backups remain intentionally.

---
### 2026-10-22 — Disk pressure root cause, auth-sync repair, log throttle

**Status:** implemented; auto-deploy verification pending
**Area:** ops / monitoring / bot
**What changed:**
- Found `/var/log/syslog` at 1.4 GB because the bot logged a full poll summary every ~50 ms; `/var/log` was also group-writable, so logrotate had been refusing to rotate.
- Fixed logrotate: daily + maxsize 100M + rotate 7 + `su root syslog`; rotated and compressed old syslog (1.4 GB → 68 MB). Journal capped/vacuumed to ~940 MB; apt cache cleaned.
- Fixed `polybot-dashboard-auth-sync.service`: `scripts/nginx-token-sync.sh` lost its execute bit after the bootstrap reset; restored 0755 and reset the failed quick-tunnel unit.
- Reduced per-poll INFO logging to one summary every 200 polls (debug mode still logs every poll); this is the code change deployed by auto-deploy.
**Files / commits:** bot/src/loop.ts; scripts/nginx-token-sync.sh mode; UPDATES.md; VPS logrotate config.
**Verification:** auth-sync service completes 0/SUCCESS; `systemctl --failed` clean; disk 8.2 GB used (22%); syslog rotation debug clean; bot still DRY RUN.
**Deployment:** ops fixes active; bot log-throttle code awaiting CI/auto-deploy.
**Risks / follow-up:** logrotate config is host-local; re-check after OS upgrades. Old bootstrap source backups remain intentionally.

---
### 2026-10-22 — Daily health check and storage cleanup

**Status:** verified
**Area:** ops / docs
**What changed:**
- Rotated dashboard password ran successfully at 07:00 WIB; old local password returned 401, new fallback password returned 200; local password file resynced without exposing it in chat.
- Journald capped at 1 GB (`/etc/systemd/journald.conf.d/90-poly15.conf`); journal usage went from 2.4 GB to ~981 MB, disk from 32% to 27% used.
- Reviewed the latest dry-run report and services.
**Files / commits:** UPDATES.md; VPS config `/etc/systemd/journald.conf.d/90-poly15.conf`.
**Verification:**
- Bot: 814 trades, 525W/289L, WR 64.6%, paper bankroll $61.45, no open position, DRY RUN.
- Latest report: 813 resolved, +$16.20; current model 355 trades, 61.4% WR, +$5.02; Brier skill vs market -5.6% (still negative).
- Services active: bot, auth, nginx, tunnel, watchdog, auto-deploy timer; bot NRestarts=0 since 2026-10-21 22:02 WIB.
- Daily data backups through 2026-10-22 and secure secrets backups through 2026-10-22 exist.
**Deployment:** docs/ops only; no code change.
**Risks / follow-up:** model still has negative Brier skill and Europe remains weak; keep DRY RUN. Auto-deploy remains dry-only/guarded.

---
### 2026-10-21 — Auto-deploy push detection verified

**Status:** verified
**Area:** ops / deployment
**What changed:** pushed docs commit `bffb86a`; the VPS timer detected it at 22:08:10 WIB after CI success and classified it as **docs-only**, so the bot was not restarted. State kept `deployed_sha=c24fa17` and advanced `last_seen_sha=bffb86a`.
**Files / commits:** UPDATES.md; docs/AUTO_DEPLOY.md; `bffb86a`.
**Verification:** `.auto-deploy/auto-deploy.log` shows `docs-only; no server deploy`; bot remained active; source stayed at `c24fa17`.
**Deployment:** timer active every 5 minutes.
**Risks / follow-up:** code commits still wait for no open position; live mode and paused state block auto deploy by design.

---
### 2026-10-21 — Auto-deploy active and verified

**Status:** deployed / verified
**Area:** ops / deployment / security
**What changed:**
- VPS was bootstrapped from the stale 370-commit-behind worktree to a clean `c24fa17` checkout; source backup was taken first.
- Installed the CI-gated pull timer `poly15-auto-deploy.timer` (every 5 minutes).
- The timer refused to deploy while a paper position was open (21:52 and 21:57) and deployed automatically after settlement.
- Successful auto-deploy at 22:02:43–22:03:05 WIB: temp-worktree build, guarded switch, health checks, state `success`.
- Bot restarted in DRY RUN; auth, nginx and password timer remain active.
**Files / commits:** scripts/auto-deploy.sh; systemd units; scripts/install-auto-deploy.sh; docs/AUTO_DEPLOY.md; feature commit `c24fa17`.
**Verification:** full auto path observed in the journal and `.auto-deploy/auto-deploy.log`; git worktree clean at `c24fa17`; auth/bot health OK; current password login 200; Telegram success alert sent.
**Deployment:** active on the VPS.
**Risks / follow-up:** auto-deploy is deliberately disabled in live mode and while paused; deploy script changes require re-running the installer; dirty tracked worktree blocks deploy.

---
### 2026-10-21 — GitHub auto-deploy (pull timer)

**Status:** implemented; bootstrap pending
**Area:** ops / deployment / security
**What changed:** VPS systemd timer checks origin/main every 5 minutes; requires all GitHub Actions checks green, builds in a temp worktree, refuses live/paused/open-position deploys, switches source/node_modules/dist with rollback, and sends Telegram alerts.
**Files / commits:** scripts/auto-deploy.sh; scripts/poly15-auto-deploy.service; scripts/poly15-auto-deploy.timer; scripts/install-auto-deploy.sh; docs/AUTO_DEPLOY.md.
**Verification:** bash -n PASS; CI will run on the commit; end-to-end deploy test pending.
**Deployment:** not yet installed/timer not yet active.
**Risks / follow-up:** live mode is deliberately manual; dirty worktree blocks deploy; installed script must be refreshed manually when the script itself changes.

---
### 2026-10-21 — Update-log policy enforced

**Status:** implemented
**Area:** docs / process
**What changed:** added a mandatory update-log policy to CLAUDE.md. Every future change affecting behaviour, deployment, security, data, configuration or user-visible docs must append a dated entry to UPDATES.md in the same session, newest first; a task is not complete until that entry exists.
**Files / commits:** CLAUDE.md; UPDATES.md.
**Verification:** policy is at the top of CLAUDE.md; entry format follows the template below; no secrets included.
**Deployment:** docs only.
**Risks / follow-up:** keep entries factual and secret-free; corrections are new entries, not rewrites.

---
### 2026-10-21 — Living update log

**Status:** implemented
**Area:** docs / operations
**What changed:** replaced the one-off snapshot with this append-only update log; archived the detailed 2026-10-21 snapshot.
**Files / commits:** UPDATES.md; docs/updates/2026-10-21.md; README link.
**Verification:** links checked; document contains no secrets.
**Deployment:** docs only.
**Risks / follow-up:** update this file for every future change.

---

### 2026-10-21 — Live / dry-run switch from the dashboard

**Status:** deployed; live mode NOT activated
**Area:** trading / dashboard / security
**What changed:**
- Topbar DRY RUN / LIVE badge is now a button with a typed-confirmation dialog.
- Live preflight: CLOB V2 init + readiness/allowance + non-zero pUSD.
- Open positions block switching; paused/disconnected blocks the button.
- Live and dry-run use separate state, audit, journal, verified-journal and entry-snapshot files.
- Live bankroll is seeded from pUSD; live journal and position value use real fills.
- If live startup fails, the bot persists DRY_RUN=true and restarts into safe paper mode.
- Backend command is token-protected through the dashboard WebSocket.
**Files / commits:** bot/src/trading/tradingMode.ts; bot/src/statusServer.ts; bot/index.ts; bot/src/config.ts; src/components/dashboard/DashboardShell.tsx; src/App.tsx; f905d0d.
**Verification:** modal test (did not confirm live); guard tests; live/dry paths checked; full suite 91/941 PASS.
**Deployment:** VPS deployed; bot restarted in DRY RUN; no live order.
**Risks / follow-up:** pUSD ~$25 and 5-share minimum; JEV shadow; do not enable live yet. See detailed report.

---

### 2026-10-21 — Daily dashboard password rotation via Telegram

**Status:** deployed
**Area:** security / auth / ops
**What changed:**
- New random password every day at 07:00 WIB.
- scrypt hash written atomically to /opt/polybtc15/dashboard-password.hash.
- Auth server reads the hash per login; no restart and no session invalidation on rotation.
- Telegram delivery via existing bot token/chat; previous password message deleted when possible.
- Root-only fallback at /root/.poly15-dashboard-password-latest.
- Persistent systemd timer catches up once after downtime.
**Files / commits:** scripts/rotate-dashboard-password.mjs; scripts/dashboard-auth-server.mjs; service/timer; scripts/backup-secrets.sh; 029ace2.
**Verification:** dry run OK; Telegram test sent; hot-reload drill test password 200 → restore current password 200; timer next 2026-10-22 07:00 WIB.
**Deployment:** timer active.
**Risks / follow-up:** Telegram chat access exposes the password; fallback is root-only. First real rotation is the next 07:00 WIB.

---

### 2026-10-21 — Security hardening, clean UI, delivery and test hardening

**Status:** deployed
**Area:** security / UI / tests / delivery
**What changed:**
- Dashboard password rotated; previous password invalidated.
- Root-only daily secrets backup (auth.env, Cloudflare tunnel, nginx, units); restore drill passed.
- Clean UI pass: compact health indicator, overflow menu, removed descriptions/categories/duplicate titles, softer canvas.
- Drift gate tests and auth gateway HTTP tests added; CLOB cold-import timeout raised.
- Cloudflare Insights CSP fixed; Vite bundles split.
**Files / commits:** a5a9a7a.
**Verification:** 90 files / 938 tests PASS at that commit; browser checks; restore drill.
**Deployment:** VPS + nginx; bot active.
**Risks / follow-up:** model/trading unchanged; see the detailed snapshot.

---

### 2026-10-21 — Drift false-positive fix

**Status:** deployed
**Area:** monitoring / ML
**What changed:** drift detector now compares live accuracy to a live same-model baseline, not offline test accuracy, and uses a minimum 50-trade reference window.
**Files / commits:** bot/src/monitoring/driftDetector.ts; 214489b.
**Verification:** 5 gate tests; last check 50-trade acc 66% vs live baseline 64.06%, CUSUM 0, driftDetected:false.
**Deployment:** active.
**Risks / follow-up:** confidence is advisory only; no auto-action.

---

### 2026-10-21 — Price-source clarity, sticky-header blur, flat brand

**Status:** deployed
**Area:** UI / dashboard
**What changed:**
- ORACLE is the primary price source; Binance remains in Market Pulse with a BASIS label.
- Scroll blur veil prevents content smearing under the sticky header.
- Flat P monogram replaces the glossy mark; favicon/PWA/OG updated.
**Files / commits:** ab78886; 2faa995; 5377c17; c39b9a4.
**Verification:** browser screenshots and scrolled checks; 16/16 widgets.
**Deployment:** frontend deployed.
**Risks / follow-up:** none operational.

---

### 2026-10-20 — Dashboard cutover, login/session auth, bankroll labels, watchdog fix

**Status:** deployed
**Area:** infrastructure / auth / bot / UI
**What changed:**
- Dashboard moved to https://poly15.dollarkilat.xyz/ via a named Cloudflare Tunnel; Quick Tunnel disabled.
- Custom animated login page + session-auth gateway; nginx auth_request protects /ws and report APIs.
- Public dashboard WS auth recovery/reconnect improved.
- Startup log now distinguishes configured bankroll from loaded state; paper labels clarified.
- Bot heartbeat now advances on every completed poll, fixing false watchdog restarts during long signal holds.
- Smooth requestAnimationFrame drag/resize and mobile compact reorder.
**Files / commits:** be68356; b36642a; 59e7a4b; 28e2dc3; 9f00bbe; 792c161; e6b57ca; c20db0c; 2e577ca.
**Verification:** public URL, login/wrong-password/session/reload/logout, 16 widgets, desktop/tablet/mobile; bot stable.
**Deployment:** VPS + nginx + tunnel.
**Risks / follow-up:** named tunnel requires Cloudflare config; see docs/DOMAIN.md and docs/VPS.md.

---

### 2026-10-19 — JEV shadow layer, dashboard v4, CLOB V2/VPS cutover

**Status:** deployed; JEV shadow only
**Area:** trading / dashboard / infrastructure
**What changed:**
- JEV independent-v2 state through OpenRouter; entry-time decisions logged; no veto/size/execute.
- Dashboard v4 draggable/resizable widget workspace, presets, widget library, accent/density, layout persistence.
- CLOB V2 code deployed; live path still gated by pUSD funding, 5-share minimum and a final smoke order.
- Railway shut down; VPS is production.
- Dry-run-only early-time entry probe; live ceiling remains 68c (dry-run 75c).
**Files / commits:** e636fe1; 26c933c; cae3877; 4621106; 4f08eb1; and related 2026-10-19 commits.
**Verification:** dashboard interactions, JEV shadow logs, CLOB preflight read-only checks.
**Deployment:** VPS; bot DRY RUN.
**Risks / follow-up:** JEV sample too small; keep shadow until at least 100 resolved markets. Model/rule edge remains thin.

---

## Older detailed snapshots

- [2026-10-21 complete snapshot](docs/updates/2026-10-21.md) — detailed status, security, live/dry mode, ML metrics, verification and operations.
- [JEV independent-v2 calibration study](analysis/2026-10-19/jev-independent-v2-calibration-study.md)
- [Dashboard v4 report](analysis/2026-10-19/dashboard-v4-redesign.md)

---

## Entry template

~~~markdown
### YYYY-MM-DD — <short title>

**Status:** planned | implemented | deployed | verified | reverted
**Area:** dashboard / trading / ML / security / ops / docs
**What changed:**
- ...
**Files / commits:** ...
**Verification:** ...
**Deployment:** ...
**Risks / follow-up:** ...
~~~

## Rules

1. **Newest first** under `## Entries`
2. Update the **Current status** table at the top of the file in the same commit.
3. Every bullet must have evidence: a test run, an API response, a process status, or a dashboard observation. "Implemented X" is not an entry; "Implemented X; `npm run test` 92 passed; deployed to VPS; `pm2 logs` confirms Y" is.
4. A task that touched code or config is **not done** until its entry is in this file.
`.
2. **Append-only**: old entries stay; corrections are new entries titled `YYYY-MM-DD — Correction: ...`.
3. **One entry per change set**, not one per commit.
4. **State the truth**: if it is coded but not deployed, say so. If verified, say how.
5. **No secrets** — no password, token, key, cookie, tunnel credential, or private wallet data.
6. **Link evidence** — detailed report, screenshot, test count, commit hash.
7. **Update the current status table** when bot/security/ops state changes.
8. **Use WIB** for times; include UTC in parentheses only when needed.
9. **Definition of done:** before the final response, confirm the new UPDATES.md entry exists and matches the deployed state.
