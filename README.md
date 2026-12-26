# Hourly Solana Trading Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/kaistt-ashes/hourly-solana-trading/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/kaistt-ashes/hourly-solana-trading/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the make.fun hourly Solana bars replay
(`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
long-only, ranked by net PnL against a buy-and-hold baseline.

## Strategy

Buy-and-hold is fully invested in all seven assets from bar 0, so beating it
needs exposure early, concentration in confirmed strength, and cash in a
falling window:

1. **Opening exposure** — 45% invested evenly across the priced universe on the
   first tradable batch, as insurance against an immediate rally.
2. **Trend concentration** — every 8 bars (first at bar 12) each symbol is
   scored by a volatility-normalised 24h/48h trend (log return divided by
   hourly volatility; horizons shrink to the available history early on).
   Symbols scoring above 0.32 with a positive long-horizon return are
   eligible; the bot holds the top 4, score-weighted under a 24% cap.
3. **Breadth-scaled exposure** — target exposure is 100% when at least 65% of
   the universe is eligible, 82% at 40% breadth, 55% below that, and capped
   at 50% when the median long-horizon return is negative. No eligible
   symbols means all cash.
4. **Risk exits** — hourly, a position down 3.2% from its fill price or 5%
   from its post-entry peak close is sold in full; the symbol then cools
   down for 12 bars.
5. **Fee discipline** — hysteresis (no trade unless total target weight moves
   at least 16 points), a 0.3%-of-equity minimum trade, and sells never mixed
   with buys in one reply (proceeds land at the next open, so buys defer a
   batch). A small late probe trade guarantees the minimum-trades guardrail
   in a window where the bot otherwise barely trades.

No clock, no randomness, no network, no per-symbol fitted parameters: the
action log is a pure function of the bars.

## Layout

- `main.ts` — the bot (entrypoint; Node 22.18+ runs the TypeScript directly).
- `vendor/makefun-bars.ts` — the official make.fun bars SDK, vendored
  byte-identically as the baselines do.
- `test/backtest.mjs` — a local approximation backtest over the kit's dev
  bars (see below); not run by the grader.

## Local checks

Grade on the dev window exactly as the server does, with the official kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

Or run the quick approximation backtest (next-open fills, 15 bps round-trip
cost per side, rolling 72-hour windows versus buy-and-hold):

```sh
node test/backtest.mjs <kit-dir>
```

## License

MIT — see [LICENSE](LICENSE).
