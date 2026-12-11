// Graduation Magnet Breakout with Staged Pyramiding and 6H Guardrail Pacer
//
// Paper-trading bot for the pumpfun-forward-6h replay (agent-fun/replay/v2).
// Deterministic: no clock, no randomness, no network, no filesystem access.
// Time inside the run is read from event timestamps only.
//
// Idea, in one paragraph: a pump.fun bonding curve that has already pulled
// in a solid pile of real SOL and is still attracting broad, fresh buying
// tends to keep travelling toward graduation (about 85 SOL of real reserve)
// because every new buyer can see the finish line. This bot buys that
// "magnet zone" only while the flow confirms it, adds in stages as the curve
// proves itself, and leaves quickly when the flow dies. A pacer watches the
// 6-hour clock so the entry also clears the breadth guardrail (a round trip
// of at least 0.01 SOL on at least 20 distinct coins) instead of camping in
// a handful of positions for the whole window.

import { runBot } from './vendor/makefun-bot.ts';
import type {
  Batch,
  BotState,
  Curve,
  OrderInput,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---------------------------------------------------------------- tunables

// Real-reserve band (SOL) where the graduation magnet is strongest.
const BAND_LOW_SOL = 19;
const BAND_HIGH_SOL = 80;
const BAND_LOW_LOOSE_SOL = 13; // pacer widens the band when breadth is behind
const BAND_LOW_LOOSE2_SOL = 11; // ...and widens it again when far behind
const GRADUATION_SOL = 85;
const SELL_INTO_GRADUATION_SOL = 81.5;

// Flow windows, in event-timestamp seconds.
const FLOW_WINDOW_SEC = 600;
const TREND_WINDOW_SEC = 1800;
const MIN_UNIQUE_BUYERS = 3;
const MIN_UNIQUE_BUYERS_LOOSE = 2;
const MIN_BUY_SELL_RATIO = 1.3;
const MIN_BUY_SELL_RATIO_LOOSE = 1.0;
const MIN_RATIO_120 = 3.0; // the last two minutes must be one-sided buying
const MIN_FLOW_TRADES = 8;
const MAX_TOP_BUYER_SHARE = 0.32; // anti-spoof: one wallet must not be the flow
const MIN_RESERVE_GROWTH_SOL = 0.3; // real SOL gained inside the flow window
const MAX_PRICE_RUNUP = 4.5; // price multiple over the trend window: too late
const MAX_AGE_SEC = 1200; // young curves only: old ones rarely reignite
const MIN_PULLBACK_KEEP = 0.85; // real reserve vs its peak: not already fading

// Sizing (SOL of paper money; capital is 10 SOL, at most 5 open positions).
const BASE_TICKET_SOL = 0.55;
const MAX_TICKET_SOL = 1.1;
const MAX_PER_MINT_SOL = 3.4;
const ADD_TICKET_SOL = 0.55;
const MAX_ADDS = 2;
const ADD_MIN_GAIN = 0.18; // only pyramid into a position that is working
const ADD_MIN_GAP_SEC = 90;
const CASH_FLOOR_SOL = 0.35;

// Exits, as value/cost ratios unless noted.
const TAKE_PROFIT = 1.25;
const TRAIL_ARM = 1.2; // trailing stop arms once up this much
const PARTIAL_TAKE = 1.22; // bank most of the position here...
const PARTIAL_FRACTION = 0.6; // ...and let the rest ride the trail
const TRAIL_GIVEBACK = 0.3; // ...and fires on this fall from the peak value
const STOP_LOSS = 0.84;
const RESERVE_FADE = 0.99; // real reserve fell to this share of its peak
const SOFT_HOLD_SEC = 900; // stale and not working: leave
const SOFT_HOLD_LOOSE_SEC = 900; // pacer shortens the leash when behind
const HARD_HOLD_SEC = 5400;
const COOLDOWN_SEC = 900;
const MAX_ENTRIES_PER_MINT = 1;

// The 6-hour guardrail pacer.
const WINDOW_SEC = 6 * 3600;
const TARGET_DISTINCT = 38; // guardrail is 20; pace ahead of it for slack
const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 600;

// ------------------------------------------------------------------- state

interface FlowTrade {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintWatch {
  mint: string;
  firstSeen: number;
  createdAt: number | null;
  creator: string | null;
  creatorSoldAt: number;
  trades: FlowTrade[];
  reserveTrail: { t: number; realSol: number; price: number }[];
  peakRealSol: number;
  lastTradeAt: number;
  entries: number;
  cooldownUntil: number;
  completed: boolean;
}

interface PositionPlan {
  mint: string;
  firstEntryAt: number;
  lastBuyAt: number;
  adds: number;
  spentSol: number;
  entryRealSol: number;
  peakValueRatio: number;
  peakRealSol: number;
  partialDone: boolean;
}

const watches = new Map<string, MintWatch>();
const plans = new Map<string, PositionPlan>();
const tradedMints = new Set<string>();
let runStart = 0;
let clock = 0;
let peakEquitySol = 10;

function watchFor(mint: string, t: number): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = {
      mint,
      firstSeen: t,
      createdAt: null,
      creator: null,
      creatorSoldAt: -1,
      trades: [],
      reserveTrail: [],
      peakRealSol: 0,
      lastTradeAt: t,
      entries: 0,
      cooldownUntil: 0,
      completed: false,
    };
    watches.set(mint, w);
  }
  return w;
}

function priceOf(curve: Curve): number {
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / vt;
}

function realSolOf(curve: Curve): number {
  return Number(curve.real_quote_reserves) / LAMPORTS;
}

// Estimated SOL back from selling `tokens` into the curve now, after the
// curve's own price impact and a round allowance for protocol/creator fees.
function sellValueSol(curve: Curve, tokens: bigint): number {
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0 || t <= 0) return 0;
  return (vq * t) / (vt + t) * 0.987;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const t = Number(e.timestamp ?? 0);
    if (t > 0) {
      if (runStart === 0) runStart = t;
      if (t > clock) clock = t;
    }
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint, t);
      w.createdAt = t;
      w.creator = e.creator;
    } else if (e.event === 'CompleteEvent') {
      watchFor(e.mint, t).completed = true;
    } else {
      ingestTrade(e, t);
    }
  }
}

function ingestTrade(e: TradeEventRecord, t: number): void {
  const w = watchFor(e.mint, t);
  const sol = Number(e.quote_amount) / LAMPORTS;
  w.trades.push({ t, buy: e.is_buy, sol, user: e.user });
  w.lastTradeAt = t;
  if (!e.is_buy && w.creator !== null && e.user === w.creator) {
    w.creatorSoldAt = t;
  }
  const realSol = Number(e.real_quote_reserves) / LAMPORTS;
  const vt = Number(e.virtual_token_reserves);
  const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
  if (realSol > w.peakRealSol) w.peakRealSol = realSol;
  const last = w.reserveTrail[w.reserveTrail.length - 1];
  if (!last || t - last.t >= 20 || Math.abs(realSol - last.realSol) >= 1.5) {
    w.reserveTrail.push({ t, realSol, price });
  }
  // Prune history that no window below can still read.
  const cutoff = clock - TREND_WINDOW_SEC - 300;
  while (w.trades.length > 0 && w.trades[0].t < cutoff) w.trades.shift();
  while (w.reserveTrail.length > 1 && w.reserveTrail[0].t < cutoff) {
    w.reserveTrail.shift();
  }
}

interface Flow {
  buySol: number;
  sellSol: number;
  buy120: number;
  sell120: number;
  buys: number;
  sells: number;
  uniqueBuyers: number;
  topBuyerShare: number;
  reserveGrowthSol: number;
  priceRunup: number;
}

function flowOf(w: MintWatch): Flow {
  const from = clock - FLOW_WINDOW_SEC;
  let buySol = 0;
  let sellSol = 0;
  let buy120 = 0;
  let sell120 = 0;
  let buys = 0;
  let sells = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of w.trades) {
    if (tr.t < from) continue;
    if (tr.buy) {
      buySol += tr.sol;
      buys += 1;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
      if (tr.t >= clock - 120) buy120 += tr.sol;
    } else {
      sellSol += tr.sol;
      sells += 1;
      if (tr.t >= clock - 120) sell120 += tr.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  // Reserve growth and price runup from the sampled trail.
  let growth = 0;
  let runup = 1;
  const trail = w.reserveTrail;
  if (trail.length > 0) {
    const now = trail[trail.length - 1];
    let baseFlow = trail[0];
    let baseTrend = trail[0];
    for (const p of trail) {
      if (p.t <= from) baseFlow = p;
      if (p.t <= clock - TREND_WINDOW_SEC) baseTrend = p;
    }
    growth = now.realSol - baseFlow.realSol;
    if (baseTrend.price > 0) runup = now.price / baseTrend.price;
  }
  return {
    buySol,
    sellSol,
    buy120,
    sell120,
    buys,
    sells,
    uniqueBuyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    reserveGrowthSol: growth,
    priceRunup: runup,
  };
}

// How far behind the breadth pace we are: <1 means behind schedule.
function paceRatio(state: BotState): number {
  const elapsed = Math.max(0, clock - runStart);
  const expected = TARGET_DISTINCT * Math.min(1, elapsed / WINDOW_SEC);
  const have = new Set<string>([...tradedMints, ...state.positions.keys()]);
  return have.size / Math.max(1.5, expected);
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) total += sellValueSol(curve, holding.token_amount);
  }
  return total;
}

// Risk dial: shrink tickets after a drawdown instead of doubling down.
function riskScale(state: BotState): number {
  const eq = equitySol(state);
  if (eq > peakEquitySol) peakEquitySol = eq;
  const dd = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;
  if (dd > 0.22) return 0.4;
  if (dd > 0.13) return 0.65;
  if (dd > 0.07) return 0.85;
  return 1;
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let sides = map.get(p.order.mint);
    if (!sides) {
      sides = new Set<string>();
      map.set(p.order.mint, sides);
    }
    sides.add(p.order.side);
  }
  return map;
}

// ------------------------------------------------------------------- exits

function exitOrders(state: BotState, pending: Map<string, Set<string>>): OrderInput[] {
  const orders: OrderInput[] = [];
  const behind = paceRatio(state) < 0.85;
  const softHold = behind ? SOFT_HOLD_LOOSE_SEC : SOFT_HOLD_SEC;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const plan = plans.get(mint);
    if (!curve || curve.complete) continue;
    if (pending.get(mint)?.has('sell')) continue;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const valueSol = sellValueSol(curve, holding.token_amount);
    const ratio = costSol > 0 ? valueSol / costSol : 1;
    const realSol = realSolOf(curve);
    if (plan) {
      if (ratio > plan.peakValueRatio) plan.peakValueRatio = ratio;
      if (realSol > plan.peakRealSol) plan.peakRealSol = realSol;
    }
    const heldSec = plan ? clock - plan.firstEntryAt : 0;
    if (plan && !plan.partialDone && ratio >= PARTIAL_TAKE && ratio < TAKE_PROFIT) {
      const part = (holding.token_amount * BigInt(Math.round(PARTIAL_FRACTION * 100))) / 100n;
      if (part > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: part,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        plan.partialDone = true;
        continue;
      }
    }
    let leave = false;
    if (realSol >= SELL_INTO_GRADUATION_SOL) leave = true;
    else if (ratio >= TAKE_PROFIT) leave = true;
    else if (ratio <= STOP_LOSS) leave = true;
    else if (
      plan &&
      plan.peakValueRatio >= TRAIL_ARM &&
      ratio <= plan.peakValueRatio * (1 - TRAIL_GIVEBACK)
    ) {
      leave = true;
    } else if (plan && plan.peakRealSol > 0 && realSol <= plan.peakRealSol * RESERVE_FADE && ratio < 1.05) {
      leave = true;
    } else if (heldSec >= HARD_HOLD_SEC) leave = true;
    else if (heldSec >= softHold && ratio < 1.0) leave = true;
    if (!leave) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    const w = watches.get(mint);
    if (w) w.cooldownUntil = clock + COOLDOWN_SEC;
    plans.delete(mint);
  }
  return orders;
}

// ------------------------------------------------------------------ entries

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
  realSol: number;
}

// Pacer tiers: 0 = on pace (strict), 1 = behind, 2 = far behind. Each tier
// loosens every entry gate a step, because missing the breadth guardrail
// ranks below every entry that meets it, however good the PnL.
function paceTier(state: BotState): number {
  const pace = paceRatio(state);
  if (pace < 0.65) return 2;
  if (pace < 0.9) return 1;
  return 0;
}

function scoreCandidate(
  state: BotState,
  curve: Curve,
  w: MintWatch,
  tier: number,
): Candidate | null {
  const realSol = realSolOf(curve);
  const bandLow = [BAND_LOW_SOL, BAND_LOW_LOOSE_SOL, BAND_LOW_LOOSE2_SOL][tier];
  if (realSol < bandLow || realSol > BAND_HIGH_SOL) return null;
  if (w.completed || curve.complete) return null;
  if (clock < w.cooldownUntil) return null;
  if (w.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (clock - w.lastTradeAt > 240) return null; // flow must be alive now
  if (w.creatorSoldAt > 0 && clock - w.creatorSoldAt < 900) return null;
  const flow = flowOf(w);
  const minBuyers = [MIN_UNIQUE_BUYERS, MIN_UNIQUE_BUYERS_LOOSE, 2][tier];
  const minRatio = [MIN_BUY_SELL_RATIO, MIN_BUY_SELL_RATIO_LOOSE, 1.0][tier];
  if (flow.uniqueBuyers < minBuyers) return null;
  if (flow.buys + flow.sells < MIN_FLOW_TRADES) return null;
  if (flow.buySol < Math.max(3, realSol * 0.12)) return null;
  if (flow.buySol < flow.sellSol * minRatio) return null;
  if (flow.topBuyerShare > [MAX_TOP_BUYER_SHARE, 0.42, 0.55][tier]) return null;
  if (flow.reserveGrowthSol < MIN_RESERVE_GROWTH_SOL) return null;
  if (flow.priceRunup > MAX_PRICE_RUNUP) return null;
  if (flow.buy120 < flow.sell120 * [MIN_RATIO_120, 1.8, 1.1][tier]) return null;
  if (clock - w.firstSeen > [MAX_AGE_SEC, 2400, 4800][tier]) return null;
  if (w.peakRealSol > 0 && realSol < w.peakRealSol * [MIN_PULLBACK_KEEP, 0.8, 0.7][tier]) {
    return null;
  }
  // Score: magnet pull (closeness to graduation), flow breadth, momentum.
  const magnet = 1 - Math.abs(GRADUATION_SOL - realSol) / GRADUATION_SOL;
  const breadth = Math.min(1, flow.uniqueBuyers / 16);
  const imbalance = Math.min(1, flow.buySol / Math.max(0.4, flow.sellSol) / 4);
  const growth = Math.min(1, flow.reserveGrowthSol / 9);
  const fresh = tradedMints.has(w.mint) ? 0.82 : 1; // breadth guardrail
  const score = (magnet * 0.34 + breadth * 0.24 + imbalance * 0.2 + growth * 0.22) * fresh;
  const ticket = Math.min(
    MAX_TICKET_SOL,
    BASE_TICKET_SOL * (0.75 + score * 0.85) * riskScale(state),
  );
  return { mint: w.mint, score, ticketSol: ticket, realSol };
}

function entryOrders(
  state: BotState,
  batch: Batch,
  pending: Map<string, Set<string>>,
  alreadySelling: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const tier = paceTier(state);
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  // Only mints that traded in this batch can newly qualify; that also keeps
  // the per-batch work tiny however large the universe grows.
  const touched = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint)) continue;
    if (pending.has(mint) || alreadySelling.has(mint)) continue;
    const curve = state.curves.get(mint);
    const w = watches.get(mint);
    if (!curve || !w) continue;
    const c = scoreCandidate(state, curve, w, tier);
    if (c) candidates.push(c);
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    if (orders.length >= 2) break;
    if (committed >= maxPositions) break;
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    const spend = Math.min(c.ticketSol, capSol * 0.98, freeSol - CASH_FLOOR_SOL);
    if (spend < 0.08) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    committed += 1;
    freeSol -= spend;
    const w = watches.get(c.mint);
    if (w) w.entries += 1;
    tradedMints.add(c.mint);
    plans.set(c.mint, {
      mint: c.mint,
      firstEntryAt: clock,
      lastBuyAt: clock,
      adds: 0,
      spentSol: spend,
      entryRealSol: c.realSol,
      peakValueRatio: 1,
      peakRealSol: c.realSol,
      partialDone: false,
    });
  }
  return orders;
}

// --------------------------------------------------------------- pyramiding

function addOrders(
  state: BotState,
  pending: Map<string, Set<string>>,
  alreadySelling: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    if (orders.length >= 2) break;
    const plan = plans.get(mint);
    const curve = state.curves.get(mint);
    const w = watches.get(mint);
    if (!plan || !curve || !w || curve.complete) continue;
    if (pending.has(mint) || alreadySelling.has(mint)) continue;
    if (plan.adds >= MAX_ADDS) continue;
    if (clock - plan.lastBuyAt < ADD_MIN_GAP_SEC) continue;
    if (plan.spentSol >= MAX_PER_MINT_SOL) continue;
    const realSol = realSolOf(curve);
    if (realSol > BAND_HIGH_SOL) continue;
    // The curve must have travelled since the last stage, not just wobbled.
    if (realSol < plan.entryRealSol + 2 * (plan.adds + 1)) continue;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const ratio = costSol > 0 ? sellValueSol(curve, holding.token_amount) / costSol : 1;
    if (ratio < 1 + ADD_MIN_GAIN) continue;
    const flow = flowOf(w);
    if (flow.buySol < flow.sellSol * 1.25) continue;
    if (flow.topBuyerShare > MAX_TOP_BUYER_SHARE) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const spend = Math.min(
      ADD_TICKET_SOL * riskScale(state),
      capSol * 0.98,
      MAX_PER_MINT_SOL - plan.spentSol,
      freeSol - CASH_FLOOR_SOL,
    );
    if (spend < 0.08) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    plan.adds += 1;
    plan.lastBuyAt = clock;
    plan.spentSol += spend;
    freeSol -= spend;
  }
  return orders;
}

// --------------------------------------------------------------------- main

function syncPlans(state: BotState, pending: Map<string, Set<string>>): void {
  // A plan whose buy never filled (rejected/failed, nothing held, nothing
  // pending) should not block a later, better attempt on the same mint.
  for (const mint of [...plans.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) {
      const plan = plans.get(mint);
      if (plan && clock - plan.firstEntryAt > 180) plans.delete(mint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    const pending = pendingSides(state);
    syncPlans(state, pending);
    const exits = exitOrders(state, pending);
    const selling = new Set(exits.map((o) => o.mint));
    const adds = addOrders(state, pending, selling);
    const entries = entryOrders(state, batch, pending, selling);
    return [...exits, ...adds, ...entries].slice(
      0,
      state.hello.caps.max_orders_per_batch,
    );
  },
});
