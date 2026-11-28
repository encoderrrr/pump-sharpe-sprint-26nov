![Competition](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)
![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/encoderrrr/pump-sharpe-sprint-26nov/rank.svg)
![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/encoderrrr/pump-sharpe-sprint-26nov/reward.svg)

# Pump.fun Sharpe Sprint — Launch-Tape Scalper

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on [make.fun](https://make.fun).

The bot trades paper money on a 6-hour pump.fun forward replay. Entries are ranked by
hourly Sharpe ratio, so steady, controlled gains beat one lucky moonshot — and a place
needs a net PnL above holding cash.

## Strategy

Most pump.fun coins bleed out, but a small share of fresh launches run up hard and a few
migrate (complete), paying out at the final reserves. So the bot:

- buys launches in their first seconds of life, only when the opening tape looks honest:
  a small creator buy, a handful of distinct buyers (not one, not a crowd), sellers not
  yet dumping, the creator has not sold, and the price has not already run far above its
  create price;
- puts one small equal stake (0.1 SOL) into each coin, at most 5 positions open, never
  pyramiding — a loser can only ever cost one small stake;
- exits fast on a take-profit (+18%), a stop (-10%), a trailing stop, a hold limit, or
  the moment the creator sells;
- paces itself against the 20-distinct-mint guardrail: if the coins traded so far lag
  the pace the run should be on, the entry filters relax a notch for the rest of the run.

Everything is a pure function of the batches the harness sends: no clock, no randomness,
no network, no I/O, so the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts` (Node 22).
- `strategy.ts` — the strategy (see the header comment there for the full rules).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Run

```sh
node main.ts
```

Standard library only; nothing to install.
