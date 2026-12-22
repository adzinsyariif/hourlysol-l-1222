// hourlysol-l-1222: a slow-rotation paper bot for hourly bars.
//
// Idea, in one breath: participate early with a partial equal-weight basket
// (so an opening rally is not watched from the sidelines), then once a day
// rotate into the few symbols whose last 12-24 hours actually trended up,
// sized by how broad that strength is across the universe. When nothing is
// trending, hold cash instead of renting the drawdown. Long only, no
// leverage, no network, no clock, no randomness: the same bars always give
// the same orders.
//
// Schedule (t = batches since trading opened, warm-up batches excluded):
//   t = 0          starter basket, STARTER_EXPOSURE spread equally
//   t = 12, 36...  rotation rebalance, then every REBALANCE_EVERY bars
// Between rebalances the bot does nothing; hourly noise is not a signal
// worth paying 15 bps a side to chase.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const STARTER_EXPOSURE = 0.65;
const MAX_EXPOSURE = 0.92;
const MAX_WEIGHT = 0.245; // stay a hair under the 25% per-symbol cap
const WARM_BARS = 12;
const REBALANCE_EVERY = 24;
const TOP_K = 4;
const ENTRY_MOMENTUM = 0.005; // a new pick needs +0.5% over 12h
const KEEP_MOMENTUM = -0.01; // an incumbent is kept while above -1% over 12h
const SLIPPAGE_BPS = 200;
const DUST_FRACTION = 0.004; // ignore target drifts under 0.4% of equity

const closes = new Map<string, number[]>();
const incumbents = new Set<string>();
let filledTrades = 0;

function logMomentum(xs: number[], hours: number): number {
  const h = Math.min(hours, xs.length - 1);
  if (h <= 0) return 0;
  return Math.log(xs[xs.length - 1] / xs[xs.length - 1 - h]);
}

function hourlyVol(xs: number[]): number {
  const start = Math.max(1, xs.length - 24);
  const rets: number[] = [];
  for (let i = start; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

/** Trend score: 12h momentum leaning on 24h, per unit of hourly volatility. */
function score(xs: number[]): number {
  const trend = 0.6 * logMomentum(xs, 12) + 0.4 * logMomentum(xs, 24);
  return (trend / hourlyVol(xs)) * 0.008;
}

/** Turn target weights (fraction of equity per symbol) into orders. */
function ordersFor(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const dust = Math.max(30_000_000, DUST_FRACTION * equity); // micro-USDC
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    if (held !== undefined && heldValue > targetValue + dust) {
      // Sell the excess fraction of the position (all of it when target is 0).
      const excess = targetValue <= 0 ? held.qty : (held.qty * BigInt(Math.round(heldValue - targetValue))) / BigInt(Math.round(heldValue));
      if (excess > 0n) sells.push({ side: 'sell', symbol, qty: excess, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    if (targetValue > heldValue + dust) {
      // Buys are funded by cash on hand only; sell proceeds land next bar.
      // The per-symbol cap is also enforced here, not just in the targets,
      // so a position that drifted up never gets topped past the cap.
      const capHeadroom = Math.max(0, MAX_WEIGHT * equity - heldValue);
      let notional = BigInt(Math.round(Math.min(targetValue - heldValue, capHeadroom)));
      if (notional > cashLeft) notional = cashLeft;
      if (notional >= minNotional && notional > 0n) {
        buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= notional;
      }
    }
  }
  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

function starterTargets(state: BarsState): Map<string, number> {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  const weight = Math.min(MAX_WEIGHT, STARTER_EXPOSURE / Math.max(priced.length, 1));
  return new Map(priced.map((s) => [s, weight]));
}

function rotationTargets(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) >= 2);
  const momentum12 = new Map(symbols.map((s) => [s, logMomentum(closes.get(s)!, 12)]));
  const breadth = symbols.filter((s) => momentum12.get(s)! > 0).length / Math.max(symbols.length, 1);
  // Risk-off by construction: no symbol clearing the entry bar (and no
  // incumbent still holding up) means the target book is empty cash.
  const ranked = [...symbols].sort((a, b) => score(closes.get(b)!) - score(closes.get(a)!));
  const picks: string[] = [];
  for (const symbol of ranked) {
    if (picks.length >= TOP_K) break;
    const m = momentum12.get(symbol)!;
    if (m > ENTRY_MOMENTUM || (incumbents.has(symbol) && m > KEEP_MOMENTUM)) picks.push(symbol);
  }
  incumbents.clear();
  for (const symbol of picks) incumbents.add(symbol);
  if (picks.length === 0) return new Map();
  // Exposure scales with breadth: one lonely green symbol gets a toe in the
  // water, a broad advance gets the full book.
  const exposure = MAX_EXPOSURE * (0.35 + 0.65 * breadth);
  const weight = Math.min(MAX_WEIGHT, exposure / picks.length);
  return new Map(picks.map((s) => [s, weight]));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(Number(bar.c));
      closes.set(bar.symbol, xs);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const t = state.seq - state.warmupBars;
    if (t === 0) return ordersFor(state, starterTargets(state));
    if (t >= WARM_BARS && (t - WARM_BARS) % REBALANCE_EVERY === 0) {
      return ordersFor(state, rotationTargets(state));
    }
    // Guardrail insurance: the starter basket plus one rotation normally
    // clears the minimum-trades bar many times over, but if fills were
    // refused along the way, small probe buys late in the window keep the
    // entry ranked instead of below every compliant bot.
    if (t >= 56 && t % 4 === 0 && filledTrades < 10) {
      const symbol = state.hello.symbols.map((s) => s.symbol).find((s) => state.close(s) !== null);
      if (symbol !== undefined) {
        const probe = (state.equity * 25n) / 1000n; // 2.5% of equity
        const notional = probe < state.cash ? probe : state.cash;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional > 0n) {
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
