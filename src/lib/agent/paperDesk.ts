/**
 * The paper half of the Robinhood side. It runs whenever Autopilot runs, beside
 * the real account, on the same live prices and never with real money.
 *
 * Each strategy starts every trade with $1, pays what getting in and out really
 * costs, and has to beat simply holding SPY over the same days.
 */
import { getQuote, sessionOpen } from "../market/yahoo";
import type { Quote } from "../market/types";
import { sweep } from "./sweep";

export type PaperKind = "small" | "ranked" | "breakout" | "runner" | "dip3x" | "dipspy" | "idea";
interface Plan { name: string; most: number; slip: number; stop: number; target: number; days: number }
export const PLANS: Record<PaperKind, Plan> = {
  small: { name: "Small companies", most: 10, slip: 0.005, stop: -0.15, target: 0.3, days: 14 },
  ranked: { name: "Top-ranked stocks", most: 10, slip: 0.001, stop: -0.08, target: 0.16, days: 14 },
  // Robinhood's crypto costs about 1% each way.
  breakout: { name: "Coin breakouts", most: 5, slip: 0.0095, stop: -0.05, target: 0.1, days: 3 },
  // The same signals, given room for the rare coin that takes off.
  runner: { name: "Coins left to run", most: 8, slip: 0.0095, stop: -0.15, target: 1, days: 21 },
  // Twins of the short-term plan. Their own signal closes them, so these limits are far away.
  dip3x: { name: "Nasdaq dips, three-times fund", most: 1, slip: 0.0004, stop: -0.9, target: 9, days: 60 },
  idea: { name: "Idea tester's picks", most: 5, slip: 0.0004, stop: -0.9, target: 9, days: 60 },
  dipspy: { name: "S&P 500 dips", most: 1, slip: 0.0002, stop: -0.9, target: 9, days: 60 },
};
const KINDS = Object.keys(PLANS) as PaperKind[];

export interface PaperTrade { kind: PaperKind; symbol: string; at: number; entry: number; spy: number; mark: number; closed: number | null; result: number | null; spyResult: number | null }
export interface PaperRecord { kind: PaperKind; name: string; open: number; closed: number; won: number; pnl: number; average: number; overSpy: number; t: number; proven: boolean }

const KEY = "noshtock.small.v1";
const ENOUGH = 30;
const coin = (symbol: string) => symbol.endsWith("-USD");

export function paperTrades(): PaperTrade[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    // The first version kept only small companies and did not say so.
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r.symbol === "string" && r.entry > 0 && r.spy > 0).map((r) => ({ ...r, kind: KINDS.includes(r.kind) ? r.kind : "small" })) : [];
  } catch {
    return [];
  }
}
const save = (rows: PaperTrade[]) => {
  // Open trades are never dropped to make room.
  const open = rows.filter((r) => r.closed == null);
  localStorage.setItem(KEY, JSON.stringify([...rows.filter((r) => r.closed != null).slice(-600), ...open]));
};

/** Marks one trade at a price, and closes it at its stop, target or time limit. */
export function step(t: PaperTrade, price: number, spy: number, now: number): PaperTrade {
  const p = PLANS[t.kind];
  const result = (price * (1 - p.slip)) / t.entry - 1;
  const done = result <= p.stop || result >= p.target || now - t.at >= p.days * 86_400_000;
  return { ...t, mark: price, ...(done ? { closed: now, result, spyResult: coin(t.symbol) ? 0 : spy / t.spy - 1 } : {}) };
}

export function paperRecord(kind: PaperKind, rows: PaperTrade[] = paperTrades()): PaperRecord {
  const mine = rows.filter((r) => r.kind === kind);
  const done = mine.filter((r) => r.closed != null && r.result != null);
  const n = done.length;
  const over = done.map((r) => r.result! - (r.spyResult ?? 0));
  const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
  const m = n ? sum(over) / n : 0;
  const sd = n > 1 ? Math.sqrt(sum(over.map((x) => (x - m) ** 2)) / (n - 1)) : 0;
  const t = sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
  const average = n ? sum(done.map((r) => r.result!)) / n : 0;
  const floating = sum(mine.filter((r) => r.closed == null).map((r) => (r.mark * (1 - PLANS[kind].slip)) / r.entry - 1));
  return { kind, name: PLANS[kind].name, open: mine.length - n, closed: n, won: done.filter((r) => r.result! > 0).length, pnl: average * n + floating, average, overSpy: m, t, proven: n >= ENOUGH && t >= 2 && average > 0 };
}
export const paperRecords = (): PaperRecord[] => { const rows = paperTrades(); return KINDS.map((k) => paperRecord(k, rows)); };

const fresh = (q: Quote | null, now: number): q is Quote => !!q && q.price > 0 && now - q.asOf < 15 * 60_000 && (coin(q.symbol) || sessionOpen(q, now) === true);

function enter(rows: PaperTrade[], kind: PaperKind, symbol: string, price: number, spy: number, now: number): boolean {
  const mine = rows.filter((r) => r.kind === kind);
  if (mine.filter((r) => r.closed == null).length >= PLANS[kind].most) return false;
  if (mine.some((r) => r.symbol === symbol && (r.closed == null || now - r.closed < 5 * 86_400_000))) return false;
  rows.push({ kind, symbol, at: now, entry: price * (1 + PLANS[kind].slip), spy, mark: price, closed: null, result: null, spyResult: null });
  return true;
}

/** A coin breaking out, bought on paper at the price that set it off: once for a quick gain, once to let it run. */
export function paperBreakout(symbol: string, price: number, now = Date.now()): void {
  const rows = paperTrades();
  if (!(price > 0)) return;
  const added = (["breakout", "runner"] as const).filter((k) => enter(rows, k, symbol, price, 1, now));
  if (added.length) save(rows);
}

/** Follows a signal instead of a stop and a target. Bought today is not sold today. */
export function paperSignal(kind: PaperKind, symbol: string, want: (held: boolean) => boolean, price: number, spy: number, now = Date.now()): void {
  const rows = paperTrades();
  const i = rows.findIndex((r) => r.kind === kind && r.symbol === symbol && r.closed == null);
  const t = rows[i];
  const wanted = want(!!t);
  if (t && !wanted && now - t.at > 12 * 3_600_000) rows[i] = { ...t, mark: price, closed: now, result: (price * (1 - PLANS[kind].slip)) / t.entry - 1, spyResult: spy / t.spy - 1 };
  else if (!t && wanted) rows.push({ kind, symbol, at: now, entry: price * (1 + PLANS[kind].slip), spy, mark: price, closed: null, result: null, spyResult: null });
  else return;
  save(rows);
}

const PICKS: Partial<Record<PaperKind, () => string[]>> = {
  small: () => sweep.moonshots(20).map((r) => r.symbol),
  ranked: () => sweep.candidates({ n: 20, minAdv: 20_000_000, minPrice: 5, minScore: 60 }).map((r) => r.symbol),
};

let running = false;
/** One pass: close what is due, then fill empty places while the market is open. */
export async function paperPass(now = Date.now(), quote: (s: string) => Promise<Quote> = getQuote, picks = PICKS): Promise<void> {
  if (running) return;
  running = true;
  try {
    const got = new Map<string, Promise<Quote | null>>();
    const read = (s: string) => got.get(s) ?? got.set(s, quote(s).catch(() => null)).get(s)!;
    const spy = await read("SPY");
    const open = fresh(spy, now);
    const seen = new Map<PaperTrade, PaperTrade>();
    for (const t of paperTrades().filter((r) => r.closed == null && (open || coin(r.symbol)))) {
      const q = await read(t.symbol);
      if (fresh(q, now)) seen.set(t, step(t, q.price, spy?.price ?? t.spy, now));
    }
    const key = (r: PaperTrade) => `${r.kind}|${r.symbol}|${r.at}`;
    const changed = new Map([...seen].map(([a, b]) => [key(a), b]));
    const adds: [PaperKind, string, number][] = [];
    if (open) {
      const rows = paperTrades().map((r) => changed.get(key(r)) ?? r);
      for (const kind of KINDS) {
        for (const symbol of picks[kind]?.() ?? []) {
          if (rows.filter((r) => r.kind === kind && r.closed == null).length >= PLANS[kind].most) break;
          const q = rows.some((r) => r.kind === kind && r.symbol === symbol && r.closed == null) ? null : await read(symbol);
          if (fresh(q, now) && enter(rows, kind, symbol, q.price, spy.price, now)) adds.push([kind, symbol, q.price]);
        }
      }
    }
    // Read again: a breakout may have been added while the prices were loading.
    const rows = paperTrades().map((r) => changed.get(key(r)) ?? r);
    for (const [kind, symbol, price] of adds) enter(rows, kind, symbol, price, spy!.price, now);
    save(rows);
  } finally {
    running = false;
  }
}
