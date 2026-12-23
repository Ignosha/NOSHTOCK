/**
 * Nosh X memory: learning from results.
 *
 * Everything here is measured from the hash-chained ledger and live prices,
 * never remembered loosely:
 *  - Calls: every research proposal (BUY / AVOID / HOLD), scored by what the
 *    price actually did since, against SPY over the same days.
 *  - Trades: every filled order, marked to the live price or matched to a
 *    later sell.
 *  - Lessons: short notes Nosh X writes after reviewing its record. They are
 *    appended to the ledger, so they are dated and cannot be edited later.
 *
 * The summary is fed back into every Nosh X conversation and research cycle.
 */
import { getDaily } from "../market/yahoo";
import { nativeLedger, type LedgerRecord } from "../native";
import type { Bar } from "../market/types";
import { mistakesOf, warnings, type Mistake } from "./mistakes";

export interface CallOutcome {
  at: number;
  symbol: string;
  action: "BUY" | "SELL" | "HOLD" | "AVOID";
  conviction: number;
  horizonDays: number;
  disagreedWithModel: boolean;
  priceThen: number | null;
  priceNow: number | null;
  ret: number | null; // symbol return since the call
  spyRet: number | null; // SPY over the same window
  excess: number | null; // ret − spyRet
  right: boolean | null; // BUY right if excess > 0; AVOID/SELL right if excess < 0; HOLD unscored
  matured: boolean; // horizon has passed
}

export interface TradeOutcome {
  at: number;
  symbol: string;
  venue: string;
  origin: string;
  quantity: number;
  entry: number;
  exit: number | null; // matched sell price, else live mark
  closed: boolean;
  ret: number | null;
  pnl: number | null;
  closedAt?: number | null;
  mistakes?: Mistake[];
}

export interface Lesson {
  at: number;
  text: string;
  tags: string[];
}

export interface Memory {
  calls: CallOutcome[];
  trades: TradeOutcome[];
  lessons: Lesson[];
  readAt: number;
  unfilled: string[];
}

const parse = (r: LedgerRecord): any => {
  try {
    return JSON.parse(r.payload);
  } catch {
    return null;
  }
};

/** Close on or just before a timestamp. */
function closeAt(bars: Bar[], t: number): number | null {
  let v: number | null = null;
  for (const b of bars) {
    if (b.t <= t) v = b.c;
    else break;
  }
  return v ?? bars[0]?.c ?? null;
}

const barCache = new Map<string, Promise<Bar[]>>();
function barsFor(symbol: string): Promise<Bar[]> {
  if (!barCache.has(symbol)) barCache.set(symbol, getDaily(symbol, "2y").then((d) => d.bars, (e) => { barCache.delete(symbol); throw e; }));
  return barCache.get(symbol)!;
}

let cached: Memory | null = null;

export async function loadMemory(force = false): Promise<Memory> {
  if (cached && !force && Date.now() - cached.readAt < 10 * 60_000) return cached;
  barCache.clear();
  const unfilled: string[] = [];
  const records = await nativeLedger.read(5000);
  const rows = records.map((r) => ({ r, p: parse(r) })).filter((x) => x.p);

  // ── lessons
  const lessons: Lesson[] = rows
    .filter((x) => x.p.kind === "noshx-lesson")
    .map((x) => ({ at: x.r.ts, text: String(x.p.text ?? ""), tags: Array.isArray(x.p.tags) ? x.p.tags.map(String) : [] }));

  // ── calls (research proposals), newest 80
  const raw: { at: number; p: any }[] = [];
  for (const { r, p } of rows) {
    if (p.kind !== "research" && p.kind !== "noshx-proposal") continue;
    const list = p.kind === "research" ? p.proposals?.proposals ?? [] : [p.proposal];
    for (const pr of list) if (pr?.symbol) raw.push({ at: r.ts, p: pr });
  }
  const recent = raw.slice(-80);
  let spy: Bar[] = [];
  try {
    spy = await barsFor("SPY");
  } catch (e) {
    unfilled.push(`SPY history: ${(e as Error).message}`);
  }
  const calls: CallOutcome[] = await Promise.all(
    recent.map(async ({ at, p }) => {
      const base: CallOutcome = {
        at,
        symbol: String(p.symbol).toUpperCase(),
        action: p.action,
        conviction: Number(p.conviction ?? 0),
        horizonDays: Number(p.horizon_days ?? 30),
        disagreedWithModel: !!p.disagrees_with_model,
        priceThen: null,
        priceNow: null,
        ret: null,
        spyRet: null,
        excess: null,
        right: null,
        matured: Date.now() - at > Number(p.horizon_days ?? 30) * 86_400_000,
      };
      try {
        const bars = await barsFor(base.symbol);
        const end = Math.min(Date.now(), at + base.horizonDays * 86_400_000);
        base.priceThen = closeAt(bars, at);
        base.priceNow = end >= Date.now() ? bars.at(-1)?.c ?? null : closeAt(bars, end);
        if (base.priceThen && base.priceNow) base.ret = base.priceNow / base.priceThen - 1;
        if (spy.length) {
          const s0 = closeAt(spy, at);
          const s1 = end >= Date.now() ? spy.at(-1)?.c ?? null : closeAt(spy, end);
          if (s0 && s1) base.spyRet = s1 / s0 - 1;
        }
        if (base.ret != null && base.spyRet != null) base.excess = base.ret - base.spyRet;
        if (base.excess != null && Date.now() - at > 3 * 86_400_000) {
          if (base.action === "BUY") base.right = base.excess > 0;
          else if (base.action === "AVOID" || base.action === "SELL") base.right = base.excess < 0;
        }
      } catch (e) {
        unfilled.push(`${base.symbol}: ${(e as Error).message}`);
      }
      return base;
    }),
  );

  // ── trades: join executions to their decisions by receipt
  const decisions = new Map<string, { at: number; d: any }>();
  for (const { r, p } of rows) if (p.kind === "decision" && p.decision?.receipt) decisions.set(p.decision.receipt, { at: r.ts, d: p.decision });
  const fills: { at: number; symbol: string; side: string; qty: number; price: number; venue: string; origin: string; instrument: string }[] = [];
  for (const { r, p } of rows) {
    if (p.kind !== "execution" || !p.result?.ok) continue;
    const dec = decisions.get(p.receipt);
    if (!dec) continue;
    const i = dec.d.intent;
    if (i.instrument === "option") continue; // option marks need the chain; scored as calls instead
    const price = Number(p.result?.price ?? dec.d.inputs?.quote?.price ?? i.estPrice);
    if (!(price > 0)) continue;
    fills.push({ at: r.ts, symbol: i.symbol, side: i.side, qty: Number(i.quantity), price, venue: i.venue, origin: i.origin, instrument: i.instrument });
  }
  const trades: TradeOutcome[] = [];
  const open = new Map<string, TradeOutcome[]>();
  for (const f of fills) {
    const key = `${f.venue}:${f.symbol}`;
    if (f.side === "buy") {
      const t: TradeOutcome = { at: f.at, symbol: f.symbol, venue: f.venue, origin: f.origin, quantity: f.qty, entry: f.price, exit: null, closed: false, ret: null, pnl: null };
      trades.push(t);
      open.set(key, [...(open.get(key) ?? []), t]);
    } else {
      let left = f.qty;
      for (const t of open.get(key) ?? []) {
        if (left <= 0 || t.closed) continue;
        t.exit = f.price;
        t.closed = true;
        t.closedAt = f.at;
        left -= t.quantity;
      }
      open.set(key, (open.get(key) ?? []).filter((t) => !t.closed));
    }
  }
  await Promise.all(
    trades
      .filter((t) => !t.closed)
      .map(async (t) => {
        try {
          t.exit = (await barsFor(t.symbol)).at(-1)?.c ?? null;
        } catch (e) {
          unfilled.push(`${t.symbol} mark: ${(e as Error).message}`);
        }
      }),
  );
  for (const t of trades) {
    if (t.exit != null) {
      t.ret = t.exit / t.entry - 1;
      t.pnl = (t.exit - t.entry) * t.quantity;
    }
  }
  // Why recent losers lost, read from prices rather than from anyone's account of it.
  await Promise.all(trades.filter((t) => t.closed && (t.ret ?? 0) < 0).slice(-30).map(async (t) => {
    t.mistakes = mistakesOf(t, await barsFor(t.symbol).catch(() => []));
  }));

  cached = { calls, trades, lessons, readAt: Date.now(), unfilled: [...new Set(unfilled)] };
  return cached;
}

export async function addLesson(text: string, tags: string[] = []): Promise<Lesson> {
  const clean = text.trim().slice(0, 600);
  if (!clean) throw new Error("A lesson needs text.");
  const rec = await nativeLedger.append({ kind: "noshx-lesson", text: clean, tags: tags.slice(0, 6) });
  cached = null;
  return { at: rec.ts, text: clean, tags };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const p = (x: number | null) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);

export interface Scorecard {
  scoredCalls: number;
  hitRate: number | null;
  avgExcessBuys: number | null;
  avgExcessAvoids: number | null;
  highConvHit: number | null; // conviction ≥ 70
  lowConvHit: number | null;
  disagreeHit: number | null; // when it overrode the quant model
  trades: number;
  closedTrades: number;
  tradeWinRate: number | null;
  avgTradeRet: number | null;
  totalPnl: number | null;
}

export function scorecard(m: Memory): Scorecard {
  const scored = m.calls.filter((c) => c.right != null);
  const hit = (xs: CallOutcome[]) => (xs.length ? xs.filter((c) => c.right).length / xs.length : null);
  const withRet = m.trades.filter((t) => t.ret != null);
  return {
    scoredCalls: scored.length,
    hitRate: hit(scored),
    avgExcessBuys: mean(m.calls.filter((c) => c.action === "BUY" && c.excess != null).map((c) => c.excess!)),
    avgExcessAvoids: mean(m.calls.filter((c) => (c.action === "AVOID" || c.action === "SELL") && c.excess != null).map((c) => c.excess!)),
    highConvHit: hit(scored.filter((c) => c.conviction >= 70)),
    lowConvHit: hit(scored.filter((c) => c.conviction < 70)),
    disagreeHit: hit(scored.filter((c) => c.disagreedWithModel)),
    trades: m.trades.length,
    closedTrades: m.trades.filter((t) => t.closed).length,
    tradeWinRate: withRet.length ? withRet.filter((t) => t.ret! > 0).length / withRet.length : null,
    avgTradeRet: mean(withRet.map((t) => t.ret!)),
    totalPnl: withRet.length ? withRet.reduce((a, t) => a + (t.pnl ?? 0), 0) : null,
  };
}

/** The compact track record given to Nosh X before it reasons. */
export function memoryBrief(m: Memory): string {
  const s = scorecard(m);
  if (!m.calls.length && !m.trades.length && !m.lessons.length) return "Track record: none yet. This is your first session on this desk; be modest about edge.";
  const lines = [
    `Track record (measured from the ledger and live prices, ${new Date(m.readAt).toISOString().slice(0, 16)}Z):`,
    `- Calls scored: ${s.scoredCalls}; hit rate vs SPY ${p(s.hitRate)}. BUY calls average ${p(s.avgExcessBuys)} vs SPY; AVOID/SELL calls ${p(s.avgExcessAvoids)} vs SPY (negative is good).`,
    `- Conviction ≥70 hit rate ${p(s.highConvHit)}; below 70 ${p(s.lowConvHit)}. When you disagreed with the quant model: ${p(s.disagreeHit)}.`,
    `- Trades: ${s.trades} (${s.closedTrades} closed); win rate ${p(s.tradeWinRate)}; average return ${p(s.avgTradeRet)}; P&L ${s.totalPnl == null ? "n/a" : `$${s.totalPnl.toFixed(2)}`}.`,
  ];
  const misses = m.calls.filter((c) => c.right === false).slice(-5);
  if (misses.length) lines.push(`- Recent misses: ${misses.map((c) => `${c.symbol} ${c.action}@${c.conviction} (${p(c.excess)} vs SPY)`).join("; ")}.`);
  const wins = m.calls.filter((c) => c.right === true).slice(-5);
  if (wins.length) lines.push(`- Recent hits: ${wins.map((c) => `${c.symbol} ${c.action}@${c.conviction} (${p(c.excess)} vs SPY)`).join("; ")}.`);
  const repeated = warnings(m.trades.filter((t) => t.closed).slice(-30).map((t) => ({ mistakes: t.mistakes ?? [] })));
  if (repeated.length) lines.push(`Repeated mistakes. Do not propose another entry like these: ${repeated.join(" ")}`);
  if (m.lessons.length) {
    lines.push("Your lessons so far (newest last):");
    for (const l of m.lessons.slice(-15)) lines.push(`- [${new Date(l.at).toISOString().slice(0, 10)}] ${l.text}`);
  }
  lines.push("Use this record: lower conviction where you have been wrong, and say when a call goes against one of your own lessons.");
  return lines.join("\n");
}
