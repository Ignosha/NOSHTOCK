import { beforeEach, describe, expect, it, vi } from "vitest";
import { breakoutExit } from "../src/lib/quant/exits";
import { judgeNews, severe } from "../src/lib/agent/newsGuard";
import { marks } from "../src/lib/agent/sleeves";
import { cryptoPreviewAlerts } from "../src/lib/broker/robinhood";
import { evaluateRules, type GateContext, type OrderIntent } from "../src/lib/gate/gate";
import { DEFAULT_POLICY, orderCap, SMALL_ACCOUNT_LIMITS } from "../src/lib/gate/policy";
import { exitReason, type ExitInput } from "../src/lib/quant/exits";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn(), getJson: vi.fn(), SourceError: Error }));
beforeEach(() => {
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) });
});
const now = 1_800_000_000_000;
const policy = { ...DEFAULT_POLICY, ...SMALL_ACCOUNT_LIMITS, shortTerm: false };

describe("news guard", () => {
  const item = (title: string, publisher = "A", related = ["TEST"], age = 1) => ({ title, publisher, url: title, publishedAt: now - age * 3600_000, related });
  it("knows severe news from ordinary news", () => {
    for (const t of ["Test Corp CEO arrested on fraud charges", "SEC charges Test Corp with misleading investors", "Test Corp files for bankruptcy", "Test Corp CEO resigns after misconduct probe"]) expect(severe(t), t).toBe(true);
    for (const t of ["Test Corp shares fall 2%", "Could Test Corp face bankruptcy?", "Test Corp CEO cleared of fraud", "Test Corp CEO buys more stock"]) expect(severe(t), t).toBe(false);
  });
  it("sells only when confirmed, otherwise just stops buying", () => {
    const t = "Test Corp CEO arrested on fraud charges";
    expect(judgeNews([item(t)], "TEST", 0, now).action).toBe("block");
    expect(judgeNews([item(t)], "TEST", -0.05, now).action).toBe("sell");
    expect(judgeNews([item(t), item(t, "B")], "TEST", 0, now).action).toBe("sell");
  });
  it("ignores old news and news about other companies", () => {
    const t = "Test Corp files for bankruptcy";
    expect(judgeNews([item(t, "A", ["OTHER"]), item(t, "B", ["TEST"], 72), item(t, "C", ["TEST", "B", "C", "D"])], "TEST", -0.1, now).action).toBe("none");
  });
});

describe("exits", () => {
  const base: ExitInput = { sleeve: "active", price: 100, prevClose: 100, avgCost: 100, atr: 2, high: 100, stance: "NEUTRAL", composite: 0, policy };
  it("does not sell a position that has only just been bought", () => expect(exitReason(base)).toBe(""));
  it("lets a moonshot run past the normal target", () => {
    expect(exitReason({ ...base, price: 120, prevClose: 119, high: 120 })).toMatch(/target/);
    expect(exitReason({ ...base, sleeve: "moonshot", price: 120, prevClose: 119, high: 120 })).toBe("");
  });
  it("leaves on an abnormal one-day fall", () => {
    expect(exitReason({ ...base, avgCost: 80, price: 96, prevClose: 100, high: 100, target: 200, stop: 70, atr: 1 })).toMatch(/stop|crash/);
    expect(exitReason({ ...base, avgCost: 96, price: 96, high: 97 })).toMatch(/crash guard/);
  });
  it("counts highs only from when it was held", () => {
    expect(marks.high("s", "X", 100, 101)).toBe(101);
    expect(marks.high("s", "X", 110, 101)).toBe(110);
    expect(marks.high("s", "X", 105, 101)).toBe(110);
  });
});

describe("sleeves at the gate", () => {
  const intent = (o: Partial<OrderIntent>): OrderIntent => ({ id: "t", createdAt: now, origin: "moonshot", venue: "robinhood", instrument: "equity", symbol: "TEST", side: "buy", quantity: 0.0196, orderType: "market", limitPrice: null, estPrice: 100, ...o });
  const ctx = (o: Partial<GateContext> = {}) => ({ policy, killSwitch: false, equity: 10, dayStartEquity: 10, tradesToday: 0, openPositions: 0, heldQuantity: 0, currentPositionValue: 0, quote: { price: 100, asOf: now, readAt: now, source: "t" }, brokerQuote: { price: 100, source: "t" }, sessionOpen: true, signal: { composite: 60, stance: "LONG", vol20: 1.2 }, liquidity: { participation: 1e-9, spreadBps: 5, fillableDollars: 1e6, quotedTopDollars: 1e5 }, contract: null, brokerReview: { alerts: [], ok: true }, ...o }) as unknown as GateContext;
  const bad = (i: OrderIntent, c = ctx()) => evaluateRules(i, c, now).filter((r) => r.result === "NO-GO" || r.result === "HOLD").map((r) => r.id);
  it("allows one capped moonshot", () => {
    expect(bad(intent({}))).toEqual([]);
    expect(bad(intent({ quantity: 0.03 }))).toEqual(["weight"]);
    expect(bad(intent({}), ctx({ openMoonshots: 1 }))).toEqual(["sleeve"]);
    expect(bad(intent({}), ctx({ policy: { ...policy, moonshotPct: 0 } }))).toContain("sleeve");
  });
  it("keeps the core to SPY", () => {
    const calm = ctx({ signal: { composite: -20, stance: "AVOID", vol20: 0.2 } as any });
    expect(bad(intent({ origin: "core", symbol: "SPY", quantity: 0.029 }), calm)).toEqual([]);
    expect(bad(intent({ origin: "core", quantity: 0.029 }), calm)).toEqual(["sleeve"]);
  });
  it("waits out earnings and the edges of the day", () => {
    const soon = new Date(now + 2 * 86_400_000).toISOString().slice(0, 10);
    const later = new Date(now + 20 * 86_400_000).toISOString().slice(0, 10);
    expect(bad(intent({}), ctx({ earnings: soon }))).toEqual(["earnings"]);
    expect(bad(intent({}), ctx({ earnings: later }))).toEqual([]);
    expect(bad(intent({}), ctx({ inWindow: false }))).toEqual(["window"]);
    expect(bad(intent({ origin: "exit-rule", side: "sell", quantity: 1 }), ctx({ inWindow: false, heldQuantity: 1, earnings: soon }))).toEqual([]);
  });
  it("always lets a held position out, however big, wide or thin", () => {
    const sell = intent({ origin: "exit-rule", side: "sell", quantity: 5 });
    const rough = ctx({ heldQuantity: 5, brokerQuote: { price: 100.8, source: "t" }, liquidity: { participation: 0.5, spreadBps: 300, fillableDollars: 1, quotedTopDollars: 1 } as any });
    expect(bad(sell, rough)).toEqual([]);
    expect(bad(intent({}), rough).length).toBeGreaterThan(0);
    expect(bad(sell, ctx({ heldQuantity: 5, killSwitch: true }))).toEqual(["kill"]);
  });
  it("fails closed on crypto readings and caps crypto", () => {
    const coin = intent({ origin: "rules", instrument: "crypto", symbol: "BTC-USD", quantity: 0.0149 });
    const calm = { signal: { composite: 60, stance: "LONG", vol20: 0.5 } as any };
    const c = (ok: boolean) => [{ id: "cTrend", label: "", value: "", limit: "", ok, reason: "" }];
    expect(bad(coin, ctx({ ...calm, cryptoChecks: c(true) }))).toEqual([]);
    expect(bad(coin, ctx({ ...calm, cryptoChecks: c(false) }))).toEqual(["cTrend"]);
    expect(bad(coin, ctx({ ...calm, cryptoChecks: null }))).toEqual(["cRead"]);
    expect(bad({ ...coin, quantity: 0.016 }, ctx({ ...calm, cryptoChecks: c(true) }))).toEqual(["weight"]);
  });
  it("stops buys, never sales, when the live feeds fail", () => {
    const buy = intent({ origin: "rules" });
    expect(bad(buy, ctx({ feedHalt: "Coinbase has been silent for 7s" }))).toContain("feeds");
    expect(bad(buy, ctx({ feedHalt: null }))).not.toContain("feeds");
    expect(bad({ ...buy, side: "sell" }, ctx({ feedHalt: "down", heldQuantity: 99 }))).not.toContain("feeds");
  });
  it("judges a breakout on its own signal, inside the crypto cap", () => {
    const b = intent({ origin: "breakout", instrument: "crypto", symbol: "SOL-USD", quantity: 0.0149 });
    const weak = { signal: { composite: -20, stance: "AVOID", vol20: 1.4 } as any, cryptoChecks: [], feedHalt: null };
    expect(bad(b, ctx(weak))).toEqual([]);
    expect(bad({ ...b, origin: "rules" }, ctx(weak))).toContain("score");
  });
  it("sells a breakout at its trailing stop and half at 4%", () => {
    const x = { price: 100, avgCost: 100, high: 100, atr5: 0.4, took: false };
    expect(breakoutExit(x)).toBeNull();
    expect(breakoutExit({ ...x, price: 99.4 })?.sell).toBe("all");
    expect(breakoutExit({ ...x, price: 104, high: 104 })?.sell).toBe("half");
    expect(breakoutExit({ ...x, price: 104, high: 104, took: true })).toBeNull();
    expect(breakoutExit({ ...x, price: 103, high: 104, took: true })?.sell).toBe("all");
  });
  it("lets the order cap follow the account but never below the broker minimum", () => {
    expect(orderCap(policy, 10)).toBe(3);
    expect(orderCap(policy, 40)).toBe(12);
    expect(orderCap(policy, 5)).toBe(3);
    expect(orderCap(DEFAULT_POLICY, 1e6)).toBe(DEFAULT_POLICY.maxOrderNotional);
  });
  it("refuses to buy into bad news", () => expect(bad(intent({}), ctx({ badNews: "x" }))).toEqual(["news"]));
});

it("accepts a clean crypto preview and refuses one for another order", () => {
  const order = { currency_code: "ETH", side: "buy", type: "market", state: "new", quantity: "0.0005" };
  const want = { symbol: "ETH-USD", side: "buy", type: "market" };
  expect(cryptoPreviewAlerts({ data: { order } }, want)).toEqual([]);
  expect(cryptoPreviewAlerts({ data: { order: { ...order, side: "sell" } } }, want)).toHaveLength(1);
  expect(cryptoPreviewAlerts({ data: {} }, want)).toHaveLength(1);
});
