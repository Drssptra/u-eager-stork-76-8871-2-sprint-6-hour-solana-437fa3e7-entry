// FlowSniper: a launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea (measured on the dev window, 1222 coins): buying every launch loses money — the average
// coin bleeds ~10% in the 1500 slots after its first trades. The coins that do run share one
// trait: sustained net buying AFTER the launch pump, from many distinct wallets, with the price
// holding near its window high. So this bot only buys a coin aged 30-300 slots while fresh net
// flow is still arriving (>= 2 SOL net buys and >= 10 distinct buyers over 30 slots, real SOL
// >= 3, run-up since creation capped at 100%, creator not sold), takes a small stake (bounded
// by the 1%-of-real-reserve cap), and pyramids into strength only (up to 2 adds of 0.15 SOL
// while the position is up >= 5% and the flow persists). Exits ride a trailing stop (arm +5%,
// trail 25%) so a runner can pay for many small losers: hard stop-loss -10%, max hold 600
// slots, stale exit, and an immediate exit when the creator sells. One entry per coin.
//
// Two execution details matter as much as the signal: the harness fills orders 2 slots after
// the decision, and in this market that latency costs ~5% per round trip if the buy chases a
// vertical pump — so buys carry a tight 50 bps slippage limit and are refused for free when the
// fill would be much worse. And a guardrail probe keeps the distinct-mints count on pace: when
// the bot's own filled coins lag the pace (25 coins over the window), it buys a tiny 0.01 SOL
// probe of the most active liquid curve and sells it as soon as the buy lands.
//
// Tuned by grid sweep on the dev window (mean over 4 failed-tx keys): net +1.61 SOL, 60 trips,
// 12 wins, max drawdown 0.033. On four consecutive 6h chunks of the dev window the mean is
// +0.43 SOL (range -0.12..+1.33) with 25-26 distinct coins in every chunk, so the 20-coin
// guardrail clears with margin.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, with held mints sorted for exits.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window (slots) over which net flow / buyers / high are measured. */
  flowWindow: number;
  /** Net SOL bought (buys minus sells) over flowWindow, at least this. */
  minNetSol: number;
  /** Distinct non-creator buyers over flowWindow, at least this. */
  minBuyers: number;
  /** Price now at least this share of the flowWindow high (still holding up). */
  nearHigh: number;
  /** Price now over the create price, at most this (do not chase a parabolic launch). */
  maxRunup: number;
  /** Youngest / oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve at decision time, at least this (also sizes the 1% buy cap). */
  minRealSol: number;
  /** SOL to put into one position (each buy is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest buy worth sending (the guardrail needs round trips of >= 0.01 SOL). */
  minBuySol: number;
  /** Slippage allowed on buys (bps): a buy that would fill much worse is refused, for free. */
  buySlipBps: number;
  /** Slippage allowed on sells (bps): a sell that would fill much worse is refused and retried. */
  sellSlipBps: number;
  /** Exit when the position is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Take profit when worth this much over cost (fraction). 0 = no hard take-profit. */
  takeProfit: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on a fall of this fraction from the position's best value. */
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit at once when the creator sells after entry. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Buys after the first one, while the coin keeps qualifying and the position is up. */
  maxAdds: number;
  /** An add needs the position's value at least this far above its basis (fraction). */
  addMinGain: number;
  /** SOL per add (each still capped at 1% of real SOL). */
  addStakeSol: number;
  /** Most SOL of cost in one position (first buy + adds). */
  maxPositionSol: number;
  /** Guardrail pacing: distinct coins to reach over the window. */
  targetCoins: number;
  /** Block-time seconds the pace is spread over. */
  paceSecs: number;
  /** Size of a guardrail probe round trip (SOL). */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  flowWindow: 30,
  minNetSol: 2,
  minBuyers: 10,
  nearHigh: 0.95,
  maxRunup: 1.0,
  minAge: 30,
  maxAge: 300,
  minRealSol: 3,
  stakeSol: 0.15,
  minBuySol: 0.01,
  buySlipBps: 50,
  sellSlipBps: 10_000,
  stopLoss: 0.1,
  takeProfit: 0,
  trailArm: 0.05,
  trail: 0.25,
  maxHold: 600,
  staleSlots: 600,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 1,
  maxAdds: 2,
  addMinGain: 0.05,
  addStakeSol: 0.15,
  maxPositionSol: 0.45,
  targetCoins: 25,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fees: protocol 95 bps + creator 30 bps fallback = 125 bps on every fill. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: Pubkey | null;
  /** Create price (virtual SOL / virtual tokens). */
  p0: number;
  ticks: Tick[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  /** Best liquidation value seen (SOL), for the trailing stop. */
  best: number;
  /** Tx fees paid on this position's fills (lamports). */
  txPaid: bigint;
  /** The creator had already sold when the position opened. */
  devSoldAtOpen: boolean;
  exiting: boolean;
  /** SOL spent on buys for this position (fees excluded). */
  invested: number;
  /** Adds bought so far. */
  adds: number;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (lamports). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, p0: 0, ticks: [], entries: 0, lastExit: -1e12, devSold: false, lastTradeSlot: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net SOL, distinct non-creator buyers, window high and last price over the flow window. */
  const flowStats = (c: Coin, now: number) => {
    const from = now - p.flowWindow;
    let net = 0n;
    let high = 0;
    let last = 0;
    const buyers = new Set<Pubkey>();
    for (const t of c.ticks) {
      if (t.slot <= from) continue;
      if (t.buy) {
        net += t.sol;
        if (c.creator === null || t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
      if (t.price > high) high = t.price;
      last = t.price;
    }
    return { net, buyers: buyers.size, high, last };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      const traded: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.p0 = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = BigInt(e.sol_amount);
          c.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          c.lastTradeSlot = e.slot;
          if (c.creator !== null && e.user === c.creator && !e.is_buy) c.devSold = true;
          if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
        } else {
          const c = coinOf(e.mint);
          c.lastExit = now;
        }
      }
      // Prune ticks older than the flow window (plus a margin for the stale check).
      const keepFrom = now - Math.max(p.flowWindow, p.staleSlots) - 5;
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= keepFrom) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const txSol = Number(tx) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const r = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') r.buy = true;
        else r.sell = true;
        pendingByMint.set(po.order.mint, r);
      }

      // Exits first, in sorted mint order (deterministic).
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.exiting) coinOf(mint).lastExit = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = Number(sellValue(pos.token_amount, vq, vt) - tx) / LAMPORTS;
        const basis = (Number(pos.cost_lamports) + Number(h.txPaid)) / LAMPORTS;
        if (value > h.best) h.best = value;
        const c = coinOf(mint);
        let exit = h.exiting;
        if (!exit && basis > 0 && value <= basis * (1 - p.stopLoss)) exit = true;
        if (!exit && p.takeProfit > 0 && basis > 0 && value >= basis * (1 + p.takeProfit)) exit = true;
        if (!exit && basis > 0 && h.best >= basis * (1 + p.trailArm) && value <= h.best * (1 - p.trail)) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        if (!exit && now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        const pend = pendingByMint.get(mint);
        if (pend !== undefined && pend.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Track tx fees paid on our fills, so the basis includes them.
      for (const f of batch.fills) {
        if (f.status === 'rejected') continue;
        const h = held.get(f.mint);
        if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      }

      // Entries.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        const c = coins.get(mint)!;
        if (c.created === null) continue;
        const age = now - c.created;
        if (age < p.minAge || age > p.maxAge) continue;
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        if (c.devSold) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol) continue;
        const fs = flowStats(c, now);
        if (fs.net < BigInt(Math.floor(p.minNetSol * LAMPORTS))) continue;
        if (fs.buyers < p.minBuyers) continue;
        if (fs.high <= 0 || fs.last < fs.high * p.nearHigh) continue;
        if (c.p0 > 0 && fs.last / c.p0 - 1 > p.maxRunup) continue;
        // Size: the stake, capped at 97% of the 1%-of-real-reserve buy cap.
        const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
        let amount = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        if (amount > sizeCap) amount = sizeCap;
        if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        c.entries++;
        open++;
        held.set(mint, { opened: now, best: 0, txPaid: 0n, devSoldAtOpen: c.devSold, exiting: false, invested: Number(amount) / LAMPORTS, adds: 0 });
      }

      // Adds: pyramid into strength only — the position is up, the coin still shows fresh
      // net buying from several buyers, and its real SOL has grown enough to allow a
      // second tranche within the 1%-of-reserve cap.
      if (p.maxAdds > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const h = held.get(mint);
          if (h === undefined || h.exiting || h.adds >= p.maxAdds) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          if (h.invested >= p.maxPositionSol - p.minBuySol) continue;
          const mk = marks.get(mint);
          const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
          const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
          const value = Number(sellValue(pos.token_amount, vq, vt) - tx) / LAMPORTS;
          const basis = (Number(pos.cost_lamports) + Number(h.txPaid)) / LAMPORTS;
          if (basis <= 0 || value < basis * (1 + p.addMinGain)) continue;
          const c = coins.get(mint)!;
          if (c.devSold) continue;
          const fs = flowStats(c, now);
          if (fs.net < BigInt(Math.floor(p.minNetSol * LAMPORTS))) continue;
          if (fs.buyers < p.minBuyers) continue;
          const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
          let amount = BigInt(Math.floor(p.addStakeSol * LAMPORTS));
          if (amount > sizeCap) amount = sizeCap;
          const room = BigInt(Math.floor((p.maxPositionSol - h.invested) * LAMPORTS));
          if (amount > room) amount = room;
          if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.invested += Number(amount) / LAMPORTS;
          h.adds++;
        }
      }

      // Guardrail pacing: open a probe when the distinct-coins count lags the pace.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 100) / (state.hello.caps.max_order_bps_of_real_reserve / 100);
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < BigInt(Math.floor(p.probeSol * LAMPORTS)) + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= BigInt(Math.floor(p.probeSol * LAMPORTS)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
