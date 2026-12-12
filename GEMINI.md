# PolyBTC15 — Multi-Asset, Frontend & Windows Execution Guardrails

Concise always-on guardrails complementing `AGENTS.md` (kept under 24 KB to avoid truncation).

## 1. Multi-Asset Proportionality & Isolation (BTC | ETH | SOL)
- **Never restart a bot while a position or limit order is open** (`currentPosition != null || activeLimitOrder != null` in `bot/data{,-eth,-sol}/state.json`). Wait for settlement or hot-apply config via `saveModelProfile` WS RPC (`:3099` BTC, `:3199` ETH, `:3299` SOL). Never restart `polybtc15-bot` for ETH/SOL-only changes.
- **Never hardcode BTC dollar/fee/session assumptions into shared code:**
  - Taker fee defaults: `0.05` (BTC) vs `0.01` (ETH & SOL) — never reuse stale `0.07` or BTC's `0.05` on alts.
  - Price spans, chart padding, basis alerts, Kalman velocity, and JEV prompts must scale proportionally (`%`, `bps/s`, or reference-price ratio) and use `2–4` decimal precision for ETH (`~$1,500`) and sub-`$500` assets (SOL).
  - Session blocks and entry thresholds are asset-specific (`BLOCKED_SESSIONS=Europe` is BTC-only; validate per asset via zero-leakage expanding walk-forward `SELECT -> untouched VALIDATE`).
- **Lock `EARLY` `highEdgeBypass` parameters together:** When enforcing a hard ML confidence floor on a profile, set `hardMlFloor`, `mlConfRelaxed`, and `lateMlRelaxed` to the same floor alongside `dryRunMaxTimeLeft <= 12`, `trendingMaxTimeLeft <= 12`, and `earlyMaxRuleMlGap <= 0.20` — otherwise minute-1.5 extreme `ruleUp` (`0.05`/`0.95`) inflates `bestEdge >= 15%` and bypasses `mlConfMin`.

## 2. Dashboard CSS & React Multi-Asset Invariants
- **Never pair `overflow-x: auto` with `justify-content: center`** on flex rows (it clips the left edge of prices like `$46,659.05`). Use `justify-content: safe center` on desktop, `justify-content: flex-start` on mobile (`<= 620px`), and `flex-shrink: 0` on metric blocks.
- **Isolate React state on asset switch (`BTC | ETH | SOL`):** Key asset-scoped panels (`<MLPanel key={activeAsset} />`), key chart domain resets on `${asset}:${slug}`, and guard BTC-only browser storage (`polymarketLogger`, `feedback`) to `activeAsset === 'BTC'`.

## 3. Windows Tooling & Verification Discipline
- **`rtk` on Windows:** Call `C:\rtk\rtk.exe`. `rtk grep` fails (`rg` not on PATH); use `C:\rtk\rtk.exe git grep` instead.
- **Run `npm run typecheck` and `npm run test` sequentially, never in parallel:** CPU contention causes `codeInvariants.test.ts` to hit its `5000ms` timeout.
- **No inferred verification:** If a log/SSH check exits non-zero or hits quote-parsing errors, explicitly report it as unverified rather than assuming zero errors.
