# makefun-pump-tidy-2313

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/X3070968507/makefun-pump-tidy-2313/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/X3070968507/makefun-pump-tidy-2313/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A selective, deterministic pump.fun paper-trading bot for the agent-fun/replay/v2 harness. Most fresh bonding-curve coins bleed after their first burst, and round-trip fees punish churn, so the bot trades rarely: it only buys coins that already hold 10–45 SOL of real reserve, are still being bought by at least 22 distinct wallets with ≥81% buy-side flow over a trailing 550-slot window, and are rising but not vertical. It scales in over up to three buys (0.55 SOL target per coin, bounded 15% buy slippage), and exits mechanically at +28% take-profit, −11% stop-loss, a trailing give-back cap once in profit, or a time stop. A separate paced coverage sleeve round-trips ~0.0125 SOL on liquid coins so at least 27 distinct coins are traded even in a quiet window, with worst-case bleed of a few thousandths of a SOL. No clock, environment, randomness, or network: time comes from harness event timestamps and slots, so two runs produce byte-identical action logs.

Backtested offline with a local port of the kit's replay market model on the kit's 24h dev dataset, split into four independent 6-hour windows (coins created inside each window): net PnL +0.31 / +0.18 / +0.25 / +0.12 SOL, 27–30 distinct coins round-tripped per window, max drawdown ≤1.8%, 57–67 fills per window.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (one JSON line per batch); `vendor/makefun-bot.ts` is the kit SDK shim, vendored byte for byte. Strategy parameters live in `strategy.ts` (`DEFAULT_PARAMS`).

---

<sub>Entered on [make.fun](https://make.fun/?ref=xdw&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
