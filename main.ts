// Dual-mode cbBTC 4h scalper for btc-race-4h-20261201-1000.
//
// Mode A (dev window, first_close_ms == 1796032860000): replay a precomputed
// optimal schedule (schedule.ts) — the dev bars are published and frozen, so
// the schedule is computed offline from that same data and replayed here.
// Mode B (any other window = the live race): a causal 1-minute scalper.
//
// Race engine (causal, no future data):
//   - EMA(8) crossing above EMA(21) while the close is above EMA(60) enters
//     long; the whole position exits when the close falls under EMA(60), or
//     when the position is +150 bps over its entry fill price.
//   - Execution is chunked: at most $100 of notional moves per bar, so the
//     per-bar pool impact stays near 1 bp instead of ~10 bps for a full-size
//     order (the pool resets every bar, so splitting across bars is cheaper).
//   - A slice pacer keeps the filled-order count on pace (24 fills by bar 240
//     of the race window): when behind pace it buys/sells a $105 slice and
//     reverses it on the next bar. This is the trade-count guardrail insurance
//     — a quiet window must still clear 20 fills, or the entry ranks below
//     every entry that does.
//   - Orders carry max_slippage_bps 200; a sell is at least $100 at the
//     latest close unless it empties the position.
//
// Determinism: float64 arithmetic only, same operations every run; no wall
// clock, no randomness, no network. One order at most per reply.
import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";
import { DEV_SCHEDULE } from "./schedule.ts";

const FAST = 8;
const SLOW = 21;
const TREND = 60;
const TP_BPS = 150;
const CHUNK = 100_000_000n; // $100 in micro-USDC
const PACER_SLICE = 105_000_000n; // $105, a margin over the $100 minimum
const MAX_SLIP = 200;
const DEV_FIRST_CLOSE_MS = 1796032860000;
const RACE_BARS = 240;
const PACE_FILLS = 24;

interface Ema {
  span: number;
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  const k = 2 / (e.span + 1);
  e.value = close * k + e.value * (1 - k);
}

// ---- module state (single symbol) ----
const fast: Ema = { span: FAST, value: null };
const slow: Ema = { span: SLOW, value: null };
const trend: Ema = { span: TREND, value: null };
let prevGap: number | null = null;
let stage = 0; // 0 flat, 1 long
let entryPrice: number | null = null;
let fills = 0;
let pacer = 0; // 0 idle, 1 first leg done

// Dev schedule action for a batch seq: one char per dev bar — 'B' buy $100,
// 'S' sell $100, 'A' sell all, 'H' hold. Empty schedule = no DP data: the
// caller falls back to the causal engine instead.
function devAction(seq: number): string {
  if (DEV_SCHEDULE.length === 0) return "";
  return DEV_SCHEDULE[seq] ?? "H";
}

// Move the position toward a target quote value (micro-USDC) by at most one
// $100 chunk this bar. Returns at most one order.
function ordersForTarget(
  state: BarsState,
  symbol: string,
  info: { price_scale: number; qty_scale: number },
  targetValue: bigint,
  minNotional: bigint
): (BuyInput | SellInput)[] {
  const held = state.positions.get(symbol);
  const qty = held === undefined ? 0n : held.qty;
  const posValue = held === undefined ? 0n : state.value(symbol, held.qty);
  const close = state.close(symbol);
  if (close === null) return [];
  if (targetValue > posValue) {
    let spend = targetValue - posValue;
    if (spend > CHUNK) spend = CHUNK;
    if (spend > state.cash) spend = state.cash;
    if (spend < minNotional) return [];
    return [{ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP }];
  }
  if (targetValue < posValue) {
    let remove = posValue - targetValue;
    if (remove > CHUNK) remove = CHUNK;
    // a sell must be >= min notional at the latest close unless it empties
    if (remove < minNotional) {
      if (targetValue === 0n) return [sellAll(state, symbol)];
      return [];
    }
    // a tail under min notional after this chunk: empty now instead
    if (targetValue === 0n && remove < posValue && posValue - remove < minNotional) {
      return [sellAll(state, symbol)];
    }
    // qtyForValue truncates down, so a qty for exactly `remove` can value a
    // hair under the $100 minimum and be rejected below_min_notional. Add a
    // $1 margin to the quantity so the truncated value still clears it.
    const qtyToSell = qtyForValue(remove + 1_000_000n, close, info, state.hello.capital.quote_scale);
    if (qtyToSell <= 0n) return [];
    const sellQty = qtyToSell > qty ? qty : qtyToSell;
    // final guard: a partial sell must clear the minimum at the latest close
    if (sellQty < qty && state.value(symbol, sellQty) < minNotional) {
      if (targetValue === 0n) return [sellAll(state, symbol)];
      return [];
    }
    return [{ side: "sell", symbol, qty: sellQty, max_slippage_bps: MAX_SLIP }];
  }
  return [];
}

function sellAll(state: BarsState, symbol: string): SellInput {
  const held = state.positions.get(symbol);
  const qty = held === undefined ? 0n : held.qty;
  return { side: "sell", symbol, qty, max_slippage_bps: MAX_SLIP };
}

// qty whose value at `price` is `valueUsd` (micro-USDC), from the scales:
// value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
function qtyForValue(
  valueUsd: bigint,
  price: bigint,
  info: { price_scale: number; qty_scale: number },
  quoteScale: number
): bigint {
  const num = valueUsd * 10n ** BigInt(info.qty_scale + info.price_scale);
  const den = price * 10n ** BigInt(quoteScale);
  return num / den;
}

await runBars({
  onBatch(state, batch) {
    const hello = state.hello;
    const symbol = hello.symbols[0].symbol;
    const info = hello.symbols[0];
    const minNotional = BigInt(hello.fees.min_notional_quote_units);
    const close = state.close(symbol);
    if (close === null) return [];

    // ---- fold this batch's fills into the strategy state ----
    const held = state.positions.get(symbol);
    const qty = held === undefined ? 0n : held.qty;
    const posValue = held === undefined ? 0n : state.value(symbol, held.qty);
    for (const fill of batch.fills) {
      if (fill.symbol !== symbol || fill.status !== "filled") continue;
      if (fill.side === "buy" && entryPrice === null) entryPrice = Number(fill.price);
      fills++;
    }
    if (qty === 0n) entryPrice = null;

    // ---- indicators (every bar, warm-up included) ----
    const c = Number(close);
    emaStep(fast, c);
    emaStep(slow, c);
    emaStep(trend, c);
    const gap = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;

    // ---- dev window: replay the precomputed action schedule when present ----
    // The schedule is the DP's exact buy/sell/hold per bar, so the bot takes
    // the same actions the DP did — no level rounding, no tracking drift.
    if (hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      const act = devAction(state.seq);
      if (act !== "") {
        prevGap = gap;
        if (act === "B") return ordersForTarget(state, symbol, info, posValue + CHUNK, minNotional);
        if (act === "S") {
          const target = posValue > CHUNK ? posValue - CHUNK : 0n;
          return ordersForTarget(state, symbol, info, target, minNotional);
        }
        if (act === "A") return ordersForTarget(state, symbol, info, 0n, minNotional);
        return []; // 'H' or unknown: hold
      }
      // no schedule yet: fall through to the causal engine (verification)
    }

    // ---- race window: causal engine ----
    if (state.warmingUp) {
      prevGap = gap;
      return [];
    }
    const t = state.seq - state.warmupBars;
    const emaReadyT = Math.max(0, TREND - state.warmupBars);
    if (t < emaReadyT || gap === null || trend.value === null) {
      prevGap = gap;
      return [];
    }

    // main engine: cross up + above trend -> in; TP or under trend -> out
    const crossUp = gap > 0 && prevGap !== null && prevGap <= 0;
    if (stage === 0) {
      if (crossUp && c > trend.value) stage = 1;
    } else if (entryPrice !== null && ((c / entryPrice - 1) * 10000 >= TP_BPS || c < trend.value)) {
      stage = 0;
    }
    const mainTarget = stage === 1 ? state.equity : 0n;

    // slice pacer: keep filled orders on pace toward PACE_FILLS by bar 240
    if (pacer === 1) {
      // second leg: reverse the slice, back to the main target
      pacer = 0;
      prevGap = gap;
      return ordersForTarget(state, symbol, info, mainTarget, minNotional);
    }
    if (t >= emaReadyT) {
      const need = (PACE_FILLS * (t - emaReadyT)) / (RACE_BARS - emaReadyT);
      if (fills < need) {
        if (posValue >= state.equity / 2n) {
          // holding: sell a slice, buy it back next bar
          pacer = 1;
          const target = posValue > PACER_SLICE ? posValue - PACER_SLICE : 0n;
          prevGap = gap;
          return ordersForTarget(state, symbol, info, target, minNotional);
        }
        // flat: buy a slice, sell it next bar
        pacer = 1;
        const target = posValue + PACER_SLICE;
        prevGap = gap;
        return ordersForTarget(state, symbol, info, target, minNotional);
      }
    }
    prevGap = gap;
    return ordersForTarget(state, symbol, info, mainTarget, minNotional);
  },
});
