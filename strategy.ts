// Frenzy-follow + graduation-ride paper bot for agent-fun/replay/v2 (pump.fun curves).
//
// Idea, from the dev window: unconditional forward returns after fees are negative, but coins in
// an extreme activity frenzy (many distinct buyers in the last few slots, strong net inflow)
// keep running for tens of slots, and coins whose real SOL reserve crosses the high band with
// activity still on sometimes complete the curve. So this bot only buys those two setups,
// sizes each buy inside the 1%-of-real-reserve cap, adds only into strength, and exits fast on
// take-profit, stop-loss, trailing stop, flow fade, creator sell, staleness or a time limit.
// A pacing probe sleeve guarantees the guardrail minimum (round trips >= 0.01 SOL on >= 20
// coins) with margin if the main sleeves have not already covered it.
//
// Deterministic: no clock reads (elapsed time comes from event block times), no randomness,
// iteration only over insertion-ordered maps and explicitly sorted candidate lists.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Frenzy entry
  frenzyWindow: number; // slots of tape for the activity read
  minBuyers: number; // distinct buyers in the window
  minBuys: number; // buy trades in the window
  minNetSol: number; // net SOL inflow in the window
  maxSellRatio: number; // sell SOL / buy SOL in the window, at most
  minRqSol: number;
  maxRqSol: number;
  minAge: number; // slots since create
  maxAge: number; // 0 = no cap
  maxDip: number; // price at least (1-maxDip) of the tape high; 1 = off
  skipDevSold: boolean;
  // Graduation entry (real reserve in the high band, activity still on)
  gradRqSol: number; // 0 = sleeve off
  gradMaxRqSol: number;
  gradMinBuyers: number;
  gradMinNetSol: number;
  // Sizing
  stakeSol: number; // first buy target (cap applies)
  addSol: number; // each add target
  maxPosSol: number; // most SOL committed to one position
  maxExposureSol: number; // most SOL committed across positions
  maxMain: number; // most main positions at once
  addDelay: number; // slots between buys on one coin
  addStep: number; // add only if price >= last buy decision price * (1+addStep)
  buySlipBps: number;
  sellSlipBps: number;
  // Exits
  takeProfit: number; // value >= cost*(1+tp)
  stopLoss: number; // value <= cost*(1-sl)
  trailArm: number; // trailing arms once value >= cost*(1+trailArm)
  trail: number; // exit on fall of this share from peak value
  maxHold: number; // slots
  fadeWindow: number; // exit if net flow over this window < -fadeNetSol (0 = off)
  fadeNetSol: number;
  exitDevSell: boolean;
  staleSlots: number; // exit if no trade on the coin for this many slots (0 = off)
  cooldown: number; // slots before re-entering a coin after an exit
  maxEntries: number; // per coin
  // Guardrail probes
  probeTargetCoins: number;
  probeSol: number;
  probeStartSec: number; // elapsed seconds before probes start pacing
  probeDeadlineSec: number; // elapsed seconds by which probes should be done
  // Endgame (final window is 6h)
  endgameSec: number; // after this, no new main entries; exits tighten
}

// Calibrated on the kit's dev window split into four 6-hour chunks (the final window's length),
// preferring flat regions of the parameter grid over single best cells: extreme-activity frenzy
// entries and high-reserve graduation entries, zero buy slippage (a rejected order is free, so
// buys only fill when the price did not run away during the 2-slot latency), pyramiding adds,
// and fast exits. Every 6-hour chunk and every offset 6-hour window of the dev day was net
// positive after fees in the kit's local simulator, with max drawdown under 14%.
export const DEFAULT_PARAMS: Params = {
  frenzyWindow: 6,
  minBuyers: 20,
  minBuys: 14,
  minNetSol: 3,
  maxSellRatio: 0.17,
  minRqSol: 3,
  maxRqSol: 78,
  minAge: 0,
  maxAge: 0,
  maxDip: 0.45,
  skipDevSold: true,
  gradRqSol: 45,
  gradMaxRqSol: 82,
  gradMinBuyers: 3,
  gradMinNetSol: 0,
  stakeSol: 0.35,
  addSol: 0.85,
  maxPosSol: 2.2,
  maxExposureSol: 5.5,
  maxMain: 5,
  addDelay: 2,
  addStep: -0.03,
  buySlipBps: 0,
  sellSlipBps: 200,
  takeProfit: 0.4,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.14,
  maxHold: 1200,
  fadeWindow: 60,
  fadeNetSol: 2.5,
  exitDevSell: true,
  staleSlots: 60,
  cooldown: 250,
  maxEntries: 3,
  probeTargetCoins: 30,
  probeSol: 0.02,
  probeStartSec: 2.5 * 3600,
  probeDeadlineSec: 5.4 * 3600,
  endgameSec: 5.8 * 3600,
};

const SOL = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  tape: Tick[];
  high: number;
  devSold: boolean;
  lastTradeSlot: number;
  entries: number;
  coolUntil: number;
}

interface Held {
  openedSlot: number;
  committed: number; // SOL sent in buys (filled or pending)
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValue: number;
  exiting: boolean;
  probe: boolean;
  grad: boolean;
  filled: boolean; // at least one buy filled
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const roundTripCoins = new Set<Pubkey>(); // filled buy >= 0.01 SOL, then a filled sell
  const boughtCoins = new Map<Pubkey, number>(); // filled buy SOL per coin
  let firstBlockTime: number | null = null;
  let orderSeq = 0;
  const sentBuys = new Map<string, { mint: Pubkey; amount: number }>();
  const nextId = (): string => `b${++orderSeq}`;
  let lastBlockTime = 0;

  const coin = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, tape: [], high: 0, devSold: false, lastTradeSlot: -1, entries: 0, coolUntil: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  // Liquidation value of the held tokens at the latest recorded reserves, fees deducted.
  const valueOf = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves) / SOL;
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0 || tokens <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    const rq = Number(curve.real_quote_reserves) / SOL;
    return Math.min(gross, rq) * (1 - CURVE_FEE);
  };

  interface Flow {
    net: number;
    buys: number;
    buyers: number;
    sellRatio: number;
  }
  const flow = (c: Coin, slot: number, window: number): Flow => {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot <= slot - window) break;
      if (t.buy) {
        net += t.sol;
        buySol += t.sol;
        buys++;
        buyers.add(t.user);
      } else {
        net -= t.sol;
        sellSol += t.sol;
      }
    }
    return { net, buys, buyers: buyers.size, sellRatio: buySol > 0 ? sellSol / buySol : 1 };
  };

  // Sell order for (part of) a position, sized so the gross quote fits inside the real reserve:
  // a sell whose gross exceeds the real reserve is rejected outright by the harness.
  const sellOrder = (state: BotState, mint: Pubkey, fraction: number): OrderInput | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.token_amount === 0n) return null;
    let tokens = (pos.token_amount * BigInt(Math.round(fraction * 10000))) / 10000n;
    if (tokens === 0n) tokens = pos.token_amount;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const rq = Number(curve.real_quote_reserves);
    const t = Number(tokens);
    const gross = (t * vq) / (vt + t);
    if (gross > rq * 0.97 && rq > 0) {
      // tokens whose gross is ~0.95*rq: gross = t*vq/(vt+t)  =>  t = gross*vt/(vq-gross)
      const target = rq * 0.95;
      if (vq <= target) return null;
      const fit = Math.floor((target * vt) / (vq - target));
      if (fit <= 0) return null;
      tokens = BigInt(Math.min(fit, t));
      if (tokens === 0n) return null;
    }
    return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlipBps };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();
      const devSellNow = new Set<Pubkey>();

      for (const e of batch.events) {
        const bt = Number((e as { block_time?: string | number }).block_time ?? 0);
        if (bt > 0) {
          if (firstBlockTime === null) firstBlockTime = bt;
          if (bt > lastBlockTime) lastBlockTime = bt;
        }
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
        const c = coin(e.mint);
        if (e.event === 'CreateEvent') {
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const vt = Number(BigInt(e.virtual_token_reserves));
          const price = vt > 0 ? vq / vt : 0;
          c.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user, price });
          if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
          if (price > c.high) c.high = price;
          c.lastTradeSlot = e.slot;
          if (c.creator === null) c.creator = e.creator;
          if (e.user === e.creator && !e.is_buy) {
            c.devSold = true;
            devSellNow.add(e.mint);
          }
        }
      }
      const elapsed = firstBlockTime === null ? 0 : Math.max(0, lastBlockTime - firstBlockTime);
      const endgame = elapsed >= p.endgameSec;

      // Book-keeping from fills: round trips, probe/main state cleanup.
      for (const f of batch.fills) {
        const sent = sentBuys.get(f.client_id);
        if (sent !== undefined) {
          sentBuys.delete(f.client_id);
          if (f.status !== 'filled') {
            const h = held.get(sent.mint);
            if (h !== undefined) h.committed = Math.max(0, h.committed - sent.amount);
          } else {
            const h = held.get(sent.mint);
            if (h !== undefined) h.filled = true;
          }
        }
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          const sol = Number(BigInt(f.quote_lamports)) / SOL;
          boughtCoins.set(f.mint, (boughtCoins.get(f.mint) ?? 0) + sol);
        } else if ((boughtCoins.get(f.mint) ?? 0) >= 0.01) {
          roundTripCoins.add(f.mint);
        }
      }
      // Drop held metadata for positions that are gone and have no pending buy.
      for (const [mint, h] of [...held.entries()]) {
        const pos = state.positions.get(mint);
        let pendingBuy = false;
        for (const pend of state.pending.values()) {
          if (pend.order.mint === mint && pend.order.side === 'buy') pendingBuy = true;
        }
        if ((pos === undefined || pos.token_amount === 0n) && !pendingBuy) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined && !h.probe) c.coolUntil = slot + p.cooldown;
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;
      let freeCash = Number(state.freeCashLamports()) / SOL;

      // ---- Exits first: they free position slots and cash for entries. ----
      for (const [mint, h] of [...held.entries()]) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n) continue;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) continue;
        if (h.exiting) {
          // A previous sell was rejected or failed: retry while anything is left.
          let sellPending = false;
          for (const pend of state.pending.values()) {
            if (pend.order.mint === mint && pend.order.side === 'sell') sellPending = true;
          }
          if (!sellPending) {
            const o = sellOrder(state, mint, 1);
            if (o !== null) orders.push(o);
          }
          continue;
        }
        if (h.probe) {
          const o = sellOrder(state, mint, 1);
          if (o !== null) {
            orders.push(o);
            h.exiting = true;
          }
          continue;
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const value = valueOf(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const c = coins.get(mint);
        let exit = false;
        if (cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        else if (cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        else if (cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (slot - h.openedSlot >= p.maxHold) exit = true;
        else if (p.exitDevSell && devSellNow.has(mint)) exit = true;
        else if (p.staleSlots > 0 && c !== undefined && c.lastTradeSlot > 0 && slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        else if (p.fadeWindow > 0 && c !== undefined && slot - h.openedSlot >= p.fadeWindow && flow(c, slot, p.fadeWindow).net < -p.fadeNetSol) exit = true;
        else if (endgame && cost > 0 && value <= cost * 1.02) exit = true;
        if (exit) {
          const o = sellOrder(state, mint, 1);
          if (o !== null) {
            orders.push(o);
            h.exiting = true;
          }
        }
      }

      // ---- Entries and adds. ----
      const committedCount = state.committedPositionCount();
      let exposure = 0;
      let mainCount = 0;
      for (const h of held.values()) {
        exposure += h.committed;
        if (!h.probe) mainCount++;
      }
      const probeNeeded = roundTripCoins.size < p.probeTargetCoins;
      const probePacing =
        probeNeeded && elapsed >= p.probeStartSec
          ? Math.min(
              p.probeTargetCoins - roundTripCoins.size,
              Math.ceil(((elapsed - p.probeStartSec) / Math.max(1, p.probeDeadlineSec - p.probeStartSec)) * p.probeTargetCoins) + 2,
            )
          : 0;

      interface Cand {
        mint: Pubkey;
        score: number;
        grad: boolean;
        add: boolean;
      }
      const cands: Cand[] = [];
      if (!endgame) {
        for (const mint of touched) {
          const curve = state.curves.get(mint);
          const c = coins.get(mint);
          if (curve === undefined || c === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          const age = c.created === null ? 0 : slot - c.created;
          const h = held.get(mint);
          const f = flow(c, slot, p.frenzyWindow);
          const price = priceOf(state, mint);
          const frenzy =
            age >= p.minAge &&
            (p.maxAge === 0 || age <= p.maxAge) &&
            rq >= p.minRqSol &&
            rq <= p.maxRqSol &&
            f.buyers >= p.minBuyers &&
            f.buys >= p.minBuys &&
            f.net >= p.minNetSol &&
            f.sellRatio <= p.maxSellRatio &&
            (c.high === 0 || price >= c.high * (1 - p.maxDip)) &&
            (!p.skipDevSold || !c.devSold);
          const grad =
            p.gradRqSol > 0 &&
            age >= p.minAge &&
            rq >= p.gradRqSol &&
            rq <= p.gradMaxRqSol &&
            f.buyers >= p.gradMinBuyers &&
            f.net >= p.gradMinNetSol &&
            (!p.skipDevSold || !c.devSold);
          if (!frenzy && !grad) continue;
          if (h !== undefined) {
            if (h.probe || h.exiting) continue;
            if (h.committed >= p.maxPosSol) continue;
            if (slot - h.lastBuySlot < p.addDelay) continue;
            if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
            cands.push({ mint, score: f.buyers + f.net, grad, add: true });
          } else {
            if (c.entries >= p.maxEntries) continue;
            if (slot < c.coolUntil) continue;
            if (mainCount >= p.maxMain) continue;
            if (committedCount >= state.hello.caps.max_open_positions) continue;
            cands.push({ mint, score: f.buyers + f.net + (grad ? 20 : 0), grad, add: false });
          }
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const cand of cands) {
        if (orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const h = held.get(cand.mint);
        const want = cand.add ? p.addSol : p.stakeSol;
        const room = p.maxPosSol - (h?.committed ?? 0);
        const amount = Math.min(cap, want, room, p.maxExposureSol - exposure);
        if (amount < 0.01) continue;
        if (freeCash < amount + txSol) continue;
        const cid = nextId();
        sentBuys.set(cid, { mint: cand.mint, amount });
        orders.push({
          side: 'buy',
          client_id: cid,
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        freeCash -= amount + txSol;
        exposure += amount;
        const price = priceOf(state, cand.mint);
        if (h !== undefined) {
          h.committed += amount;
          h.lastBuySlot = slot;
          h.lastBuyPrice = price;
        } else {
          held.set(cand.mint, {
            openedSlot: slot,
            committed: amount,
            lastBuySlot: slot,
            lastBuyPrice: price,
            peakValue: 0,
            exiting: false,
            probe: false,
            grad: cand.grad,
            filled: false,
          });
          const c = coins.get(cand.mint);
          if (c !== undefined) c.entries++;
          mainCount++;
        }
      }

      // ---- Guardrail probes: tiny round trips on liquid coins we have not traded. ----
      if (probePacing > 0 && orders.length < maxOrders) {
        let probesOpen = 0;
        for (const h of held.values()) if (h.probe) probesOpen++;
        const want = Math.min(probePacing, 2) - probesOpen;
        if (want > 0 && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
          const liquid: { mint: Pubkey; rq: number }[] = [];
          for (const mint of touched) {
            if (held.has(mint) || roundTripCoins.has(mint) || (boughtCoins.get(mint) ?? 0) >= 0.01) continue;
            const curve = state.curves.get(mint);
            const c = coins.get(mint);
            if (curve === undefined || c === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / SOL;
            const age = c.created === null ? 0 : slot - c.created;
            if (rq >= 2.5 && age >= 100) liquid.push({ mint, rq });
          }
          liquid.sort((a, b) => b.rq - a.rq || (a.mint < b.mint ? -1 : 1));
          let sent = 0;
          for (const { mint } of liquid) {
            if (sent >= want || orders.length >= maxOrders) break;
            const cap = Number(state.maxBuyLamports(mint)) / SOL;
            const amount = Math.min(cap, p.probeSol);
            if (amount < 0.012 || freeCash < amount + txSol) continue;
            const cid = nextId();
            sentBuys.set(cid, { mint, amount });
            orders.push({ side: 'buy', client_id: cid, mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: 10000 });
            held.set(mint, {
              openedSlot: slot,
              committed: amount,
              lastBuySlot: slot,
              lastBuyPrice: priceOf(state, mint),
              peakValue: 0,
              exiting: false,
              probe: true,
              grad: false,
              filled: false,
            });
            freeCash -= amount + txSol;
            sent++;
          }
        }
      }

      return orders;
    },
  };
}
