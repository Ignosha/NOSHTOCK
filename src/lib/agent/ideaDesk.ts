/** Runs the idea tester at night and follows its winners on paper before each close. */
import { getDaily, getQuote, sessionOpen } from "../market/yahoo";
import { swingWindow } from "../quant/swing";
import { best, FUNDS, RULES, type Idea } from "../quant/ideas";
import { paperSignal } from "./paperDesk";
import { store } from "../settings";

export interface Tested { day: string; tried: number; read: number; ideas: Idea[] }
const KEY = "noshtock.ideas.v1";
const PLACES = 5;
export function tested(): Tested | null {
  try {
    const t = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return t && Array.isArray(t.ideas) ? t : null;
  } catch {
    return null;
  }
}
const ny = (d: Date) => ({ day: d.toLocaleDateString("en-CA", { timeZone: "America/New_York" }), hour: Number(d.toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour: "2-digit" }).slice(0, 2)) });

let busy = false;
/** Once a night after 6 PM, or on the first run. Returns what to tell the person, if anything. */
export async function testIdeas(now = new Date()): Promise<string | null> {
  const { day, hour } = ny(now);
  const old = tested();
  if (busy || (old && (old.day === day || hour < 18))) return null;
  busy = true;
  try {
    const tries = FUNDS.length * RULES.length;
    const ideas: Idea[] = [];
    let read = 0;
    for (const symbol of FUNDS) {
      const bars = await getDaily(symbol, "10y").then((d) => d.bars, () => null);
      if (!bars) continue;
      read++;
      // Today's unfinished day is left out.
      const idea = best(symbol, bars.filter((b) => ny(new Date(b.t)).day < day || hour >= 18), tries);
      if (idea) ideas.push(idea);
      await new Promise((r) => setTimeout(r, 250));
    }
    if (read < FUNDS.length / 2) return null; // tried again at the next check
    ideas.sort((a, b) => b.last.t - a.last.t);
    localStorage.setItem(KEY, JSON.stringify({ day, tried: tries, read, ideas: ideas.slice(0, PLACES) } satisfies Tested));
    return `Idea tester: tried ${tries} ideas on ten years of real prices, ${ideas.length} held up${ideas.length ? `. Best: ${ideas[0]!.symbol}, ${ideas[0]!.words}` : ""}.`;
  } finally {
    busy = false;
  }
}

/** Paper trades for the ideas that held up, just before the close. Positions of dropped ideas are closed. */
export async function ideaPass(now = Date.now(), open: { symbol: string; rule?: string }[] = []): Promise<void> {
  const t = tested();
  if (!t || store.killSwitch()) return;
  const spy = await getQuote("SPY");
  if (sessionOpen(spy) !== true || !swingWindow(spy, now)) return;
  for (const symbol of new Set([...t.ideas.map((x) => x.symbol), ...open.map((x) => x.symbol)])) {
    const idea = t.ideas.find((x) => x.symbol === symbol);
    const r = RULES.find((x) => x.id === idea?.rule);
    const { bars, quote } = await getDaily(symbol, "2y");
    if (quote.dayHigh == null || quote.dayLow == null || quote.regularOpen == null) continue;
    const done = bars.filter((b) => b.t < quote.regularOpen! - 3_600_000);
    const d = { c: [...done.map((b) => b.c), quote.price], h: [...done.map((b) => b.h), quote.dayHigh], l: [...done.map((b) => b.l), quote.dayLow] };
    if (d.c.length < 210) continue;
    paperSignal("idea", symbol, (held) => !!r && r.want(d, d.c.length - 1, held), quote.price, spy.price, now);
  }
}
