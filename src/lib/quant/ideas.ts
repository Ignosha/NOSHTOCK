/**
 * The idea tester. Every night it tries short-term rules on ten years of real
 * daily prices and sends the ones that hold up to paper.
 *
 * Trying many ideas finds lucky ones, so an idea is chosen on the first 60% of the
 * days only and must then win again, clearly, on the last 40% it never saw. The
 * bar on the first part rises with the number of ideas tried.
 */
import type { Bar } from "../market/types";

export const FUNDS = ["SPY", "QQQ", "IWM", "DIA", "SMH", "XLK", "XLE", "XLF", "GLD", "SLV", "TLT", "EEM", "ARKK", "IBIT"];
/** Paid on the way in and again on the way out. */
export const COST = 0.0004;

export interface Rule { id: string; words: string; want: (d: Days, i: number, held: boolean) => boolean }
export interface Days { c: number[]; h: number[]; l: number[] }
export interface Score { trades: number; won: number; average: number; t: number; days: number }
export interface Idea { symbol: string; rule: string; words: string; first: Score; last: Score }

const mean = (x: number[], from: number, to: number) => { let s = 0; for (let i = from; i < to; i++) s += x[i]!; return s / (to - from); };
const place = (d: Days, i: number) => (d.h[i]! > d.l[i]! ? (d.c[i]! - d.l[i]!) / (d.h[i]! - d.l[i]!) : 0.5);
const drops = (d: Days, i: number) => { let n = 0; while (i - n > 0 && d.c[i - n]! < d.c[i - n - 1]!) n++; return n; };
const top = (x: number[], i: number, n: number) => Math.max(...x.slice(i - n, i));
const low = (x: number[], i: number, n: number) => Math.min(...x.slice(i - n, i));

export const RULES: Rule[] = [
  ...[0.1, 0.2, 0.3].flatMap((a) => [0.5, 0.8].map((b) => ({ id: `dip${a}-${b}`, words: `buys near the day's low (under ${a * 100}%), sells over ${b * 100}%`, want: (d: Days, i: number, h: boolean) => (h ? place(d, i) < b : place(d, i) < a) }))),
  ...[0.2].map((a) => ({ id: `dipup${a}`, words: "buys near the day's low, only above its 200-day average", want: (d: Days, i: number, h: boolean) => (h ? place(d, i) < 0.8 : place(d, i) < a && d.c[i]! > mean(d.c, i - 199, i + 1)) })),
  ...[2, 3, 4].map((n) => ({ id: `drops${n}`, words: `buys after ${n} down days in a row, sells on an up day`, want: (d: Days, i: number, h: boolean) => (h ? d.c[i]! <= d.c[i - 1]! : drops(d, i) >= n) })),
  ...[0.02, 0.04].map((x) => ({ id: `fall${x}`, words: `buys after a ${x * 100}% fall in 3 days, sells on an up day`, want: (d: Days, i: number, h: boolean) => (h ? d.c[i]! <= d.c[i - 1]! : d.c[i]! < d.c[i - 3]! * (1 - x)) })),
  ...[5, 10, 20].map((n) => ({ id: `avg${n}`, words: `owns it above a rising ${n}-day average`, want: (d: Days, i: number, h: boolean) => { const a = mean(d.c, i - n + 1, i + 1); return d.c[i]! > a && (h || a > mean(d.c, i - n - 2, i - 2)); } })),
  ...([[5, 5], [10, 5], [20, 10]] as const).map(([a, b]) => ({ id: `high${a}-${b}`, words: `buys a ${a}-day high, sells a ${b}-day low`, want: (d: Days, i: number, h: boolean) => (h ? d.c[i]! > low(d.c, i, b) : d.c[i]! >= top(d.c, i, a)) })),
];

export const WARM = 205;
/** Trades one rule from day `a` to day `z`, deciding and filling at each close. */
export function trade(d: Days, r: Rule, a: number, z: number): Score {
  const got: number[] = [];
  let entry = 0;
  let days = 0;
  for (let i = Math.max(a, WARM); i < z; i++) {
    const held = entry > 0;
    if (held) days++;
    const w = r.want(d, i, held);
    if (w && !held) entry = d.c[i]! * (1 + COST);
    else if (!w && held) { got.push((d.c[i]! * (1 - COST)) / entry - 1); entry = 0; }
  }
  const n = got.length;
  const m = n ? got.reduce((x, y) => x + y, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(got.reduce((x, y) => x + (y - m) ** 2, 0) / (n - 1)) : 0;
  return { trades: n, won: got.filter((x) => x > 0).length, average: m, t: sd > 0 ? (m / sd) * Math.sqrt(n) : 0, days: n ? days / n : 0 };
}

/** The t a best-of-`tries` result needs before luck is an unlikely reason (about 1 in 20). */
export const barFor = (tries: number): number => Math.sqrt(2 * Math.log(Math.max(1, tries))) ;

/** The best rule for one fund that also held up on the days it was not chosen on. */
export function best(symbol: string, bars: Bar[], tries: number): Idea | null {
  const d: Days = { c: bars.map((b) => b.c), h: bars.map((b) => b.h), l: bars.map((b) => b.l) };
  const n = bars.length;
  if (n < WARM + 300) return null;
  const cut = WARM + Math.floor((n - WARM) * 0.6);
  let pick: { r: Rule; first: Score } | null = null;
  for (const r of RULES) {
    const first = trade(d, r, 0, cut);
    if (first.trades >= 30 && (!pick || first.t > pick.first.t)) pick = { r, first };
  }
  if (!pick || pick.first.t < barFor(tries) || pick.first.days > 15) return null;
  const last = trade(d, pick.r, cut, n);
  return last.trades >= 20 && last.t >= 2 && last.average > 0 ? { symbol, rule: pick.r.id, words: pick.r.words, first: pick.first, last } : null;
}
