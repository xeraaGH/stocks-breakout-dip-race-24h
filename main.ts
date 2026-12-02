// Breakout rider + dip-ladder accumulator for the four xStocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Two sleeves, one owner per symbol, both causal (decisions use only closes already seen):
//
//   Sleeve 1 — 240-bar breakout rider (the money sleeve). A symbol breaks out when its close
//   tops the high of the previous 240 one-minute bars by 0.1%; the bot buys half its equity
//   and rides the move until the trailing stop (2% off the peak), the 60-bar return turning
//   negative (-0.2%) or a 2% hard stop says otherwise. On the dev window this caught NVDA's
//   +3.8% four-hour rally and a TSLA leg: the sleeve is what makes the entry, the dip sleeve
//   is what keeps it awake between breakouts.
//
//   Sleeve 2 — dip-ladder accumulator. When a symbol sits 0.8% below its 60-bar high and its
//   last 10 bars have stopped falling, the bot buys 12% of equity; a second rung at -1.2%
//   adds another 12%. It sells at +0.8% over cost, or at -1.0% (stop or trailing peak), then
//   rests 45 bars and re-arms only once the price has climbed back within 0.4% of its high,
//   so a falling knife is never chased down rung by rung.
//
// Everything is exact integer (BigInt) arithmetic on the raw closes, so two runs on the same
// bars give the same orders byte for byte. No clock, no randomness, no network, no files.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Bars of history a breakout needs before it can fire. */
const T1_HI_BARS = 240;
/** Breakout confirmation: close above the 240-bar high by this much (per mille). */
const T1_CONFIRM_PER_MILLE = 1001;
/** Breakout size: half the equity, inside the 50% position cap. */
const T1_SIZE_BPS = 5000;
/** Trailing stop off the peak since entry (percent). */
const T1_TRAIL_PCT = 98;
/** Exit when the 60-bar return falls under this (per mille of -0.2%). */
const T1_EXIT_RET_PER_MILLE = 998;
/** Hard stop under the entry price (percent). */
const T1_STOP_PCT = 98;

/** Dip lookback for the 60-bar high. */
const DIP_HI_BARS = 60;
/** First rung: this far under the 60-bar high (per mille). */
const DIP1_PER_MILLE = 992;
/** Second rung: this far under the 60-bar high (per mille). */
const DIP2_PER_MILLE = 988;
/** One rung's size, as basis points of equity. */
const DIP_SLOT_BPS = 1200;
/** Take profit over cost (per mille). */
const DIP_TAKE_PER_MILLE = 1008;
/** Stop under cost, and trailing stop under the peak since entry (percent). */
const DIP_STOP_PCT = 99;
/** Bars to rest after a dip exit before the sleeve can buy again. */
const DIP_COOLDOWN_BARS = 45;
/** Re-arm only once the price is back within this of its 60-bar high (per mille). */
const DIP_REARM_PER_MILLE = 996;
/** Falling-knife guard: the last 10 bars must not be down more than this (per mille). */
const DIP_GUARD_PER_MILLE = 999;

/** Orders never pay more than this past the close they were decided on. */
const MAX_SLIPPAGE_BPS = 300;
/** A buy smaller than this (USDC) is not worth its round-trip cost. */
const MIN_BUY_QUOTE_UNITS = 10_000_000n; // $10
const BPS = 10_000n;

/** The dip sleeve never holds more than this many symbols at once: two sleeves at two
 * rungs each is 48% of equity, so the breakout rider always finds at least half the
 * equity in cash when its signal fires, even if every symbol dips on the same day. */
const DIP_MAX_SYMBOLS = 2;

/** One symbol's closes, in the order the batches arrived. */
const closes = new Map<string, bigint[]>();
/** Sleeve 1 state per symbol: entry close and peak close since entry. */
const rider = new Map<string, { entry: bigint; peak: bigint }>();
/** Sleeve 2 state per symbol: peak since entry, rest-until bar, armed flag, rungs bought. */
const dip = new Map<string, { peak: bigint; coolUntil: number; armed: boolean; rungs: number }>();

/** The highest of the last `n` closes before index `i` (excluding closes[i]). */
function highBefore(hist: bigint[], i: number, n: number): bigint | null {
  if (i < n) return null;
  let hi = hist[i - n];
  for (let j = i - n + 1; j < i; j++) if (hist[j] > hi) hi = hist[j];
  return hi;
}

/** The highest of the last `n` closes up to and including index `i`. */
function highThrough(hist: bigint[], i: number, n: number): bigint {
  let hi = hist[i];
  for (let j = i - 1; j >= 0 && j > i - n; j--) if (hist[j] > hi) hi = hist[j];
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record every symbol's close, warm-up bars included; send nothing while warming up.
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      if (c === null) continue;
      let hist = closes.get(symbol);
      if (hist === undefined) {
        hist = [];
        closes.set(symbol, hist);
      }
      hist.push(c);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let spent = 0n; // quote units this reply has already committed to buys
    const cashLeft = () => state.cash - spent;

    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol)!;
      const i = hist.length - 1;
      if (i < 0) continue;
      const px = hist[i];
      const held = state.positions.get(symbol);
      const r = rider.get(symbol);
      const d = dip.get(symbol) ?? { peak: 0n, coolUntil: -1, armed: true, rungs: 0 };
      if (dip.get(symbol) === undefined) dip.set(symbol, d);

      // --- Sleeve 1 held: ride it until the trail, the turned trend or the stop. ---
      if (r !== undefined) {
        if (px > r.peak) r.peak = px;
        const ret60 = i >= 60 ? hist[i - 60] : null;
        const trailHit = px * 100n < r.peak * BigInt(T1_TRAIL_PCT);
        const trendTurned = ret60 !== null && px * 1000n < ret60 * BigInt(T1_EXIT_RET_PER_MILLE);
        const stopHit = px * 100n < r.entry * BigInt(T1_STOP_PCT);
        if (trailHit || trendTurned || stopHit) {
          orders.push({ side: 'sell', symbol, qty: held!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          rider.delete(symbol);
        }
        continue;
      }

      // --- Sleeve 2 held: manage the dip position (second rung, then the exits). ---
      if (held !== undefined) {
        if (px > d.peak) d.peak = px;
        const hi60 = highThrough(hist, i, DIP_HI_BARS);
        if (d.rungs < 2 && px * 1000n <= hi60 * BigInt(DIP2_PER_MILLE)) {
          let amt = (state.equity * BigInt(DIP_SLOT_BPS)) / BPS;
          if (amt > cashLeft()) amt = cashLeft();
          if (amt >= MIN_BUY_QUOTE_UNITS) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            spent += amt;
            d.rungs += 1;
          }
        }
        const value = state.value(symbol, held.qty);
        const takeHit = value * 1000n >= held.cost * BigInt(DIP_TAKE_PER_MILLE);
        const stopHit = value * 100n <= held.cost * BigInt(DIP_STOP_PCT);
        const trailHit = px * 100n < d.peak * BigInt(DIP_STOP_PCT);
        if (takeHit || stopHit || trailHit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          d.coolUntil = i + DIP_COOLDOWN_BARS;
          d.armed = false;
          d.rungs = 0;
        }
        continue;
      }

      // --- Nothing held: entries, breakout first, dip second. ---
      const hi240 = highBefore(hist, i, T1_HI_BARS);
      if (hi240 !== null && px * 1000n > hi240 * BigInt(T1_CONFIRM_PER_MILLE)) {
        let amt = (state.equity * BigInt(T1_SIZE_BPS)) / BPS;
        const room = state.weightRoom(symbol);
        if (amt > room) amt = room;
        if (amt > cashLeft()) amt = cashLeft();
        if (amt >= MIN_BUY_QUOTE_UNITS) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          spent += amt;
          rider.set(symbol, { entry: px, peak: px });
          continue;
        }
      }

      if (i >= DIP_HI_BARS + 10) {
        if (i < d.coolUntil) continue;
        const hi60 = highThrough(hist, i, DIP_HI_BARS);
        if (!d.armed) {
          if (px * 1000n >= hi60 * BigInt(DIP_REARM_PER_MILLE)) d.armed = true;
          continue;
        }
        // Cap the sleeve's breadth: leave the breakout rider its cash.
        let dipHeld = 0;
        for (const { symbol: s2 } of state.hello.symbols) {
          if (rider.get(s2) === undefined && state.positions.get(s2) !== undefined) dipHeld++;
        }
        if (dipHeld >= DIP_MAX_SYMBOLS) continue;
        const c10 = hist[i - 10];
        const dipHit = px * 1000n <= hi60 * BigInt(DIP1_PER_MILLE);
        const notFalling = px * 1000n >= c10 * BigInt(DIP_GUARD_PER_MILLE);
        if (dipHit && notFalling) {
          let amt = (state.equity * BigInt(DIP_SLOT_BPS)) / BPS;
          if (amt > cashLeft()) amt = cashLeft();
          if (amt >= MIN_BUY_QUOTE_UNITS) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            spent += amt;
            d.peak = px;
            d.armed = false;
            d.rungs = 1;
          }
        }
      }
    }

    // Sells first, then buys, in universe order; never more than the cap.
    const sells = orders.filter((o): o is SellInput => o.side === 'sell');
    const buys = orders.filter((o): o is BuyInput => o.side === 'buy');
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
