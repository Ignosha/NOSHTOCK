/**
 * Small, fast-moving companies, on paper only.
 *
 * Real live prices, no real money: tested by hand on past prices, most of these
 * stocks lost, so they must first beat simply holding SPY over the same days.
 */
import { getQuote, sessionOpen } from "../market/yahoo";
import type { Quote } from "../market/types";
import { sweep } from "./sweep";

export interface SmallTrade { symbol: string; at: number; entry: number; spy: number; mark: number; closed: number | null; result: number | null; spyResult: number | null }
export interface SmallRecord { open: number; closed: number; won: number; average: number; overSpy: number; t: number; proven: boolean }

const KEY = "noshtock.small.v1";
const MOST = 10;
/** What a small stock costs to get in or out of, beyond the last price. */
const SLIP = 0.005;
const STOP = -0.15;
const TARGET = 0.3;
const DAYS = 14;
const ENOUGH = 30;

export function smallTrades(): SmallTrade[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r.symbol === "string" && r.entry > 0 && r.spy > 0) : [];
  } catch {
    return [];
  }
}

/** Marks one trade at a price, and closes it at its stop, target or time limit. */
export function step(t: SmallTrade, price: number, spy: number, now: number): SmallTrade {
  const result = (price * (1 - SLIP)) / t.entry - 1;
  const done = result <= STOP || result >= TARGET || now - t.at >= DAYS * 86_400_000;
  return { ...t, mark: price, ...(done ? { closed: now, result, spyResult: spy / t.spy - 1 } : {}) };
}

export function smallRecord(rows: SmallTrade[] = smallTrades()): SmallRecord {
  const done = rows.filter((r) => r.closed != null && r.result != null);
  const n = done.length;
  const over = done.map((r) => r.result! - (r.spyResult ?? 0));
  const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);
  const m = mean(over);
  const sd = n > 1 ? Math.sqrt(over.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
  const average = mean(done.map((r) => r.result!));
  return { open: rows.length - n, closed: n, won: done.filter((r) => r.result! > 0).length, average, overSpy: m, t, proven: n >= ENOUGH && t >= 2 && average > 0 };
}

const fresh = (q: Quote | null, now: number): q is Quote => !!q && q.price > 0 && sessionOpen(q, now) === true && now - q.asOf < 15 * 60_000;

/** One pass while the market is open: close what is due, then fill empty places. */
export async function smallPass(now = Date.now(), quote: (s: string) => Promise<Quote> = getQuote, picks = () => sweep.moonshots(20).map((r) => r.symbol)): Promise<void> {
  const spy = await quote("SPY");
  if (!fresh(spy, now)) return;
  const rows = smallTrades();
  for (const [i, t] of rows.entries()) {
    if (t.closed != null) continue;
    const q = await quote(t.symbol).catch(() => null);
    if (fresh(q, now)) rows[i] = step(t, q.price, spy.price, now);
  }
  const recent = new Set(rows.filter((r) => r.closed == null || now - r.closed < 5 * 86_400_000).map((r) => r.symbol));
  let room = MOST - rows.filter((r) => r.closed == null).length;
  for (const symbol of picks()) {
    if (room <= 0) break;
    if (recent.has(symbol)) continue;
    const q = await quote(symbol).catch(() => null);
    if (!fresh(q, now)) continue;
    rows.push({ symbol, at: now, entry: q.price * (1 + SLIP), spy: spy.price, mark: q.price, closed: null, result: null, spyResult: null });
    room--;
  }
  localStorage.setItem(KEY, JSON.stringify(rows.slice(-400)));
}
