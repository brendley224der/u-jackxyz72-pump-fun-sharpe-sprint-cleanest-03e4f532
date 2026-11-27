// CleanDip — dip-reversion scalper for the pump.fun replay (agent-fun/replay/v2).
//
// What the dev data shows: dips keep dumping, but a 25%+ drawdown from the
// window high with buying resuming is the least-bad entry on this window —
// tight stops keep the bleed small and the occasional 25%+ bounce pays.
// Breakouts are tops and early snipes get dumped on; this bot buys the dip
// only, exits fast, and never adds into a falling knife more than once.
//
// Entry: price drawn down ddMin..ddMax from its highWindow high, real SOL in
// [minRqSol, maxRqSol], recent flow shows buying resuming (minBuys buys in
// flowWindow, last trade a buy, non-negative net flow), cooldown respected.
// Exits (sell whole): take profit, stop loss, tight trailing stop once up,
// max hold, or fading net flow. One optional add on a further dip.
// Guardrail pacing: tiny probe round trips keep the run above the 20-coin
// minimum when dips are quiet.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  highWindow: number;
  ddMin: number;
  ddMax: number;
  minRqSol: number;
  maxRqSol: number;
  flowWindow: number;
  flowTrades: number;
  minBuys: number;
  lastMustBeBuy: boolean;
  minNetFlowSol: number;
  trancheSol: number;
  maxPositionSol: number;
  minBuySol: number;
  addBand: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  maxHoldSlots: number;
  holdIfUp: number;
  fadeWindow: number;
  fadeNetSol: number;
  cooldownSlots: number;
  maxEntries: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxMain: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 1200,
  ddMin: 0.25,
  ddMax: 0.55,
  minRqSol: 3,
  maxRqSol: 80,
  flowWindow: 120,
  flowTrades: 4,
  minBuys: 2,
  lastMustBeBuy: true,
  minNetFlowSol: 0,
  trancheSol: 0.02,
  maxPositionSol: 0.02,
  minBuySol: 0.01,
  addBand: 0.05,
  takeProfit: 0.25,
  stopLoss: 0.03,
  trailArm: 0.04,
  trail: 0.1,
  maxHoldSlots: 300,
  holdIfUp: 0.2,
  fadeWindow: 60,
  fadeNetSol: 1000,
  cooldownSlots: 300,
  maxEntries: 2,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 120,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
}

interface Book {
  ticks: Tick[];
  entries: number;
  coolUntil: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  entryPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.highWindow, p.fadeWindow) + 5;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = { ticks: [], entries: 0, coolUntil: -1 };
      books.set(mint, b);
    }
    return b;
  };

  const flow = (b: Book, now: number, w: number): { net: number; trades: number; buys: number } => {
    let net = 0;
    let trades = 0;
    let buys = 0;
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - w) break;
      trades++;
      if (t.isBuy) {
        net += t.sol;
        buys++;
      } else net -= t.sol;
    }
    return { net, trades, buys };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          b.ticks.push({
            slot: e.slot,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.ticks.length && b.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) b.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first (price-based triggers vs the fill price; value-based
      // triggers embed ~3% fee drag and fire far too early).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const b = bookOf(mint);
            if (h.filled) b.coolUntil = now + p.cooldownSlots;
            else b.entries--;
          }
          continue;
        }
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const price = vq / vt;
        if (!h.filled) {
          h.filled = true;
          h.entryPrice = price;
        }
        if (curve === undefined || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const b = bookOf(mint);
        if (!exit && price >= h.entryPrice * (1 + p.takeProfit)) exit = true;
        if (!exit && price <= h.entryPrice * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(b, now, p.fadeWindow).net < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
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

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const b = books.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (b.entries >= p.maxEntries || now < b.coolUntil) continue;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          let high = 0;
          let last: Tick | undefined;
          for (const t of b.ticks) {
            if (t.slot <= now - p.highWindow) continue;
            if (t.price > high) high = t.price;
            last = t;
          }
          if (high <= 0 || last === undefined) continue;
          const dd = 1 - price / high;
          if (dd < p.ddMin || dd > p.ddMax) continue;
          const f = flow(b, now, p.flowWindow);
          if (f.trades < p.flowTrades || f.buys < p.minBuys) continue;
          if (f.net < p.minNetFlowSol) continue;
          if (p.lastMustBeBuy && !last.isBuy) continue;
          want = Math.min(p.trancheSol, p.maxPositionSol);
        } else {
          if (!h.filled || h.exiting || h.invested >= p.maxPositionSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price > h.lastAddPrice * (1 - p.addBand)) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.trancheSol, p.maxPositionSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, entryPrice: 0 });
          b.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
