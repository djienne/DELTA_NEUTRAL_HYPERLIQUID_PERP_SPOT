# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Automated delta-neutral bot for Hyperliquid: SHORT PERP + LONG SPOT of the same asset, earning hourly funding
(positive funding = longs pay shorts). It holds one pair at a time, picks the pair with the best **7-day average**
funding, and switches only when the expected gain beats trading costs.

The account must be **dedicated** to the bot: every managed PERP position and SPOT balance of the configured pairs is
treated as bot exposure and may be hedged, resized or closed.

## Commands

```bash
node bot.js                                  # run the bot (hourly cycles, status every 2 min)
npm test                                     # unit tests (fakes only, no network, no orders)
node tests/check-switch-calibration.js       # re-estimate switch parameters from public funding history (read-only)
node emergency-close.js                      # close everything, PERP and SPOT in parallel

# Read-only diagnostics
node tests/check-opportunities.js            # entry filters + 7d ranking (the bot's findBestOpportunities)
node tests/hedge-positions.js --analyze      # imbalance report (--execute places orders)

MIN_HOLD_TIME_MS=300000 node bot.js          # override min hold (testing)

PAPER_TRADING=1 node bot.js                  # paper trading: simulated account, live market data (./data-paper/)
docker compose -f docker-compose.paper.yml up -d --build   # same, persistent container (own project; fleet start_all starts only this)
python paper_stats.py                        # paper results: PnL decomposition, per pair, switches, drawdown
```

`hedge-positions --execute` places orders and refuses to run unless `RUN_LIVE_TRADING_TESTS=1` (`utils/live-guard.js`).
Never run it (or `emergency-close.js`) from an agent session.

## Architecture

- `bot.js`: orchestrator. Startup, hourly `runCycle` (`scanMarkets`, `balanceOrHold`, `openPosition`,
  `closeAndReopen`), 2-minute `displayStatus` tick (retries failed transfers, pending recovery and failed hedge repairs), shutdown.
- `utils/recovery.js`: on-chain check of the managed exposure (`verifyPositionOnChain`), adoption of an existing pair,
  `reconcilePendingIntent`.
- `utils/report.js`: the status screen's position part (`printPositionStatus`) and console colors.
- `hyperliquid.js`: connector. REST orderbooks (freshness-checked), REST orders (no definitive reply = unknown outcome), EIP-712 signing,
  weighted REST rate limiter (1200 weight/min), price/size rounding. PERP↔SPOT symbol map: `utils/symbols.js`.
- `utils/position-decision.js`: the switch rule (`switchEdge`), the hourly hold/switch/close choice (`decide`) and the
  held position's funding signal.
- `utils/opportunity.js`: market data → filters → ranking (`findBestOpportunities`).
- `utils/trade.js`: open/close with parallel PERP+SPOT orders, fill verification, cleanup of orphan legs.
- `utils/positions.js`: on-chain PERP positions / SPOT balances (dust below `MIN_NOTIONAL_USD` = $10 is ignored everywhere).
- `utils/hedge.js`: detect and fix imbalanced exposure (every cycle, first one at startup; a rejected hedge closes the excess, an unknown outcome never does).
- `utils/resize.js`: after a ±`risk.resizeMovePercent` price move, both legs back to 95% of half the equity and the isolated margin to 1x.
  Stateless: each step reads the account, so an interrupted resize is finished next cycle. Entry prices become break-even prices.
- `utils/balance.js`: free USDC per side; `balanceAccounts` moves it back to 50/50 (`hyperliquid.transferUsdc`) and checks that it arrived.
- `utils/state.js`: persistent state (`BOT_STATE_FILE`, default `./bot-state.json`; Docker uses `./data/`; paper is always
  `./data-paper/`), including a
  `pendingIntent` written before every trade so a crash mid-trade is reconciled on restart.
- `utils/risk.js`: config accessors (fees, fill ratio, mismatch limits, managed symbols, order size limits).
- `utils/paper-exchange.js`: `PaperConnector extends HyperliquidConnector` for `PAPER_TRADING=1`. Signed requests
  (`fetchJsonWithTimeout(exchangeUrl)`) are answered by a simulated account (exchange-style order checks, book-walk
  IOC fills, fees, isolated margin + liquidation, hourly funding replayed after outages, PERP<->SPOT transfers); user info queries are served from its ledger,
  anything else is live public data. Header documents every mechanic and assumption.
- Market data: `funding.js` (current + 7d history), `volume.js` (`dayNtlVlm`, already USD), `spread.js` (bid-ask and PERP-SPOT basis).

## Decision Flow

```
Startup: load state → first cycle
Every cycle: reconcile pendingIntent → verify position on-chain → repair an imbalance (then no decision this cycle)
             → resize the pair if the price moved it by ±25% (moves USDC between PERP and SPOT when the free USDC is on the wrong side)

Hourly cycle, holding position A:
  signal A = A's 7d average funding (even if A no longer passes the filters)
  best     = top-ranked opportunity (ignored if it is A)
  switch   if switchEdge(A, best) > 0
  close    else if switchEdge(A, null) > 0          (negative A whose expected loss beats closing cost)
  hold     otherwise
  Acting requires age >= minHoldTimeDays, unless A's 7d average is negative.

Before any open: free USDC more than 2% off 50/50 (MAX_BALANCE_IMBALANCE_PERCENT) → move the difference. If that fails:
  ON HOLD (opens nothing, keeps a held pair), ACTION REQUIRED in the log; displayStatus reruns the cycle every 2 min.

Hourly cycle, flat:
  filters: bid-ask spread of a capitalPerLeg order <= 0.15%, PERP-SPOT basis <= 0.5%, 7d avg funding >= 5% APY,
           minimum order affordable (capitalPerLeg); two failed openings in 24 h skip the pair
  rank by 7d avg funding (ties within 0.01% APY → higher volume) → open best, or stay flat if none pass
```

### The switch rule (`switchEdge`)

```
gain = (E_candidate − E_held) × H − cost          E = 7d average funding, annualized; H = switchHorizonDays / 365
cost = 2 × (perp fee + spot fee) + candidate perp + spot spread      (close-only: −E_held × H − one set of leg fees)
```

- **Why the 7d average:** its correlation with the next 14 days of funding is ≈0.53 vs ≈0.23 for the current hour.
  Acting on single negative hours caused churn that lost money.
- **H ≈ 8 days** is measured, not tuned. It is the regression slope of the realized 14-day funding gap on today's 7d-average
  gap (2 years, 8 pairs; ≈9 and ≈7 days on each half). At base fees a switch needs a gap of about 12 APY points.
- **minHoldTimeDays = 30**: out-of-sample results are flat for 1–30 days (mean of 14 staggered starts: 7d 39.5/22.0%, 30d 40.6/21.8%); 30 days trades half as often, so less real slippage and legging risk than the replay models.
- `tests/check-switch-calibration.js` re-estimates H and replays the production `switchEdge` out-of-sample against the
  old rule and against never switching. Change config only if the estimates leave the plateau. The configured rule opens only
  ~10–20 positions per year-long half, so P&L differences are noisy; trust the direction and the β estimate, not the exact APY.

## Order Execution Rules

- `status: "ok"` only means the request was valid. Check `response.data.statuses[0]` for `filled` / `error` / `resting`
  (`utils/order-fill.js`).
- The order reply has no fee. After a fill, `createMarketOrder` reads the fee paid from that order's `userFillsByTime`
  rows (one weight-20 call; `fee` is in `feeToken`: USDC, or the bought token on a spot buy, valued at the fill price)
  into `filled.feeUsd`, the P&L's actual fee. If that read fails, P&L estimates the fee at the config rate.
- PERP and SPOT legs go out together (`Promise.all`). If one leg fails, the filled leg is closed from on-chain state.
- Closes are sized from **on-chain** exposure, not the state file (spot fees are taken in the received token). A close
  counts as done only when the chain shows the managed symbols flat.
- Spot buys are sized so the **net** token balance equals the perp short: (perp − held spot dust) / (1 − spot fee), to the
  nearest spot lot (residual ≤ half a lot; hedge repairs gross up the same way). The state's `spotSize` is that net balance.
- `reduceOnly` is valid for PERP only. It is rejected on SPOT.
- Minimum order notional is $10, checked on `mid × size`.
- Slippage is a **percent** (`5` = 5%). `hyperliquid.normalizeSlippagePercent` divides by 100.
- Price: ≤5 significant figures and ≤ (6 − szDecimals) decimals for perp, (8 − szDecimals) for spot. Size: szDecimals.
  PERP and SPOT round separately. If filled sizes differ by more than `risk.maxOpenHedgeMismatchPercent`, both legs are closed.
- Leverage: 1x isolated, set per pair right before opening. The request goes through `fetchJsonWithTimeout`.
- Position size = min(PERP, SPOT) USDC × `balanceUtilizationPercent`. Do **not** halve it. It must be at least
  `minOrderSizeUSD[symbol]` and at most `maxOrderSizeUSD` (null = uncapped).

## Configuration (`config.json`)

| Key | Meaning |
|---|---|
| `trading.pairs` | PERP symbols; SPOT via `symbolMapping.perpToSpot` (`utils/symbols.js`, e.g. BTC→UBTC) |
| `trading.minOrderSizeUSD` / `maxOrderSizeUSD` | per-symbol minimum; optional cap |
| `trading.balanceUtilizationPercent` | 95 |
| `trading.maxSlippagePercent` | 5 (percent) |
| `trading.takerFeeRate` / `spotTakerFeeRate` | 0.00045 / 0.0007 per leg, used by `switchEdge` and fee fallback |
| `bot.minHoldTimeDays` / `bot.switchHorizonDays` | 30 / 8 (see above) |
| `paper.*` | paper account start USDC per side (paper only) |
| `thresholds.*` | entry filters: bid-ask spread at the order's size, basis, minimum funding APY |
| `risk.*` | fill ratio, hedge mismatch limits, `resizeMovePercent` (25; 15 replays alike, 35 is worse for PURR), optional `managedSpotSymbols` |
| `rateLimit.*` | concurrency and batch delay for market-data fetches only |

`hyperliquid.env` (gitignored/dockerignored, read by the connector unless a wallet is passed explicitly): `wallet_address`,
`private_key` (API wallet key: can trade and move USDC between the account's PERP and SPOT, never withdraw), `is_vault`. With `is_vault=true` the account is a
sub-account/vault: info queries use `wallet_address`, and every signed action (orders, leverage, margin) must carry it as
`vaultAddress`, or the API key trades its master account; the transfer names it in `fromSubAccount` instead. `connector.vaultAddress` is the single default for that.

## Hyperliquid API Notes

- Funding is paid hourly. Annualized = hourly × 24 × 365. The 10.95% APY baseline (0.0000125/h) is common, so 7d averages often tie.
- `metaAndAssetCtxs[].funding` is the rate accruing this hour, the same number as `predictedFundings` for Hyperliquid.
- `dayNtlVlm` in `metaAndAssetCtxs` / `spotMetaAndAssetCtxs` is 24h notional in USD. Candle `v` is in coin units.
- SPOT books and contexts use `@{index}` coins (e.g. `@142` = UBTC/USDC). Map with
  `getCoinForOrderbook(spotSymbol, await getAssetId(spotSymbol, true))`. PURR uses `PURR/USDC`.
- `asset.coin` in clearinghouse state is a name string, not an index.
- Info request weights: 2 for `l2Book`, `allMids` and `clearinghouseState`; 20 for most others.
- `userFunding` and `fundingHistory` return at most 500 rows (≈20 days of one position): page with
  `startTime = last.time + 1` (`getUserFundingHistory`). `candleSnapshot` returns at most 5000 candles.
- `clearinghouseState` `marginUsed` of an isolated position includes its unrealized PnL (checked live 2026-12-25).
- An API (agent) wallet cannot `usdClassTransfer` or `sendAsset`, but can `agentSendAsset`: PERP↔SPOT USDC of one account, free, signed as an L1 action
  **without** `vaultAddress`, `destination` = the account, `fromSubAccount` = the account if it is a sub-account, else "", `nonce` also in the
  action. Checked live 2026-12-25 on the sub-account, both directions.

## Development Guidelines

- **No dry-run branches** in trading functions: anything that creates orders places real orders through the connector.
  Paper trading exists only as a swapped connector (`PAPER_TRADING=1` → `PaperConnector`), so the paper bot runs the
  exact live code; keep it that way (no `if (paper)` in bot/trade/hedge logic beyond the connector choice and banners).
  Analysis-only functions (e.g. `analyzeHedgeNeeds`) are fine.
- **PERP↔SPOT transfers are automatic, with the API wallet key only** (user's decision, 2026-12-25). Never ask for, store or use the
  wallet's own (EVM) private key; anything that would need it stays manual.
- Validate market data before use: bid, ask and mid present with mid > 0, and results `Number.isFinite`. Missing volume
  or funding is `null`, so the pair is rejected, never counted as 0.
- Tables reserve a sign column: `n >= 0 ? ' ' + n.toFixed(d) : n.toFixed(d)`.
- Market data is fetched once per hourly cycle (`scanMarkets` in `bot.js`); the statistics and the 2-minute status table
  reuse that scan. The connector's weighted limiter paces requests; a failed scan (e.g. a 429) is logged and retried next cycle.
- Hedge enforcement: 2% difference divided by the larger leg; larger differences are repaired only when executable after lot rounding.
- New logic gets a unit test in `tests/unit/` with a fake connector; see `trade-cleanup.test.js` for the fake's shape.

### Recovery changes

Use the recovery and accounting guarantees in README.md. Closing intents are reduction-only and take precedence over startup hedging. Ambiguous multi-pair exposure blocks decisions. `reconcilePendingIntent(connector, state, persist)` returns the updated state and preserves unresolved intents. Quote overrides are unsupported; use `getFreshBidAsk`: age is checked by local receive time AND exchange time (exchange time ahead of the host is allowed, never a stale one). Adopted positions with unknown `openTime` hold from `adoptedAt`. Recovery failures are retried every 2 minutes, never by crashing. Unknown entry prices/opening times and incomplete PnL are nullable and must never be replaced with market prices or zero. `node tests/check-paper-smoke.js` exercises public-data selection and the real open/close path with a temporary simulated account; it cannot submit live orders.
