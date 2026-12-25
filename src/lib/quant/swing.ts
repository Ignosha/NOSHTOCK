/**
 * The short-term plan: two rules that hold for days, not months.
 *
 * 1. Dips. When the Nasdaq-100 fund (QQQ) is near its low of the day shortly before
 *    the close, buy it; sell when it is near the high of a later day. Held about
 *    three days.
 * 2. Bitcoin, through a fund that trades like a stock (IBIT). Own it while it is
 *    above a rising 10-day average; sell when it falls below. Held about a week.
 *
 * Tested on Yahoo's daily prices with costs (branch claude/kalshi-lab). Dips: QQQ
 * 2004-15 won 67% of 317 trades at +0.32% each, 2016-26 won 70% of 313 at +0.64%;
 * SPY much the same. Both rules together: +72% a year 2015-19, +58% 2020-23 and
 * +18% 2024-26, worst fall 38%. Bitcoin did most of that, and its best years are
 * long past. Rules that failed the same test and are not used: small companies'
 * fund above its 200-day average, buying every night, Ethereum's fund (lost money).
 */
import type { Bar, Quote } from "../market/types";

export const DIP = "QQQ";
export const DIP3X = "TQQQ";
export const BITCOIN_FUND = "IBIT";
/** The last minutes in which the plan trades: from this long before the close until 15 minutes before it. */
const START = 45 * 60_000;
const END = 15 * 60_000;

/** Where the price sits in the day's range: 0 at the low, 1 at the high. */
export function placeInDay(q: Quote): number | null {
  const [h, l] = [q.dayHigh, q.dayLow];
  if (h == null || l == null || !(h > l) || q.price < l * 0.999 || q.price > h * 1.001) return null;
  return Math.min(1, Math.max(0, (q.price - l) / (h - l)));
}

/** Finished daily closes with today's price as the last one. Null when the days are too few or too old. */
export function closesWithToday(bars: Bar[], q: Quote): number[] | null {
  if (q.regularOpen == null) return null;
  const done = bars.filter((b) => b.t < q.regularOpen! - 3_600_000 && b.c > 0);
  const last = done.at(-1);
  if (!last || done.length < 15 || q.regularOpen - last.t > 6 * 86_400_000) return null;
  return [...done.map((b) => b.c), q.price];
}

const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;

export interface Fund { price: number; average: number; rising: boolean }
export function fundTrend(closes: number[]): Fund {
  const average = mean(closes.slice(-10));
  return { price: closes.at(-1)!, average, rising: average > mean(closes.slice(-13, -3)) };
}
export const fundWanted = (f: Fund, held: boolean): boolean => f.price > f.average && (held || f.rising);
export const dipWanted = (place: number, held: boolean): boolean => (held ? place < 0.8 : place < 0.2);

/** Shares of the account: half each when both rules say buy. */
export function weights(dip: boolean, bitcoin: boolean): { dip: number; bitcoin: number } {
  return dip && bitcoin ? { dip: 0.48, bitcoin: 0.48 } : { dip: dip ? 0.97 : 0, bitcoin: bitcoin ? 0.7 : 0 };
}

export function swingWindow(q: Quote, now = Date.now()): boolean {
  const left = q.regularClose == null ? -1 : q.regularClose - now;
  return q.regularOpen != null && now > q.regularOpen && left <= START && left > END;
}

export interface Step { symbol: string; side: "buy" | "sell"; dollars: number; all: boolean }
export interface Holding { symbol: string; dollars: number; /** Bought today: selling it now would be a day trade. */ today: boolean; keep: boolean }

/**
 * What to do now. Sells come first and alone: the money is used at the next check.
 * `spare` is money parked in SPY from the old long-term plan, used only when needed.
 */
export function steps(equity: number, cash: number, want: Record<string, number>, held: Holding[], spare: string): Step[] {
  const have = (s: string) => held.find((h) => h.symbol === s);
  const slack = Math.max(1, equity * 0.1);
  const sells: Step[] = [];
  for (const [symbol, w] of Object.entries(want)) {
    const h = have(symbol);
    if (!h || h.dollars <= 0 || h.today || h.keep) continue;
    const over = h.dollars - w * equity;
    if (w === 0) sells.push({ symbol, side: "sell", dollars: h.dollars, all: true });
    else if (over > slack) sells.push({ symbol, side: "sell", dollars: over, all: false });
  }
  const buys = Object.entries(want).filter(([, w]) => w > 0).map(([symbol, w]) => ({ symbol, side: "buy" as const, dollars: w * equity - (have(symbol)?.dollars ?? 0), all: false })).filter((b) => b.dollars > slack);
  const need = buys.reduce((a, b) => a + b.dollars, 0);
  const old = have(spare);
  if (need > cash + slack && old && !old.keep && !(spare in want)) sells.push({ symbol: spare, side: "sell", dollars: old.dollars, all: true });
  if (sells.length) return sells;
  let left = cash * 0.98;
  return buys.map((b) => { const dollars = Math.min(b.dollars, left); left -= dollars; return { ...b, dollars }; }).filter((b) => b.dollars >= 1);
}
