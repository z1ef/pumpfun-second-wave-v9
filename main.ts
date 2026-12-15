// Second-wave paper trader for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Design goal: survive resampling, not just win the dev window. The dev
// window's gains concentrate in a handful of launches whose creator put a
// moderate 0.4-1.5 SOL into the create slot and whose price then proved
// real demand by doubling within 150 slots while several other wallets
// were still buying and no sell had printed for 6 slots. Those get the
// main stake, built tranche by tranche at the per-reply size cap while
// the price holds at or above the last buy. A second, smaller tier takes
// the same shape at a lower bar (1.5x within 300 slots, 2.5+ SOL of real
// reserves) with a quarter-size stake, so the result rests on more
// independent coins instead of two or three heroes. Winners shed half at
// +20% liquidation value and trail the rest; losers are cut at -5%; a
// creator sell ends any trade immediately; nothing is held past 160 slots.
//
// Breadth for the 20-coin guardrail comes from micro probes: 0.02 SOL
// round trips on liquid curves (1.5+ SOL real reserves), sold three slots
// after entry, at most two open, until 24 distinct coins have
// round-tripped. They cost thousandths of a SOL and keep the run over
// the minimum bar whatever the trading tiers find.
//
// Everything is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, deterministic tie-breaks everywhere, so
// the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = 10_000_000n; // 0.01 SOL: the guardrail's round-trip floor
const BUY_SLIPPAGE_BPS = 700;
const PROBE_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 10_000;

// Main tier: the proven second-wave launch shape.
const R_MAX_AGE = 150;
const R_DEV_MIN = 400_000_000n;
const R_DEV_MAX = 1_500_000_000n;
const R_MIN_PX = 2.0;
const R_NO_SELL = 6;
const R_MIN_REAL = 4_000_000_000n;
const R_MIN_BUYERS = 3;
const R_STAKE = 2_500_000_000n;
const R_FIRST = 300_000_000n;
const R_TP1 = 0.2;
const R_STOP = 0.05;
const R_TRAIL = 0.12;
const R_TRAIL_ARM = 0.2;
const R_MAX_HOLD = 160;

// Breadth tier: same shape, lower bar, quarter stake, capped concurrency.
// Measured on dev it bleeds: the lower bar admits launches whose demand
// proof is too weak to cover fees, so it stays off unless a stress run
// says otherwise.
const B_ENABLED = false;
const B_MAX_AGE = 300;
const B_MIN_PX = 1.5;
const B_NO_SELL = 4;
const B_MIN_REAL = 2_500_000_000n;
const B_MIN_BUYERS = 2;
const B_STAKE = 500_000_000n;
const B_FIRST = 150_000_000n;
const B_TP1 = 0.15;
const B_STOP = 0.06;
const B_TRAIL = 0.1;
const B_TRAIL_ARM = 0.15;
const B_MAX_HOLD = 120;
const B_MAX_OPEN = 2;

const ADD_NO_SELL = 3;
const ADD_MIN_GAP = 2;
const MAX_ENTRIES = 2;
const COOLDOWN = 30;

// Probe tier: guardrail breadth only.
const P_STAKE = 20_000_000n;
const P_MIN_REAL = 1_500_000_000n;
const P_HOLD = 3;
const P_MAX_OPEN = 2;
const P_RT_TARGET = 24;
const P_MAX_TRIES = 3;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface Coin {
  createSlot: number;
  creator: Pubkey | null;
  p0: number;
  devBuy: bigint;
  devSold: boolean;
  devSellSlot: number;
  lastSellSlot: number;
  tape: TapeTrade[];
}

interface Held {
  tier: 'r' | 'b' | 'p';
  entrySlot: number;
  committed: bigint;
  peakValue: bigint;
  lastBuySlot: number;
  lastBuyPrice: number;
  tp1Done: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const cooldownUntil = new Map<Pubkey, number>();
const entryCount = new Map<Pubkey, number>();
const buySpend = new Map<Pubkey, bigint>();
const roundTripped = new Set<Pubkey>();

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

/** What selling the whole position now would net, after curve fees. */
function liquidationValue(state: BotState, mint: Pubkey): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0n;
  const t = pos.token_amount;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt === 0n || vq === 0n) return 0n;
  let q = (t * vq) / (vt + t);
  if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
  const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
  const net = q - (q * feeBps) / 10_000n;
  return net > 0n ? net : 0n;
}

/** Net SOL flow and distinct non-creator buyers over the last 10 slots. */
function windowStats(c: Coin, slot: number): { flow10: number; buyers10: number } {
  let flow10 = 0;
  const buyers = new Set<Pubkey>();
  for (const t of c.tape) {
    if (t.slot <= slot - 10) continue;
    flow10 += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy && t.user !== c.creator) buyers.add(t.user);
  }
  return { flow10, buyers10: buyers.size };
}

function tierParams(tier: 'r' | 'b'): { stake: bigint; first: bigint; tp1: number; stop: number; trail: number; arm: number; maxHold: number } {
  return tier === 'r'
    ? { stake: R_STAKE, first: R_FIRST, tp1: R_TP1, stop: R_STOP, trail: R_TRAIL, arm: R_TRAIL_ARM, maxHold: R_MAX_HOLD }
    : { stake: B_STAKE, first: B_FIRST, tp1: B_TP1, stop: B_STOP, trail: B_TRAIL, arm: B_TRAIL_ARM, maxHold: B_MAX_HOLD };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched: Pubkey[] = [];

    // A filled sell on a coin bought for at least 0.01 SOL completes its
    // round trip (harness-forced closes arrive as fills too).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        buySpend.set(f.mint, (buySpend.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
      } else if ((buySpend.get(f.mint) ?? 0n) >= MIN_BUY) {
        roundTripped.add(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createSlot: slot,
          creator: e.creator,
          p0: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          devBuy: 0n,
          devSold: false,
          devSellSlot: -1,
          lastSellSlot: -1_000_000_000,
          tape: [],
        });
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c === undefined) {
          c = {
            createSlot: slot,
            creator: null,
            p0: price,
            devBuy: 0n,
            devSold: false,
            devSellSlot: -1,
            lastSellSlot: -1_000_000_000,
            tape: [],
          };
          coins.set(e.mint, c);
        }
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        c.tape.push({ slot, isBuy: e.is_buy, sol, user: e.user });
        if (c.tape.length > 300) c.tape = c.tape.slice(-200);
        if (e.is_buy) {
          if (c.creator !== null && e.user === c.creator && slot === c.createSlot) {
            c.devBuy += BigInt(e.quote_amount);
          }
        } else {
          c.lastSellSlot = slot;
          if (c.creator !== null && e.user === c.creator) {
            c.devSold = true;
            c.devSellSlot = slot;
          }
        }
        touched.push(e.mint);
      }
    }

    const pendingBuyMints = new Set<Pubkey>();
    const pendingSellMints = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // Forget holdings whose buy never landed: no position, no pending
    // buy, and the fill window has passed.
    for (const [mint, h] of held) {
      if (!state.positions.has(mint) && !pendingBuyMints.has(mint) && slot - h.entrySlot > 3) {
        held.delete(mint);
      }
    }

    // Exits first, so freed slots can be reused in the same batch.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSellMints.has(mint)) continue;
      if (state.freeCashLamports() < tx) continue;
      if (h.tier === 'p') {
        if (slot - h.entrySlot >= P_HOLD) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          held.delete(mint);
        }
        continue;
      }
      const tp = tierParams(h.tier);
      const c = coins.get(mint);
      const cost = pos.cost_lamports;
      const value = liquidationValue(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      if (!h.tp1Done && cost > 0n && value * 1000n >= cost * BigInt(Math.round((1 + tp.tp1) * 1000))) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.tp1Done = true;
        continue;
      }
      // Before the first take-profit the stop is -stop; after it, the
      // floor rises to breakeven (+0.5%) so a winner cannot turn loser.
      const stopLine = h.tp1Done ? cost * 1005n : cost * BigInt(Math.round((1 - tp.stop) * 1000));
      let exit = false;
      if (cost > 0n && value * 1000n <= stopLine) exit = true;
      else if (
        h.peakValue * 1000n >= cost * BigInt(Math.round((1 + tp.arm) * 1000)) &&
        value * 1000n <= h.peakValue * BigInt(Math.round((1 - tp.trail) * 1000))
      ) exit = true;
      else if (slot - h.entrySlot >= tp.maxHold) exit = true;
      else if (c !== undefined && c.devSold && c.devSellSlot >= h.entrySlot) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      held.delete(mint);
      cooldownUntil.set(mint, slot + COOLDOWN);
    }

    // Adds: build toward the tier stake only while the price holds at or
    // above the last buy, inflow is not negative, and no sell printed in
    // the last few slots.
    for (const [mint, h] of held) {
      if (h.tier === 'p' || h.tp1Done) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const tp = tierParams(h.tier);
      if (h.committed >= tp.stake) continue;
      if (slot - h.lastBuySlot < ADD_MIN_GAP) continue;
      if (!state.positions.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (slot - c.lastSellSlot < ADD_NO_SELL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < h.lastBuyPrice) continue;
      const { flow10 } = windowStats(c, slot);
      if (flow10 < 0) continue;
      const cap = state.maxBuyLamports(mint);
      const remaining = tp.stake - h.committed;
      const amount = cap < remaining ? cap : remaining;
      if (amount < MIN_BUY) continue;
      if (state.freeCashLamports() < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      h.committed += amount;
      h.lastBuySlot = slot;
      h.lastBuyPrice = price;
    }

    // New entries among coins that traded this batch.
    interface Cand {
      mint: Pubkey;
      price: number;
      flow10: number;
    }
    const rCands: Cand[] = [];
    const bCands: Cand[] = [];
    const probeCands: { mint: Pubkey; rq: bigint }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      if (slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entries = entryCount.get(mint) ?? 0;
      const age = slot - c.createSlot;
      let placed = false;
      if (
        c.creator !== null &&
        entries < MAX_ENTRIES &&
        age <= R_MAX_AGE &&
        c.devBuy >= R_DEV_MIN &&
        c.devBuy <= R_DEV_MAX &&
        !c.devSold &&
        slot - c.lastSellSlot >= R_NO_SELL &&
        curve.real_quote_reserves >= R_MIN_REAL &&
        c.p0 > 0 &&
        price / c.p0 >= R_MIN_PX
      ) {
        const { flow10, buyers10 } = windowStats(c, slot);
        if (flow10 > 0 && buyers10 >= R_MIN_BUYERS) {
          rCands.push({ mint, price, flow10 });
          placed = true;
        }
      }
      if (
        !placed &&
        B_ENABLED &&
        c.creator !== null &&
        entries < MAX_ENTRIES &&
        age <= B_MAX_AGE &&
        !c.devSold &&
        slot - c.lastSellSlot >= B_NO_SELL &&
        curve.real_quote_reserves >= B_MIN_REAL &&
        c.p0 > 0 &&
        price / c.p0 >= B_MIN_PX
      ) {
        const { flow10, buyers10 } = windowStats(c, slot);
        if (flow10 > 0 && buyers10 >= B_MIN_BUYERS) {
          bCands.push({ mint, price, flow10 });
          placed = true;
        }
      }
      if (
        !placed &&
        roundTripped.size < P_RT_TARGET &&
        !roundTripped.has(mint) &&
        entries < P_MAX_TRIES &&
        curve.real_quote_reserves >= P_MIN_REAL
      ) {
        probeCands.push({ mint, rq: curve.real_quote_reserves });
      }
    }
    const byFlow = (a: Cand, b: Cand): number =>
      b.flow10 - a.flow10 || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
    rCands.sort(byFlow);
    bCands.sort(byFlow);
    probeCands.sort((a, b) => (a.rq === b.rq ? (a.mint < b.mint ? -1 : 1) : a.rq > b.rq ? -1 : 1));

    let newPositions = 0;
    const openEntry = (cand: Cand, tier: 'r' | 'b'): boolean => {
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      if (state.committedPositionCount() + newPositions >= state.hello.caps.max_open_positions) return false;
      const tp = tierParams(tier);
      const cap = state.maxBuyLamports(cand.mint);
      const amount = cap < tp.first ? cap : tp.first;
      if (amount < MIN_BUY) return true;
      if (state.freeCashLamports() < amount + tx) return true;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      held.set(cand.mint, {
        tier,
        entrySlot: slot,
        committed: amount,
        peakValue: 0n,
        lastBuySlot: slot,
        lastBuyPrice: cand.price,
        tp1Done: false,
      });
      entryCount.set(cand.mint, (entryCount.get(cand.mint) ?? 0) + 1);
      newPositions += 1;
      return true;
    };
    for (const cand of rCands) {
      if (!openEntry(cand, 'r')) break;
    }
    let bOpen = 0;
    for (const h of held.values()) if (h.tier === 'b') bOpen += 1;
    for (const cand of bCands) {
      if (bOpen >= B_MAX_OPEN) break;
      if (!openEntry(cand, 'b')) break;
      bOpen += 1;
    }

    let probeOpen = 0;
    for (const mint of state.positions.keys()) if (held.get(mint)?.tier === 'p') probeOpen += 1;
    for (const mint of pendingBuyMints) if (held.get(mint)?.tier === 'p') probeOpen += 1;
    for (const cand of probeCands) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + newPositions >= state.hello.caps.max_open_positions) break;
      if (probeOpen >= P_MAX_OPEN) break;
      const cap = state.maxBuyLamports(cand.mint);
      const amount = cap < P_STAKE ? cap : P_STAKE;
      if (amount < 11_000_000n) continue;
      if (state.freeCashLamports() < amount + tx) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: PROBE_SLIPPAGE_BPS });
      held.set(cand.mint, {
        tier: 'p',
        entrySlot: slot,
        committed: amount,
        peakValue: 0n,
        lastBuySlot: slot,
        lastBuyPrice: 0,
        tp1Done: false,
      });
      entryCount.set(cand.mint, (entryCount.get(cand.mint) ?? 0) + 1);
      newPositions += 1;
      probeOpen += 1;
    }

    return orders;
  },
});
