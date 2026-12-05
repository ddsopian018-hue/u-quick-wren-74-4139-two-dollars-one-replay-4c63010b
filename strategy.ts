// Stabilised dip-buy, 20-mint rotation, bank +2% — pump.fun replay bot.
//
// Idea: pump.fun coins mostly bleed out, but a coin that (a) ran up, (b) pulled back
// 5%+ off a FRESH trailing high, (c) stopped falling and bounced 2%+ off its
// recent low while buyers dominate the last trades, and (d) is still up over its
// 40-trade window (a pullback inside an uptrend, not a dead coin sliding down),
// tends to give back part of the pullback. We buy one small tranche per coin,
// take +15% or stop at -6% on price, and never hold a coin for more than 400 of
// its own trades. Stakes are capped at 0.90% of the coin's real SOL reserves
// (the harness caps buys at 1%, and reserves can slip inside a batch) and at
// 0.15 SOL, so we can only put real size into coins with real buying behind
// them. At most 24 round trips, one per mint, at most 5 open. Once realised +
// marked PnL reaches +2% of the 10 SOL capital we stop opening new positions
// and just manage the exits; and if the first closed trips are already down
// 0.06 SOL the window is hostile, so a circuit breaker stops opening too.
// No clock, no randomness, no I/O: every decision is a pure function of the
// batches, so the two graded runs produce byte-identical action logs.
// No clock, no randomness, no I/O: every decision is a pure function of the
// batches, so the two graded runs produce byte-identical action logs.
//
// Signals are evaluated on EVERY trade as it arrives, not once per batch: a
// stabilised dip often lasts a single trade before the price moves on, and a
// once-per-batch check misses most of them.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Trailing-high window, in the mint's own trades. */
  highWindow: number;
  /** Enter when price is at least this far below the trailing high (fraction). */
  dipMin: number;
  /** Recent-low window, in the mint's own trades. */
  lowWindow: number;
  /** Price must have bounced at least this far off the recent low (fraction). */
  bounceMin: number;
  /** Of the last lowWindow trades at least this share must be buys. */
  minBuyShare: number;
  /** Price must still be at least this far above the oldest price in the window. */
  uptrendMin: number;
  /** The trailing high must have been set within this many of the mint's trades. */
  freshHighTrades: number;
  /** The mint needs at least this many trades before it is tradable. */
  minTrades: number;
  /** The mint needs at least this much real SOL at decision time (lamports). */
  minRealSol: bigint;
  /** Take profit when price reaches entry * (1 + takeProfit). */
  takeProfit: number;
  /** Stop when price falls to entry * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after this many of the mint's own trades held, regardless. */
  maxHoldTrades: number;
  /** Most lamports in one buy (and per position: one tranche only). */
  maxStake: bigint;
  /** Smallest buy worth sending (a round trip must clear 0.01 SOL). */
  minStake: bigint;
  /** Most round trips in the run (guardrail needs 20 distinct mints). */
  maxTrips: number;
  /** Stop opening new positions once equity beats capital by this (lamports). */
  bankTarget: bigint;
  /** Stop opening new positions once this many trips have closed AND the
   * realised PnL on closed trips is at or below this (lamports, negative):
   * a bad-regime circuit breaker — the first trips tell you the window is
   * hostile, so stop paying for more of it. */
  breakerMinTrips: number;
  breakerStopLoss: bigint;
  /** Slippage tolerance on buys and on sells (bps). */
  slippageBps: number;
  /** Stop opening new positions this many slots after the first batch. */
  stopOpenSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 40,
  dipMin: 0.05,
  lowWindow: 10,
  bounceMin: 0.02,
  minBuyShare: 0.8,
  uptrendMin: 0.02,
  freshHighTrades: 15,
  minTrades: 20,
  minRealSol: 2_000_000_000n,
  takeProfit: 0.15,
  stopLoss: 0.06,
  maxHoldTrades: 400,
  maxStake: 150_000_000n,
  minStake: 12_000_000n,
  maxTrips: 24,
  bankTarget: 200_000_000n,
  breakerMinTrips: 8,
  breakerStopLoss: -60_000_000n,
  slippageBps: 300,
  stopOpenSlots: 98_000,
};

const TX_FEE = 105_000n; // base 5,000 + priority 100,000, per order

interface Book {
  prices: number[];
  buys: boolean[];
  idxs: number[];
  n: number;
  hi: number;
  hiIdx: number;
  complete: boolean;
  traded: boolean;
  pendingBuy: boolean;
  pendingPrice: number;
  exiting: boolean;
  entryPrice: number;
  entryIdx: number;
  /** Lamports spent on the open position (buy fill quote, fees included). */
  buyQuote: bigint;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  let firstSlot = -1;
  let trips = 0;
  let banked = false;
  let broken = false;
  let realized = 0n;

  /** Close out a round trip: book its realised PnL and trip the breaker. */
  const closeTrip = (b: Book, sellQuote: bigint): void => {
    const pnl = sellQuote - b.buyQuote - 2n * TX_FEE;
    realized += pnl;
    b.entryPrice = 0;
    b.exiting = false;
    b.buyQuote = 0n;
    if (!b.traded) {
      b.traded = true;
      trips += 1;
    }
    if (!broken && trips >= p.breakerMinTrips && realized <= p.breakerStopLoss) broken = true;
  };

  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        prices: [], buys: [], idxs: [], n: 0, hi: 0, hiIdx: -1,
        complete: false, traded: false, pendingBuy: false, pendingPrice: 0,
        exiting: false, entryPrice: 0, entryIdx: -1, buyQuote: 0n,
      };
      books.set(mint, b);
    }
    return b;
  };

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  /** Marked (net-of-sell-fee) value of a held position, lamports. */
  const markValue = (state: BotState, mint: Pubkey, tokens: bigint): bigint => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0n;
    const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
    const gross = BigInt(Math.floor(Number(tokens) * price));
    const net = (gross * 9875n) / 10_000n;
    return net > TX_FEE ? net - TX_FEE : 0n;
  };

  /** Trailing high over the book's window, and the trade index that set it. */
  const windowHigh = (b: Book): { hi: number; hiIdx: number } => {
    let hi = 0;
    let hiIdx = -1;
    for (let i = 0; i < b.prices.length; i++) {
      if (b.prices[i] >= hi) {
        hi = b.prices[i];
        hiIdx = b.idxs[i];
      }
    }
    return { hi, hiIdx };
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    let buysSent = 0;

    // --- fold fills: open/close our own position records ------------------
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / writeoff): the round trip ends.
        if (f.side === 'sell' && f.status === 'filled' && b.entryPrice > 0) {
          closeTrip(b, BigInt(f.quote_lamports));
        }
        continue;
      }
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          b.pendingBuy = false;
          // decision-time price, not the fill-time price: exits are measured
          // against the price we actually decided on
          b.entryPrice = b.pendingPrice > 0 ? b.pendingPrice : b.prices.length > 0 ? b.prices[b.prices.length - 1] : 0;
          b.entryIdx = b.n;
          b.buyQuote = BigInt(f.quote_lamports);
        } else {
          // rejected or failed: free the mint for another attempt
          b.pendingBuy = false;
        }
      } else if (f.side === 'sell') {
        b.exiting = false;
        if (f.status === 'filled' && b.entryPrice > 0) {
          closeTrip(b, BigInt(f.quote_lamports));
        }
      }
    }

    // --- equity check: bank +2% and stop opening --------------------------
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      equity += markValue(state, mint, pos.token_amount);
    }
    if (!banked && equity - BigInt(state.hello.capital.lamports) >= p.bankTarget) banked = true;

    const stopOpen = banked || broken || trips >= p.maxTrips || slot - firstSlot >= p.stopOpenSlots;

    // --- walk this batch's events trade by trade --------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        book(e.mint);
        continue;
      }
      if (e.event === 'CompleteEvent') {
        book(e.mint).complete = true;
        continue;
      }
      // TradeEvent
      const b = book(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price <= 0) continue;
      b.n += 1;
      b.prices.push(price);
      b.buys.push(e.is_buy);
      b.idxs.push(b.n);
      if (b.prices.length > p.highWindow) {
        b.prices.shift();
        b.buys.shift();
        b.idxs.shift();
      }
      if (price >= b.hi) {
        b.hi = price;
        b.hiIdx = b.n;
      }

      // --- exit first if we hold this mint --------------------------------
      if (b.entryPrice > 0 && !b.exiting) {
        const pos = state.positions.get(e.mint);
        if (pos !== undefined && pos.token_amount > 0n) {
          const move = price / b.entryPrice - 1;
          const stale = b.n - b.entryIdx >= p.maxHoldTrades;
          if (move >= p.takeProfit || move <= -p.stopLoss || stale) {
            orders.push({ side: 'sell', mint: e.mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
            b.exiting = true;
          }
        }
        continue;
      }
      if (b.entryPrice > 0 || b.exiting) continue;

      // --- entry: one tranche on a fresh stabilised dip --------------------
      if (stopOpen) continue;
      if (b.complete || b.traded || b.pendingBuy) continue;
      if (b.n < p.minTrades) continue;
      if (buysSent + state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
      const realSol = BigInt(e.real_quote_reserves);
      if (realSol < p.minRealSol) continue;
      const { hi, hiIdx } = windowHigh(b);
      if (hi <= 0 || price > hi * (1 - p.dipMin)) continue;
      if (b.n - hiIdx > p.freshHighTrades) continue;
      // still up over the window: a pullback, not a slide
      if (price < b.prices[0] * (1 + p.uptrendMin)) continue;
      // bounced off the recent low, buyers dominating the last trades
      const k0 = Math.max(0, b.prices.length - p.lowWindow);
      let lo = Infinity;
      let buyCount = 0;
      let cnt = 0;
      for (let i = k0; i < b.prices.length; i++) {
        if (b.prices[i] < lo) lo = b.prices[i];
        if (b.buys[i]) buyCount += 1;
        cnt += 1;
      }
      if (cnt === 0 || lo === Infinity) continue;
      if (price < lo * (1 + p.bounceMin)) continue;
      if (buyCount / cnt < p.minBuyShare) continue;
      // size: 0.90% of real reserves (the harness caps a reply's buys at 1%,
      // and reserves can slip inside the batch — leave margin so the order
      // is not rejected for size), at most maxStake, at least minStake,
      // and only with cash to spare
      let stake = (realSol * 90n) / 10_000n;
      if (stake > p.maxStake) stake = p.maxStake;
      if (stake < p.minStake) continue;
      if (state.freeCashLamports() < stake + 2n * TX_FEE) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: stake, max_slippage_bps: p.slippageBps });
      b.pendingBuy = true;
      b.pendingPrice = price;
      buysSent += 1;
    }

    return orders;
  };
}
