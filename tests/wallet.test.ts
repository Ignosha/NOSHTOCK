import { beforeEach, expect, it, vi } from "vitest";
import type { Bet, Grade } from "../src/lib/events";

const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined });
const kalshi = { cash: 6.4, open: 3.6, owed: 0, total: 10, bets: [] as Bet[] };
let down = false;
vi.mock("../src/lib/events", async (real) => ({
  ...(await real<typeof import("../src/lib/events")>()),
  kalshiWallet: async () => { if (down) throw new Error("Kalshi unreachable"); return kalshi; },
}));
const { dayStart, lostTooMuch, moneyMoved, readWallet } = await import("../src/lib/wallet");
const { reportDue, writeReport } = await import("../src/lib/agent/report");
const { newTopic, readAnswer } = await import("../src/lib/phone");
const { store } = await import("../src/lib/settings");
const account = { venue: "robinhood", equity: 9.94, cash: 7.44, positions: [], readAt: 0 } as never;

beforeEach(() => { memory.clear(); down = false; });

it("adds both accounts, and never shows a missing one as a loss", async () => {
  store.saveSettings({ ...store.settings(), venue: "robinhood" });
  expect((await readWallet(account)).total).toBeCloseTo(19.94);
  down = true;
  expect(await readWallet(account)).toMatchObject({ total: null, kalshi: null, why: "Kalshi unreachable" });
});

it("measures the day's loss from the first reading, in New York time", () => {
  const morning = new Date("2026-12-24T14:00:00Z");
  expect(dayStart(20, morning)).toMatchObject({ day: "2026-12-24", total: 20 });
  expect(dayStart(12, new Date("2026-12-25T03:00:00Z")).total).toBe(20); // still the 24th there
  expect(dayStart(12, new Date("2026-12-25T06:00:00Z")).total).toBe(12);
  expect([lostTooMuch(20, 17), lostTooMuch(20, 17.01), lostTooMuch(0, 0)]).toEqual([true, false, false]);
});

it("does not take a deposit for a gain, or an order on its way for a withdrawal", () => {
  const at = (cash: number, equity: number, quantity = 1) => ({ venue: "robinhood", cash, equity, positions: [{ symbol: "SPY", quantity }], readAt: 0 }) as never;
  store.saveLastFunds(at(0.5, 9.95));
  const before = store.lastFunds();
  expect(moneyMoved(before, at(20.5, 29.97))).toBeCloseTo(20);
  store.saveLastFunds(at(20.5, 29.97));
  expect(moneyMoved(store.lastFunds(), at(10.5, 19.9))).toBeCloseTo(-10);
  expect(moneyMoved(store.lastFunds(), at(1.5, 29.97))).toBe(0); // buying, not filled yet
  expect(moneyMoved(store.lastFunds(), at(1.5, 29.9, 2))).toBe(0); // bought
  expect(moneyMoved(null, at(20, 30))).toBe(0);
});

it("writes a report once a day after the close", () => {
  expect(reportDue(new Date("2026-12-24T21:19:00Z"), "")).toBeNull();
  expect(reportDue(new Date("2026-12-24T21:20:00Z"), "")).toBe("2026-12-24");
  expect(reportDue(new Date("2026-12-24T23:00:00Z"), "2026-12-24")).toBeNull();
  const now = Date.UTC(2026, 11, 24, 22);
  const bet = (over: Partial<Bet>) => ({ live: true, filled: 3, won: true, pnl: 1.2, resolved_at: now / 1000 - 60, yes: false, title: "Chicago", ...over }) as Bet;
  const grade = { kind: "lag", stage: "trial", real_bets: 1, real_won: 1, real_pnl: 1.2, paper_bets: 0, paper_won: 0, average: 0.5 } as Grade;
  const r = writeReport({ robinhood: account, kalshi, why: "", total: 19.94 }, 19, [bet({}), bet({ live: false, pnl: 99 }), bet({ resolved_at: 5 })], [grade], [], null, now);
  expect(r.title).toBe("NOSHTOCK today: +$0.94");
  expect(r.text).toContain("Real bets settled in 24 hours: 1, won 1, result +$1.20.");
  expect(r.text).not.toContain("99");
});

it("makes phone names nobody can guess and reads only plain answers", () => {
  expect(newTopic()).toMatch(/^noshtock-[a-z2-7]{16}$/);
  expect(newTopic()).not.toBe(newTopic());
  expect(readAnswer("approve 0a1b2c3d-1")).toEqual({ yes: true, id: "0a1b2c3d-1" });
  for (const bad of ["approve", "approve all", "buy 0a1b2c3d", "approve 0a1b2c3d; rm"]) expect(readAnswer(bad)).toBeNull();
});

it("runs Robinhood strategies on paper beside the real account", async () => {
  const { paperBreakout, paperPass, paperRecord, paperTrades, step } = await import("../src/lib/agent/paperDesk");
  const now = Date.UTC(2026, 11, 28, 16);
  let price = 10;
  const quote = async (symbol: string) => ({ symbol, price: symbol === "SPY" ? 700 : price, asOf: now, regularOpen: now - 1, regularClose: now + 3600_000 }) as never;
  await paperPass(now, quote, { small: () => ["AAA", "BBB"], ranked: () => ["AAA"] });
  expect(paperTrades().map((t) => `${t.kind} ${t.symbol}`)).toEqual(["small AAA", "small BBB", "ranked AAA"]);
  paperBreakout("SOL-USD", 10, now);
  paperBreakout("SOL-USD", 10, now);
  expect(paperRecord("breakout")).toMatchObject({ open: 1, closed: 0 });
  expect(paperRecord("runner")).toMatchObject({ open: 1, closed: 0 });
  const run = paperTrades().find((t) => t.kind === "runner")!;
  // A 40% gain closes the quick trade and not the one left to run; doubling, or falling 15%, closes that too.
  expect([step({ ...run, kind: "breakout" }, 14.3, 1, now).closed, step(run, 14.3, 1, now).closed, step(run, 20.6, 1, now).closed, step(run, 8.6, 1, now).closed]).toEqual([now, null, now, now]);
  price = 8;
  await paperPass(now, quote, { small: () => ["AAA"] }); // all stopped, and not bought straight back
  expect(paperRecord("small")).toMatchObject({ open: 0, closed: 2, won: 0, proven: false });
  expect(paperRecord("breakout").pnl).toBeLessThan(-0.2);
  const t = { kind: "small" as const, symbol: "A", at: now, entry: 10, spy: 700, mark: 10, closed: null, result: null, spyResult: null };
  expect([step(t, 10, 700, now).closed, step(t, 14, 700, now).closed, step(t, 10, 700, now + 14 * 86_400_000).closed != null]).toEqual([null, now, true]);
  memory.clear();
  await paperPass(now + 7200_000, quote, { small: () => ["AAA"] }); // market closed
  expect(paperTrades()).toEqual([]);
  memory.set("noshtock.small.v1", JSON.stringify([{ symbol: "OLD", at: now, entry: 1, spy: 700, mark: 1, closed: null }]));
  expect(paperTrades()[0]!.kind).toBe("small");
});
