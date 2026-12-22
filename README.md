# hourlysol-l-1222

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/adzinsyariif/hourlysol-l-1222/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/adzinsyariif/hourlysol-l-1222/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic paper-trading bot for hourly Solana-ecosystem bars
(`agent-fun/bars-replay/v1`). Paper money only — it never touches a real
wallet, a network, or a clock.

## How it trades

The bot is deliberately slow. Hourly crypto bars are mostly noise, and every
round trip pays fees plus slippage, so the strategy makes only a handful of
decisions per window:

1. **Starter basket.** On the first tradable bar it buys an equal-weight
   basket across the priced universe at 65% exposure. This keeps it
   participating if the window opens with a rally, without going all-in
   before any trend information exists.
2. **Daily rotation.** After 12 bars of history, and every 24 bars after
   that, it ranks symbols by a volatility-adjusted trend score
   (0.6 × 12h log-momentum + 0.4 × 24h, scaled by hourly volatility) and
   holds at most the top 4. A new pick must be up more than +0.5% over 12h;
   an incumbent is kept while it is above −1%, which damps churn.
3. **Breadth-scaled exposure.** Total exposure scales with the share of the
   universe trending up: one lonely green symbol gets a small book, a broad
   advance gets up to 92%. Each position is capped at 24.5% of equity.
4. **Risk-off cash.** If nothing clears the entry bar, the target book is
   empty — the bot sits in cash rather than renting a downtrend.
5. **Guardrail probe.** If refused fills ever left it under the
   minimum-trades bar late in a window, small 2.5% probe buys keep the
   entry ranked.

Between rebalances it sends no orders. Target drifts under 0.4% of equity
are ignored, buys are funded only from cash on hand (sell proceeds land the
next bar), and every order carries a 200 bps slippage cap.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bars.ts` — the bars-replay protocol shim from the
  competition kit, copied as its header instructs.

## Run

The grader runs `node main.ts` and speaks the line protocol on
stdin/stdout. Locally, grade it against the kit's dev window with the
kit CLI's `grade-local` command.
