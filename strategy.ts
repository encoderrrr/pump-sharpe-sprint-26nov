// Launch-tape scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins bleed out, but a small share of fresh launches run up hard and a
// few migrate (complete), which pays out at the final reserves. So this bot only buys launches
// in their first seconds of life, only when the opening tape looks honest, keeps every stake
// small and equal, and exits fast on a fixed take-profit, a fixed stop, a trailing stop, a
// hold limit, or the moment the creator sells. One buy per coin, no pyramiding: a loser can
// only ever cost one small stake, and the winners that complete are what carry the PnL.
//
// What "honest" means at entry time:
//   - the creator did not load up in the create slot (dev buy capped),
//   - a handful of distinct wallets (not one, not a crowd) bought in already,
//   - sellers have not yet taken out more than a small share of what buyers put in,
//   - the creator has not sold anything,
//   - the price has not already run far above its create price (no chasing),
//   - recent flow over the last few slots is not negative.
// Guardrail pacing: the run needs round trips on at least 20 distinct mints, so when the
// coins traded so far lag the pace the run should be on (25 coins over the 6-hour final
// window, prorated by block time), the entry filters relax a notch for the rest of the run.
//
// Pure function of the batches the harness sends: no clock, no randomness, no I/O, so the
// two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time (SOL). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Trades seen before entry, at least. */
  minTrades: number;
  /** Distinct non-creator buyers before entry: at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, at most. */
  maxSellRatio: number;
  /** Price now over the create price, at most. */
  maxRunup: number;
  /** Recent-flow window (slots) and the net SOL it must show, at least. */
  flowWindow: number;
  minFlowSol: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit when it is worth this much under its cost. */
  stopLoss: number;
  /** Partial take-profit: sell this share of the position once it is worth this much over
      its cost (0 = off); the rest then rides the normal exits. */
  partialTp: number;
  partialPart: number;
  /** Trailing stop: once up at least this much, exit on a fall of trailDrop from the best value. */
  trailArm: number;
  trailDrop: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing: coins the run should have traded by paceSecs of block time. */
  paceCoins: number;
  paceSecs: number;
  /** Relaxed entry limits once the pace lags (older launches, fewer buyers/trades needed). */
  relaxedMaxAge: number;
  relaxedMinBuyers: number;
  relaxedMaxBuyers: number;
  relaxedMinTrades: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 10,
  maxAge: 120,
  stakeSol: 0.1,
  minBuySol: 0.01,
  minRealSol: 0.5,
  maxRealSol: 40,
  maxDevBuySol: 2,
  minTrades: 10,
  minBuyers: 2,
  maxBuyers: 8,
  maxSellRatio: 0.5,
  maxRunup: 1.8,
  flowWindow: 10,
  minFlowSol: 0.02,
  skipDevSold: true,
  buySlippageBps: 10_000,
  takeProfit: 0.18,
  stopLoss: 0.1,
  partialTp: 0,
  partialPart: 0.5,
  trailArm: 0.08,
  trailDrop: 0.08,
  maxHold: 120,
  exitOnDevSell: true,
  staleSlots: 600,
  paceCoins: 25,
  paceSecs: 21_600,
  relaxedMaxAge: 180,
  relaxedMinBuyers: 1,
  relaxedMaxBuyers: 20,
  relaxedMinTrades: 8,
};

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookPartial: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  const tradedCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;
  let relaxed = false;

  /** Net SOL bought minus sold over the last flowWindow slots, dropping stale ticks. */
  const flow = (c: Coin, slot: number): bigint => {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  };

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            vq0: BigInt(e.virtual_quote_reserves),
            vt0: BigInt(e.virtual_token_reserves),
            devBuy: 0n,
            trades: 0,
            buyers: new Set(),
            bought: 0n,
            soldByOthers: 0n,
            devSold: false,
            lastTradeSlot: e.slot,
            recent: [],
            done: false,
            complete: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.bought += sol;
            if (isDev && e.slot === c.createSlot) c.devBuy += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > nowTime) nowTime = e.block_time;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fold fills in: track tx fees paid per position and notice our own buys landing.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') tradedCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, tookPartial: false });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Guardrail pacing: relax the entry filters once the coins traded lag the pace.
      if (!relaxed && firstTime !== null) {
        const elapsed = Math.max(0, Math.min(p.paceSecs, nowTime - firstTime));
        const due = (p.paceCoins * elapsed) / p.paceSecs;
        if (tradedCoins.size < due) relaxed = true;
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookPartial: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        // Partial take-profit: bank half once the position is up partialTp, let the rest ride.
        if (!h.tookPartial && p.partialTp > 0 && basis > 0n && value >= (basis * BigInt(Math.round((1 + p.partialTp) * 10000))) / BPS) {
          const part = pos.token_amount / 2n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookPartial = true;
            h.best = 0n;
            continue;
          }
        }
        let exit = false;
        if (basis > 0n) {
          if (value >= (basis * BigInt(Math.round((1 + p.takeProfit) * 10000))) / BPS) exit = true;
          if (value <= (basis * BigInt(Math.round((1 - p.stopLoss) * 10000))) / BPS) exit = true;
          if (h.best >= (basis * BigInt(Math.round((1 + p.trailArm) * 10000))) / BPS && value <= (h.best * BigInt(Math.round((1 - p.trailDrop) * 10000))) / BPS) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one small buy per qualifying launch.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const stake = BigInt(Math.round(p.stakeSol * 1e9));
      const minBuy = BigInt(Math.round(p.minBuySol * 1e9));
      const maxAge = relaxed ? p.relaxedMaxAge : p.maxAge;
      const minBuyers = relaxed ? p.relaxedMinBuyers : p.minBuyers;
      const maxBuyers = relaxed ? p.relaxedMaxBuyers : p.maxBuyers;
      const minTrades = relaxed ? p.relaxedMinTrades : p.minTrades;
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && p.skipDevSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(Math.round(p.minRealSol * 1e9)) || rq > BigInt(Math.round(p.maxRealSol * 1e9))) continue;
        if (c.devBuy > BigInt(Math.round(p.maxDevBuySol * 1e9))) continue;
        if (c.trades < minTrades || c.buyers.size < minBuyers || c.buyers.size > maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * 100n > c.bought * BigInt(Math.round(p.maxSellRatio * 100))) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        // Price now over create price: vq/vt divided by vq0/vt0, must stay under maxRunup.
        if (c.vt0 > 0n && c.vq0 > 0n) {
          const runupNum = vq * c.vt0;
          const runupDen = vt * c.vq0;
          if (runupNum > runupDen * BigInt(Math.round(p.maxRunup * 100)) / 100n) continue;
        }
        if (flow(c, state.slot) < BigInt(Math.round(p.minFlowSol * 1e9))) continue;
        const maxBuyAmt = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuyAmt ? stake : maxBuyAmt;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        c.done = true;
        open += 1;
      }
      return orders;
    },
  };
}
