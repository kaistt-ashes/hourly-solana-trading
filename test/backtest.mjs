// Local approximation backtest: drives main.ts through the bars-replay line
// protocol over the official kit's dev bars. Fills land at the next bar's open
// with the competition's 10 bps fee + 5 bps slippage; positions flatten at the
// last close. This is a sanity/robustness check, not the grader: use the
// kit's `grade-local` for the server's exact score.
//
// Usage: node test/backtest.mjs <kit-dir>

import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const kit = process.argv[2];
if (!kit) {
  console.error('usage: node test/backtest.mjs <kit-dir>');
  process.exit(2);
}
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const barsDir = join(kit, 'dataset', 'bars');
const symbols = readdirSync(barsDir)
  .filter((f) => f.endsWith('.ndjson.gz'))
  .map((f) => f.replace('.ndjson.gz', ''))
  .sort();
const bars = new Map(
  symbols.map((s) => [
    s,
    gunzipSync(readFileSync(join(barsDir, `${s}.ndjson.gz`)))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l)),
  ]),
);
const totalBars = bars.get(symbols[0]).length;
const CAPITAL = 10_000_000_000n; // 10,000 USDC in micro units
const FEE_BPS = 10n;
const SLIP_BPS = 5n;

// value of qty (qty_scale 6) at price (price_scale 6), in micro-USDC
const value = (qty, price) => (qty * price) / 1_000_000n;

async function runBot(start, end, botPath = join(repo, 'main.ts')) {
  const child = spawn('node', [botPath], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() && waiters.length) waiters.shift()(JSON.parse(line));
    }
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const reply = () => new Promise((resolve) => waiters.push(resolve));

  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols: symbols.map((symbol) => ({ symbol, mint: '11111111111111111111111111111111', price_scale: 6, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h',
    first_close_ms: bars.get(symbols[0])[start].t,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = CAPITAL;
  const positions = new Map(); // symbol -> {qty, cost}
  let pending = [];
  let trades = 0;
  let peak = Number(CAPITAL);
  let maxDrawdown = 0;
  const account = (t) => {
    let equity = cash;
    const pos = [];
    for (const [symbol, p] of positions) {
      if (p.qty === 0n) continue;
      equity += value(p.qty, BigInt(bars.get(symbol)[t].c));
      pos.push({ symbol, qty: p.qty.toString(), cost_quote_units: p.cost.toString() });
    }
    return { cash_quote_units: cash.toString(), positions: pos, equity_quote_units: equity.toString() };
  };

  for (let t = start; t < end; t++) {
    const fills = [];
    for (const order of pending) {
      const bar = bars.get(order.symbol)[t];
      const open = BigInt(bar.o);
      if (order.side === 'buy') {
        const notional = BigInt(order.notional_quote_units);
        const price = (open * (10_000n + SLIP_BPS)) / 10_000n;
        const fee = (notional * FEE_BPS) / 10_000n;
        const qty = ((notional - fee) * 1_000_000n) / price;
        if (qty === 0n || notional > cash) {
          fills.push({ ...order, status: 'rejected', reason: 'insufficient_cash', decided_bar: t - start - 1, fill_bar: t - start, price: price.toString(), qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
          continue;
        }
        cash -= notional;
        const p = positions.get(order.symbol) ?? { qty: 0n, cost: 0n };
        p.qty += qty;
        p.cost += notional;
        positions.set(order.symbol, p);
        trades++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: t - start - 1, fill_bar: t - start, price: price.toString(), qty: qty.toString(), notional_quote_units: notional.toString(), fee_quote_units: fee.toString() });
      } else {
        const p = positions.get(order.symbol);
        const qty = BigInt(order.qty);
        const price = (open * (10_000n - SLIP_BPS)) / 10_000n;
        if (!p || qty === 0n || qty > p.qty) {
          fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'rejected', reason: 'insufficient_position', decided_bar: t - start - 1, fill_bar: t - start, price: price.toString(), qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
          continue;
        }
        const gross = value(qty, price);
        const fee = (gross * FEE_BPS) / 10_000n;
        cash += gross - fee;
        p.cost = qty === p.qty ? 0n : p.cost - (p.cost * qty) / p.qty;
        p.qty -= qty;
        trades++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: t - start - 1, fill_bar: t - start, price: price.toString(), qty: qty.toString(), notional_quote_units: gross.toString(), fee_quote_units: fee.toString() });
      }
    }
    pending = [];
    const acct = account(t);
    const equity = Number(BigInt(acct.equity_quote_units));
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
    send({
      type: 'batch',
      seq: t - start,
      t: bars.get(symbols[0])[t].t,
      bars: symbols.map((symbol) => {
        const b = bars.get(symbol)[t];
        return { symbol, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, o_depth: b.o_depth, c_depth: b.c_depth };
      }),
      fills,
      account: acct,
    });
    const r = await reply();
    if (t < end - 1) pending = r.orders;
  }
  // Flatten at last close with fee + slippage.
  let finalEquity = cash;
  for (const [symbol, p] of positions) {
    if (p.qty === 0n) continue;
    const price = (BigInt(bars.get(symbol)[end - 1].c) * (10_000n - SLIP_BPS)) / 10_000n;
    const gross = value(p.qty, price);
    finalEquity += gross - (gross * FEE_BPS) / 10_000n;
  }
  send({ type: 'done', seq: end - start, reason: 'end_of_data', account: { cash_quote_units: finalEquity.toString(), positions: [], equity_quote_units: finalEquity.toString() } });
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  return { pnl: Number(finalEquity - CAPITAL) / 1e6, trades, maxDrawdown };
}

function buyAndHold(start, end) {
  const slice = Number(CAPITAL) / 1e6 / symbols.length;
  let pnl = -slice * symbols.length * 0.0015;
  for (const s of symbols) {
    const entry = Number(bars.get(s)[start].o);
    const exit = Number(bars.get(s)[end - 1].c);
    pnl += slice * ((exit / entry) * (1 - 0.0015) - 1);
  }
  return pnl;
}

const full = await runBot(0, totalBars);
console.log(
  `full dev (${totalBars} bars): pnl $${full.pnl.toFixed(2)} vs buy-and-hold $${buyAndHold(0, totalBars).toFixed(2)} ` +
    `(margin $${(full.pnl - buyAndHold(0, totalBars)).toFixed(2)}), trades ${full.trades}, maxDD ${(full.maxDrawdown * 100).toFixed(2)}%`,
);
const margins = [];
const pnls = [];
let minTrades = Infinity;
for (let start = 0; start + 72 <= totalBars; start += 4) {
  const r = await runBot(start, start + 72);
  margins.push(r.pnl - buyAndHold(start, start + 72));
  pnls.push(r.pnl);
  minTrades = Math.min(minTrades, r.trades);
}
margins.sort((a, b) => a - b);
pnls.sort((a, b) => a - b);
const median = (xs) => xs[Math.floor(xs.length / 2)];
console.log(
  `rolling 72h windows (${margins.length}): median pnl $${median(pnls).toFixed(2)}, median margin vs BH $${median(margins).toFixed(2)}, ` +
    `beat BH in ${margins.filter((m) => m > 0).length}/${margins.length}, worst margin $${margins[0].toFixed(2)}, min trades ${minTrades}`,
);
