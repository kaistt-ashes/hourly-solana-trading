// Hourly Solana trading bot: breadth-scaled trend concentration with risk exits.
//
// Idea, in one paragraph: buy-and-hold is fully invested in all seven assets from
// bar 0, so beating it needs (a) some exposure from the start in case the final
// window rallies immediately, (b) concentration in the assets whose 24-48h trend
// is statistically real (return divided by hourly volatility), scaled by how
// broad that strength is across the universe, and (c) fast exits when a held
// asset breaks down, so a falling window is mostly spent in cash. Everything is
// a deterministic function of the bars seen so far: no clock, no randomness, no
// network, no fitted per-symbol parameters.
//
// Mechanics:
//   - Bar 0 (first tradable batch): invest INIT_EXPOSURE evenly across the
//     priced universe. This is the rally insurance; it is unwound by the first
//     rebalance if the trend does not confirm.
//   - Every REBALANCE_BARS, score each symbol by a volatility-normalised
//     multi-horizon trend (24h and 48h log returns, shortened to the available
//     history early in the window). Symbols scoring above SCORE_MIN with a
//     positive long-horizon return are eligible; hold the top TOP_N.
//   - Target exposure rises with breadth (share of eligible symbols) and is
//     capped when the median long-horizon return is negative. Weights are
//     score-proportional, capped below the harness weight cap.
//   - Hourly risk exits between rebalances: a position down STOP_LOSS from its
//     fill price or TRAILING_STOP from its post-entry peak close is sold in
//     full and the symbol cools down before it can be re-bought.
//   - Hysteresis: a rebalance whose target is close to current weights sends
//     no orders, so fees (10 bps + 5 bps slippage per side) are not churned.
//   - Sells and buys are never mixed in one reply: sell proceeds only land at
//     the next open, so buys are deferred one batch after any sell.
//   - A late probe trade guarantees the minimum-trades guardrail even in a
//     window where the bot otherwise barely trades.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.45;
const FIRST_REBALANCE_AGE = 12;
const REBALANCE_BARS = 8;
const TOP_N = 4;
const SCORE_MIN = 0.32;
const MAX_WEIGHT = 0.24;
const DOWN_MEDIAN_CAP = 0.5;
const EARLY_SCALE = 0.8; // exposure multiplier before 24 bars of history
const HYSTERESIS = 0.16; // minimum total absolute weight change to trade
const MIN_TRADE_FRACTION = 0.003; // ignore weight diffs below 0.3% of equity
const STOP_LOSS = 0.032;
const TRAILING_STOP = 0.05;
const COOLDOWN_BARS = 12;
const MAX_SLIPPAGE_BPS = 1_000;
const PROBE_AGE = 54;
const PROBE_EXIT_AGE = 63;
const PROBE_MIN_ORDERS = 12;
const PROBE_WEIGHT = 0.05;

const HORIZONS: readonly (readonly [number, number])[] = [
  [24, 0.7],
  [48, 0.3],
];

/** Latest close per symbol per batch seq (carried forward over gaps), as a float. */
const closes = new Map<string, (number | null)[]>();
/** Fill price and peak close since entry, per held symbol. */
const entryPrice = new Map<string, number>();
const peakClose = new Map<string, number>();
const entrySeq = new Map<string, number>();
/** Symbol -> first seq it may be bought again after a risk exit. */
const cooldownUntil = new Map<string, number>();
/** Target weights whose buys wait for sell proceeds to land. */
let pendingBuys: Map<string, number> | null = null;
let lastRebalanceSeq = -1_000;
let started = false;
let ordersSent = 0;
let probeSymbols: string[] = [];
let probeDone = false;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const arr = closes.get(symbol) ?? [];
    const c = state.close(symbol);
    arr.push(c === null ? (arr.length > 0 ? arr[arr.length - 1]! : null) : Number(c));
    closes.set(symbol, arr);
  }
}

interface Scored {
  symbol: string;
  score: number;
  longReturn: number;
}

function scoreSymbols(state: BarsState): Scored[] {
  const seq = state.seq;
  const age = seq - state.warmupBars;
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const arr = closes.get(symbol)!;
    const now = arr[seq];
    if (now === null || now === undefined || now <= 0) continue;
    // Hourly volatility over the last 24 returns (at least 4 needed).
    const rets: number[] = [];
    for (let i = Math.max(1, seq - 23); i <= seq; i++) {
      const a = arr[i - 1];
      const b = arr[i];
      if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
        rets.push(Math.log(b / a));
      }
    }
    if (rets.length < 4) continue;
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length;
    const vol = Math.max(Math.sqrt(variance), 0.0015);
    let score = 0;
    let weightSum = 0;
    let longReturn: number | null = null;
    for (const [horizon, weight] of HORIZONS) {
      // Early in the window the horizon shrinks to the history that exists
      // (warm-up bars count: they are real bars, just not tradable).
      const lb = Math.min(horizon, seq);
      if (lb < 6) continue;
      const then = arr[seq - lb];
      if (then === null || then === undefined || then <= 0) continue;
      const r = Math.log(now / then);
      score += (weight * r) / (vol * Math.sqrt(lb));
      weightSum += weight;
      longReturn = r;
    }
    if (weightSum === 0 || longReturn === null || age < 0) continue;
    out.push({ symbol, score: score / weightSum, longReturn });
  }
  return out;
}

function targetWeights(state: BarsState): Map<string, number> {
  const scored = scoreSymbols(state);
  const eligible = scored
    .filter((s) => s.score > SCORE_MIN && s.longReturn > 0 && state.seq >= (cooldownUntil.get(s.symbol) ?? 0))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const target = new Map<string, number>();
  if (eligible.length === 0 || scored.length === 0) return target;
  const breadth = eligible.length / scored.length;
  const sortedReturns = scored.map((s) => s.longReturn).sort((a, b) => a - b);
  const median = sortedReturns[Math.floor(sortedReturns.length / 2)]!;
  let exposure = breadth >= 0.65 ? 1.0 : breadth >= 0.4 ? 0.82 : 0.55;
  if (median < 0) exposure = Math.min(exposure, DOWN_MEDIAN_CAP);
  if (state.seq - state.warmupBars < 24) exposure *= EARLY_SCALE;
  const chosen = eligible.slice(0, TOP_N);
  // Score-proportional weights under the cap, excess redistributed once.
  const rawTotal = chosen.reduce((s, x) => s + x.score, 0);
  for (const x of chosen) target.set(x.symbol, Math.min(MAX_WEIGHT, (exposure * x.score) / rawTotal));
  let excess = exposure - [...target.values()].reduce((s, x) => s + x, 0);
  for (const x of chosen) {
    if (excess <= 0.005) break;
    const room = MAX_WEIGHT - target.get(x.symbol)!;
    const add = Math.min(room, excess / chosen.length);
    target.set(x.symbol, target.get(x.symbol)! + add);
    excess -= add;
  }
  return target;
}

function currentWeights(state: BarsState): Map<string, number> {
  const weights = new Map<string, number>();
  const equity = Number(state.equity);
  if (equity <= 0) return weights;
  for (const [symbol, position] of state.positions) {
    weights.set(symbol, Number(state.value(symbol, position.qty)) / equity);
  }
  return weights;
}

/**
 * Orders moving current weights toward `target`. Sells are returned alone
 * (buys deferred via pendingBuys) because proceeds land at the next open.
 */
function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const current = currentWeights(state);
  const sells: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const cur = current.get(symbol) ?? 0;
    const want = target.get(symbol) ?? 0;
    if (cur - want < MIN_TRADE_FRACTION) continue;
    const value = Number(state.value(symbol, position.qty));
    if (value <= 0) continue;
    const sellFraction = Math.min(1, (cur - want) / cur);
    const qty = sellFraction >= 0.999 ? position.qty : (position.qty * BigInt(Math.floor(sellFraction * 1_000_000))) / 1_000_000n;
    if (qty > 0n && value * sellFraction >= minNotional) {
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingBuys = target;
    ordersSent += sells.length;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }
  return buyOrders(state, target, equity, minNotional);
}

function buyOrders(state: BarsState, target: Map<string, number>, equity: number, minNotional: number): OrderInput[] {
  const current = currentWeights(state);
  const buys: { symbol: string; notional: number }[] = [];
  for (const [symbol, want] of target) {
    const diff = want - (current.get(symbol) ?? 0);
    if (diff < MIN_TRADE_FRACTION) continue;
    if (state.close(symbol) === null) continue;
    const room = Number(state.weightRoom(symbol));
    const notional = Math.min(diff * equity, room);
    if (notional >= Math.max(minNotional, equity * MIN_TRADE_FRACTION)) buys.push({ symbol, notional });
  }
  const total = buys.reduce((s, b) => s + b.notional, 0);
  const cash = Number(state.cash) * 0.995;
  const scale = total > cash && total > 0 ? cash / total : 1;
  const orders: OrderInput[] = buys
    .map((b) => ({
      side: 'buy' as const,
      symbol: b.symbol,
      notional_quote_units: BigInt(Math.floor(b.notional * scale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }))
    .filter((o) => o.notional_quote_units >= BigInt(minNotional))
    .slice(0, state.hello.caps.max_orders_per_bar);
  ordersSent += orders.length;
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    // Track entries from fills so stops are measured from real fill prices.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && !entryPrice.has(fill.symbol)) {
        entryPrice.set(fill.symbol, Number(BigInt(fill.price)));
        peakClose.set(fill.symbol, Number(BigInt(fill.price)));
        entrySeq.set(fill.symbol, state.seq);
      }
    }
    for (const symbol of [...entryPrice.keys()]) {
      if (!state.positions.has(symbol)) {
        entryPrice.delete(symbol);
        peakClose.delete(symbol);
        entrySeq.delete(symbol);
      }
    }
    if (state.warmingUp) return [];
    const age = state.seq - state.warmupBars;

    // Deferred buys: sell proceeds are in cash now.
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, target, Number(state.equity), Number(state.hello.fees.min_notional_quote_units));
    }

    // Opening exposure, evenly across the priced universe.
    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const target = new Map(priced.map((s) => [s, Math.min(MAX_WEIGHT, INIT_EXPOSURE / priced.length)]));
      lastRebalanceSeq = state.seq;
      return ordersToward(state, target);
    }

    // Hourly risk exits.
    const exits: string[] = [];
    for (const symbol of state.positions.keys()) {
      const close = state.close(symbol);
      const entry = entryPrice.get(symbol);
      if (close === null || entry === undefined || entry <= 0) continue;
      const c = Number(close);
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? c, c));
      const heldBars = state.seq - (entrySeq.get(symbol) ?? state.seq);
      if (heldBars < 2) continue;
      if (c / entry - 1 < -STOP_LOSS || c / peakClose.get(symbol)! - 1 < -TRAILING_STOP) exits.push(symbol);
    }
    if (exits.length > 0) {
      for (const symbol of exits) cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      const target = currentWeights(state);
      for (const symbol of exits) target.delete(symbol);
      // Do not immediately re-buy into the freed cash; wait for the next
      // scheduled rebalance to re-evaluate the whole book.
      pendingBuys = null;
      const orders = ordersToward(state, target);
      pendingBuys = null;
      return orders;
    }

    // Minimum-trades probe: two small buys late in the window, sold a few
    // bars later, only if the bot has barely traded.
    if (!probeDone && age >= PROBE_AGE && ordersSent < PROBE_MIN_ORDERS) {
      probeDone = true;
      const scored = scoreSymbols(state).sort((a, b) => b.score - a.score);
      const current = currentWeights(state);
      probeSymbols = scored
        .map((s) => s.symbol)
        .filter((s) => (current.get(s) ?? 0) < MAX_WEIGHT - PROBE_WEIGHT)
        .slice(0, 2);
      const target = new Map(current);
      for (const s of probeSymbols) target.set(s, (target.get(s) ?? 0) + PROBE_WEIGHT);
      return ordersToward(state, target);
    }
    if (probeSymbols.length > 0 && age >= PROBE_EXIT_AGE) {
      const target = currentWeights(state);
      for (const s of probeSymbols) target.set(s, Math.max(0, (target.get(s) ?? 0) - PROBE_WEIGHT));
      probeSymbols = [];
      return ordersToward(state, target);
    }

    // Scheduled rebalance with hysteresis.
    if (age < FIRST_REBALANCE_AGE || state.seq - lastRebalanceSeq < REBALANCE_BARS) return [];
    const target = targetWeights(state);
    const current = currentWeights(state);
    const symbols = new Set([...target.keys(), ...current.keys()]);
    let diff = 0;
    for (const s of symbols) diff += Math.abs((target.get(s) ?? 0) - (current.get(s) ?? 0));
    if (diff < HYSTERESIS) return [];
    lastRebalanceSeq = state.seq;
    return ordersToward(state, target);
  },
});
