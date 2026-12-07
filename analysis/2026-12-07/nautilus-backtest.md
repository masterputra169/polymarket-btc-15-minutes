# PolyBTC15 Backtest via `evan-kolberg/prediction-market-backtesting` (NautilusTrader 1.226.0 L2 MBP Replay)

**Date:** 2026-12-07  
**Engine:** [`evan-kolberg/prediction-market-backtesting`](https://github.com/evan-kolberg/prediction-market-backtesting) (`nautilus_trader==1.226.0`, Rust native crate enabled, Windows `FIXED_PRECISION=9` + `OrderBookDelta(BookOrder)` L2_MBP adapter)  
**Interactive Tearsheet:** [`nautilus_polybtc15_tearsheet.html`](file:///C:/Users/Asus/.gemini/antigravity/brain/92b69691-ed00-4a8c-835b-a5a0e160ae3d/nautilus_polybtc15_tearsheet.html) (`1,231.9 KB`, Bokeh joint-portfolio report across the 26 Combo B traded markets)

---

## 1. Execution Model & Data Setup

- **Dataset & Strict OOS Window:** `tape_v4_panel_base20261207.csv` scored with active live model (`20261207-p2-4c3518` + `v4-hybrid-20261207`, `331` trees) + raw 1 Hz tape (`backtest/ml_training/tape/*.jsonl.gz`, L2 top-10 `u`/`d` snapshots + real `k=='x'` `TradeTick` prints + `k=='d'` live decision trail) + settled outcomes from `tape/_resolutions.json`.
- **OOS Boundary:** `1,394` strict out-of-sample markets (`>= 2026-11-22 13:30Z`, after `80%` train + `16`-market embargo). Pre-filtered superset (`conf >= 0.28`, `edge >= 0.05`, `0.37 <= ask <= 0.68`): `61` active markets (`122` UP/DOWN `BinaryOption` instruments).
- **Nautilus Execution Config (`L2_BOOK_ENGINE_PROFILE`):**
  - `BookType.L2_MBP`, `fill_model_mode="passive_book"`, `liquidity_consumption=True`, `queue_position=True`
  - `StaticLatencyConfig(base_latency_ms=75.0, insert_latency_ms=10.0, update_latency_ms=5.0, cancel_latency_ms=5.0)` (`85 ms` entry arrival delay)
  - `PolymarketFeeModel`: `700 bps` CLOB V2 curved taker fee `qty * 0.07 * p * (1 - p)`, `0` maker fee, `-20%` crypto maker rebate credit on passive `LIMIT` fills.
  - Binary settlement (`1.00` or `0.00` `pUSD`) via `apply_binary_settlement_pnl`.

---

## 2. Strict 75d OOS Results Comparison

| Scenario | Ord | Tr | W/L | WR% | BE% | Margin | PnL (`pUSD`) | ROI% | PF | MaxDD | Fees (`pUSD`) | Taker/Maker | Avg Slip | DSR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Python OOS Simulator** *(zero latency, top-ask)* | — | 26 | 20/6 | 76.92% | 61.78% | +15.14pp | +$14.39 | +27.67% | 2.17 | $2.88 | — | — | — | 0.6582 |
| **1. Nautilus `Combo B FOK ($2)`** | 26 | 26 | 20/6 | **76.92%** | 61.93% | **+14.99pp** | **+$14.27** | **+26.65%** | **2.16** | **$2.93** | +$1.449 | 26 / 0 | +0.15c | **0.7503** |
| **2. Nautilus `Combo B FOK (min 5sh)`** | 26 | 26 | 20/6 | 76.92% | 61.93% | +14.99pp | +$19.48 | +24.20% | 2.00 | $4.74 | +$2.164 | 26 / 0 | +0.19c | 0.7502 |
| **3. Nautilus `Combo B Router+Maker`** | 26 | 24 | 18/6 | 75.00% | 61.83% | +13.17pp | +$11.88 | +24.02% | 1.96 | $4.16 | +$1.341 | 24 / 0 | +0.17c | 0.6701 |
| **4. Nautilus `Live Tape d Replay`** *(pre-upgrade)* | 37 | 37 | 21/16 | 56.76% | 63.73% | -6.97pp | **-$6.22** | -8.23% | 0.80 | $7.91 | +$1.952 | 37 / 0 | -0.38c | 0.0401 |

*(Notes: `be_pct` across Nautilus runs = `avg_px + 0.07 * avg_px * (1 - avg_px)` for taker fills; `DSR` uses `n_trials=4` across scenarios.)*

---

## 3. Key Findings Revealed Only by L2 MBP Replay

1. **85 ms Latency + L2 Depth Walking Costs Only `-$0.12` Over 26 Trades (`+$14.39 -> +$14.27`):**
   - Exactly **3 of 26** FOK entries slipped upward between decision time and `85 ms` book arrival:
     - `btc-updown-15m-1796301000`: `0.63 -> 0.65` (`+2.0c`, Loss)
     - `btc-updown-15m-1796439600`: `0.64 -> 0.65` (`+1.0c`, Win)
     - `btc-updown-15m-1796489100`: `0.60 -> 0.61` (`+1.0c`, Win)
   - Win/loss outcomes were 100% preserved (`20W / 6L`, `76.92% WR`), confirming Combo B's edge is NOT latency-fragile.
2. **Polymarket Live 5-Share Minimum (`Scenario 2`) Holds Under Multi-Level Walking:**
   - Raising `$2.00` stakes (`3.08–4.00` shares at `40–65c`) to the live CLOB minimum `5.00` shares (`$80.52` total outlay) produced `27` raw fills across `26` trades (one trade walked a second L2 level), raising avg slippage slightly (`+0.15c -> +0.19c`) and settling at **`+$19.48` (`+24.20% ROI`, PF `2.00`, MaxDD `$4.74`)**.
3. **OrderRouter Passive `post_only` Bids (`Scenario 3`) Miss Winners Due to Queue & Runaway (`-$2.40` vs FOK):**
   - On the 1 Hz tape (`1c` median spread), `24/26` Combo B signals routed `FOK` (`spread < 3c` or `conf >= 80%`).
   - Only `2` signals had `3c` spread (`1796292900` @ `0.58/0.61` and `1796417100` @ `0.59/0.62`) and rested passive `LIMIT_POST_ONLY` bids at `best_bid`: **both expired/canceled (`0` fills)** because the book moved away without crossing our queue position, missing 2 winning settlements and dropping PnL from `+$14.27` to `+$11.88` (PF `2.16 -> 1.96`).
4. **Dramatic Lift vs Pre-Upgrade Live Bot (`Scenario 4` vs `Scenario 1`):**
   - Replaying the `37` actual `k=='d', st=='entered'` OOS decisions recorded on `polyvps` prior to today's `20261207-p2-4c3518 + Combo B` promotion loses **`-$6.22` (`56.76% WR`, PF `0.80`)** net of fees inside the exact same Nautilus L2 engine — whereas Combo B achieves **`+$14.27` (`76.92% WR`, PF `2.16`)**, a **`+$20.49` PnL / `+20.16pp` WR** improvement.
