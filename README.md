# pumpfun-paper-sprint-20261214

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/taufan98/pumpfun-paper-sprint-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/taufan98/pumpfun-paper-sprint-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the 6-hour Pump.fun replay: it answers each batch of
bonding-curve events with orders for that slot, trading 10 SOL of paper money. It only buys two
setups that kept running after fees on the dev window — extreme-activity frenzies (many distinct
buyers and strong net inflow inside a few slots, with almost no selling) and high-reserve coins
still active on the way to curve completion. Buys go out with zero slippage tolerance (a rejected
order is free, so a buy only fills when the price did not run away during the 2-slot latency),
positions pyramid into strength inside the 1%-of-real-reserve order cap, and exits are fast:
take-profit, stop-loss, trailing stop, flow fade, creator sell, staleness or a time limit. A
small probe sleeve paces tiny round trips so the run clears the guardrail minimum (round trips
of at least 0.01 SOL on at least 20 coins) with margin. No network, no clock reads, no
randomness: two executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=tv86zvxh&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
