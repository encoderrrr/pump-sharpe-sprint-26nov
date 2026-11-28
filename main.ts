// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
//
// A launch-tape scalper: buys fresh pump.fun launches in their first seconds, only when
// the opening tape looks honest (small creator buy, a handful of distinct buyers, sellers
// not yet dumping, creator has not sold, price not already run up, recent flow positive),
// one small equal stake per coin, and exits fast on a take-profit, a stop, a trailing
// stop, a hold limit, or a creator sell. The strategy lives in strategy.ts; the SDK shim
// is vendored beside it.
//
// Tuned on the kit's dev window (grade-local, process driver): net +0.0084 SOL,
// hourly Sharpe +0.0146, max drawdown 0.018, 127 round trips over 127 distinct mints,
// 0 rejected orders, L1 regrade reproduced byte for byte.
//
// Run by the grader as `node /bot/main.ts` (Node 22 runs the TypeScript as-is).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
