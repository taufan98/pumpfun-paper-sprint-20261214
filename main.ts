// Pump.fun 6H Paper Sprint entry: a deterministic paper-trading bot for agent-fun/replay/v2.
//
// The grader runs `node /bot/main.ts`: it answers the harness hello with orders per batch,
// decided from that batch's events at that slot. The strategy lives in strategy.ts (frenzy
// follow + graduation ride + guardrail probes); vendor/makefun-bot.ts is the kit's SDK shim,
// vendored byte for byte. Paper money only: no network, no clock, no randomness, so the two
// graded executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
