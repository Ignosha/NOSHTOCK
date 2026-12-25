import { beforeEach, describe, expect, it, vi } from "vitest";
const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined });
const { closesWithToday, dipWanted, fundTrend, fundWanted, placeInDay, steps, swingWindow, weights } = await import("../src/lib/quant/swing");
const { barFor, best, trade, RULES, WARM } = await import("../src/lib/quant/ideas");
const { evaluateRules } = await import("../src/lib/gate/gate");
const { DEFAULT_POLICY, focusPolicy, orderCap } = await import("../src/lib/gate/policy");
const { benchAfter, robinhoodTrades, toCsv } = await import("../src/lib/records");
const { paperRecord, paperSignal } = await import("../src/lib/agent/paperDesk");

const close = Date.UTC(2026, 11, 28, 21);
const open = close - 6.5 * 3_600_000;
const quote = (o = {}) => ({ symbol: "QQQ", price: 101, dayHigh: 110, dayLow: 100, regularOpen: open, regularClose: close, asOf: close - 1, ...o }) as never;
beforeEach(() => memory.clear());

describe("the short-term plan", () => {
  it("reads the day's range and refuses one that cannot be right", () => {
    expect(placeInDay(quote())).toBeCloseTo(0.1);
    expect([placeInDay(quote({ dayHigh: null })), placeInDay(quote({ dayHigh: 100 })), placeInDay(quote({ price: 150 }))]).toEqual([null, null, null]);
    expect([dipWanted(0.1, false), dipWanted(0.5, false), dipWanted(0.5, true), dipWanted(0.85, true)]).toEqual([true, false, true, false]);
  });
  it("trades only in the last minutes, on short days too", () => {
    const at = (min: number, q = quote()) => swingWindow(q, close - min * 60_000);
    expect([at(60), at(44), at(16), at(15), at(-5)]).toEqual([false, true, true, false, false]);
    const early = quote({ regularClose: close - 3 * 3_600_000 });
    expect(swingWindow(early, close - 3 * 3_600_000 - 20 * 60_000)).toBe(true);
  });
  it("owns the Bitcoin fund above a rising ten-day average, and does not count today twice", () => {
    const bars = Array.from({ length: 30 }, (_, i) => { const t = open - (29 - i) * 86_400_000; return { t, o: 1, h: 1, l: 1, c: 30 + i, v: 1 }; });
    const c = closesWithToday(bars, quote({ price: 61 }))!;
    expect([c.length, c.at(-1), c.at(-2)]).toEqual([30, 61, 58]);
    const f = fundTrend(c);
    expect([f.rising, fundWanted(f, false)]).toEqual([true, true]);
    expect(fundWanted({ price: 50, average: 51, rising: true }, true)).toBe(false);
    expect([fundWanted({ price: 52, average: 51, rising: false }, false), fundWanted({ price: 52, average: 51, rising: false }, true)]).toEqual([false, true]);
    expect(closesWithToday(bars.slice(0, 10), quote())).toBeNull();
  });
  it("frees old money first, never day-trades, and leaves what the person keeps", () => {
    const want = (d: boolean, b: boolean) => { const w = weights(d, b); return { QQQ: w.dip, IBIT: w.bitcoin }; };
    const h = (symbol: string, dollars: number, o = {}) => ({ symbol, dollars, today: false, keep: false, ...o });
    expect(steps(30, 20.5, want(true, false), [h("SPY", 9.5)], "SPY")).toEqual([{ symbol: "SPY", side: "sell", dollars: 9.5, all: true }]);
    expect(steps(30, 30, want(true, false), [], "SPY")[0]).toMatchObject({ symbol: "QQQ", side: "buy", dollars: expect.closeTo(29.1, 5) });
    // Bitcoin alone fits in the cash, so SPY stays.
    expect(steps(30, 21.5, want(false, true), [h("SPY", 8.5)], "SPY")).toEqual([{ symbol: "IBIT", side: "buy", dollars: 21, all: false }]);
    expect(steps(30, 1, want(false, false), [h("QQQ", 29)], "SPY")).toEqual([{ symbol: "QQQ", side: "sell", dollars: 29, all: true }]);
    expect(steps(30, 1, want(false, false), [h("QQQ", 29, { today: true })], "SPY")).toEqual([]);
    expect(steps(30, 1, want(false, false), [h("QQQ", 29, { keep: true })], "SPY")).toEqual([]);
    expect(steps(30, 1, want(true, true), [h("QQQ", 29)], "SPY")).toEqual([expect.objectContaining({ symbol: "QQQ", side: "sell", all: false })]);
    expect(steps(30, 15.6, want(true, true), [h("QQQ", 14.4)], "SPY")).toEqual([expect.objectContaining({ symbol: "IBIT", side: "buy" })]);
    const both = steps(30, 20, want(true, true), [], "SPY");
    expect(both.reduce((a, s) => a + s.dollars, 0)).toBeLessThanOrEqual(20);
  });
  it("passes the gate only for its own two funds", () => {
    const p = focusPolicy(DEFAULT_POLICY, 30);
    expect(orderCap(p, 30)).toBeCloseTo(29.4);
    const i = (symbol: string) => ({ id: "s", createdAt: close, origin: "swing", venue: "robinhood", instrument: "equity", symbol, side: "buy", quantity: 0.05, orderType: "market", limitPrice: null, estPrice: 560 }) as never;
    const c = { policy: p, killSwitch: false, equity: 30, dayStartEquity: 30, tradesToday: 0, openPositions: 0, heldQuantity: 0, currentPositionValue: 0, quote: { price: 560, asOf: close, readAt: close, source: "a" }, brokerQuote: { price: 560, source: "b" }, sessionOpen: true, signal: null, liquidity: { participation: 1e-9 }, contract: null, brokerReview: { alerts: [], ok: true }, feedHalt: null, inWindow: true, earnings: null } as never;
    const no = (s: string) => evaluateRules(i(s), c, close).filter((r) => r.result === "NO-GO").map((r) => r.id);
    expect(no("QQQ")).toEqual([]);
    expect(no("IBIT")).toEqual([]);
    expect(no("TQQQ")).toEqual(["sleeve"]);
  });
});

describe("the idea tester", () => {
  const days = (n: number, f: (i: number) => [number, number, number]) => Array.from({ length: n }, (_, i) => { const [c, h, l] = f(i); return { t: i, o: c, h, l, c, v: 1 }; });
  it("finds a pattern that is there and refuses noise", () => {
    let c = 100;
    // Every fourth day closes on its low, and the next one wins it back and more.
    const real = days(1500, (i) => { const wob = ((i * 7919) % 13) / 1000; c *= i % 4 === 0 ? 0.985 - wob / 4 : i % 4 === 1 ? 1.022 + wob / 4 : 1 + (wob - 0.006) / 10; return i % 4 === 0 ? [c, c * 1.02, c] : i % 4 === 1 ? [c, c, c * 0.98] : [c, c * 1.01, c * 0.99]; });
    expect(best("X", real, 250)).not.toBeNull();
    let s = 7;
    const rand = () => ((s = (s * 48271) % 2147483647) / 2147483647 - 0.5) * 0.02;
    let found = 0;
    for (let k = 0; k < 14; k++) { c = 100; found += best("N", days(2000, () => { c *= 1 + rand(); return [c, c * (1 + Math.abs(rand())), c * (1 - Math.abs(rand()))]; }), 250) ? 1 : 0; }
    expect(found).toBe(0);
    expect(barFor(250)).toBeGreaterThan(3.3);
    expect(trade({ c: Array(300).fill(10), h: Array(300).fill(10), l: Array(300).fill(10) }, RULES[0]!, WARM, 300).trades).toBe(0);
  });
  it("follows a signal on paper without selling the same day", () => {
    paperSignal("idea", "GLD", () => true, 100, 700, 0);
    paperSignal("idea", "GLD", () => false, 110, 700, 3_600_000);
    expect(paperRecord("idea")).toMatchObject({ open: 1, closed: 0 });
    paperSignal("idea", "GLD", () => false, 110, 700, 86_400_000);
    expect(paperRecord("idea")).toMatchObject({ open: 0, closed: 1, won: 1 });
  });
});

describe("the money records", () => {
  it("compares with SPY without counting a deposit as skill", () => {
    const a = benchAfter(null, 24, 600, 0, 1);
    const b = benchAfter(a, 44, 600, 20, 2);
    expect([a.units, b.units, b.put, b.since]).toEqual([24 / 600, 44 / 600, 44, 1]);
  });
  it("lists only real, sent orders, and writes a file a spreadsheet cannot run", () => {
    const rows = [
      { at: 1, body: { kind: "decision", receipt: "r1", symbol: "SPY", side: "buy", quantity: 0.01 } },
      { at: 2, body: { kind: "execution", receipt: "r1", venue: "robinhood", result: { ok: true, message: "Robinhood confirmed: buy SPY filled 0.01 at $739.86" } } },
      { at: 3, body: { kind: "execution", receipt: "r2", venue: "paper", symbol: "QQQ", side: "buy", quantity: 1, result: { ok: true } } },
      { at: 4, body: { kind: "execution", receipt: "r3", venue: "robinhood", symbol: "BTC-USD", side: "buy", quantity: 0.001, mid: 50_000, result: { ok: true, price: 50_475 } } },
      { at: 5, body: { kind: "execution", receipt: "r4", venue: "robinhood", symbol: "X", side: "buy", quantity: 1, result: { ok: false } } },
    ];
    const t = robinhoodTrades(rows);
    expect(t.map((x) => [x.what, x.price])).toEqual([["SPY", 739.86], ["BTC-USD", 50_475]]);
    expect(t[1]!.cost).toBeCloseTo(0.475);
    expect(toCsv([{ ...t[0]!, what: "=HYPERLINK(1)" }])).toContain(`"'=HYPERLINK(1)"`);
  });
});
