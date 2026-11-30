// FlowSniper: a launch sniper for the $2 Sprint 6-hour Solana memecoin paper-trading bot.
// Trades 10 SOL of paper money on the pump.fun bonding-curve replay (agent-fun/replay/v2):
// buys only launches with sustained net buying after the launch pump, exits on a trailing stop.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
