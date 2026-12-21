/**
 * Quoted versus fillable. NOSHASHI's order-book lesson, applied to stocks:
 * the size on the screen is not the size you can get out at. Readings come
 * from the Level-2 book (Robinhood, when connected) and from traded volume.
 */
import type { Bar } from "../market/types";
import { advDollars } from "./indicators";

export interface BookLevel {
  price: number;
  size: number;
}

export interface LiquidityReading {
  advDollars: number | null;
  participation: number | null; // order notional / ADV
  daysToExit: number | null; // at the policy's max participation
  spreadBps: number | null;
  quotedTopDollars: number | null; // size at the inside quote
  fillableDollars: number | null; // walkable depth within the slippage budget
  slippageBps: number | null; // simulated average slippage for the order
  bookSource: string | null;
}

export function readLiquidity(opts: {
  bars: Bar[];
  orderNotional: number;
  side: "buy" | "sell";
  maxParticipation: number;
  slippageBudgetBps: number;
  book?: { bids: BookLevel[]; asks: BookLevel[]; source: string } | null;
}): LiquidityReading {
  const adv = advDollars(opts.bars, 20);
  const participation = adv ? opts.orderNotional / adv : null;
  const daysToExit = adv && opts.maxParticipation > 0 ? opts.orderNotional / (adv * opts.maxParticipation) : null;

  let spreadBps: number | null = null;
  let quotedTopDollars: number | null = null;
  let fillableDollars: number | null = null;
  let slippageBps: number | null = null;
  const book = opts.book;
  if (book && book.bids.length && book.asks.length) {
    const bid = book.bids[0].price;
    const ask = book.asks[0].price;
    const mid = (bid + ask) / 2;
    spreadBps = ((ask - bid) / mid) * 10_000;
    const side = opts.side === "buy" ? book.asks : book.bids;
    quotedTopDollars = side[0].price * side[0].size;
    const limit = opts.side === "buy" ? mid * (1 + opts.slippageBudgetBps / 10_000) : mid * (1 - opts.slippageBudgetBps / 10_000);
    fillableDollars = side
      .filter((l) => (opts.side === "buy" ? l.price <= limit : l.price >= limit))
      .reduce((s, l) => s + l.price * l.size, 0);
    // Walk the book for the order itself.
    let remaining = opts.orderNotional;
    let cost = 0;
    let shares = 0;
    for (const l of side) {
      const take = Math.min(remaining, l.price * l.size);
      cost += take;
      shares += take / l.price;
      remaining -= take;
      if (remaining <= 0) break;
    }
    if (remaining <= 0 && shares > 0) {
      const avg = cost / shares;
      slippageBps = (Math.abs(avg - mid) / mid) * 10_000;
    }
  }
  return {
    advDollars: adv,
    participation,
    daysToExit,
    spreadBps,
    quotedTopDollars,
    fillableDollars,
    slippageBps,
    bookSource: book?.source ?? null,
  };
}
