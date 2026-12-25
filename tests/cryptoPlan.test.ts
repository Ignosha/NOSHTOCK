import { afterEach, describe, expect, it, vi } from "vitest";
import { spyShare, trendBuys, trendOf, trendSells, trendWords } from "../src/lib/quant/trend";
import { readCandles } from "../src/lib/market/trendFeed";
import { evaluateRules, verdictOf, type GateContext, type OrderIntent } from "../src/lib/gate/gate";
import { DEFAULT_POLICY, focusPolicy } from "../src/lib/gate/policy";
import { RobinhoodMcp, SIGN_IN_AGAIN, sessionEnded } from "../src/lib/broker/robinhood";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 23, 3);
const bars = (close: (i: number) => number, n = 130, end = Date.UTC(2026, 11, 22)) =>
  Array.from({ length: n }, (_, i) => { const c = close(n - 1 - i); return { t: end - (n - 1 - i) * DAY, o: c, h: c, l: c, c, v: 1 }; });

describe("the 100-day Bitcoin rule", () => {
  it("buys above the band, sells below it and does nothing inside it", () => {
    const at = (last: number) => trendOf(bars((ago) => (ago === 0 ? last : 100)), now)!;
    expect([trendBuys(at(104), false), trendSells(at(104), false)]).toEqual([true, false]);
    expect([trendBuys(at(101), false), trendSells(at(101), false)]).toEqual([false, false]);
    expect([trendBuys(at(96), false), trendSells(at(96), false)]).toEqual([false, true]);
    expect(trendWords(at(96), false, false, false)).toMatch(/Waiting in cash/);
  });
  it("ignores today's unfinished price", () => {
    const b = [...bars(() => 100), { t: Date.UTC(2026, 11, 23), o: 500, h: 500, l: 500, c: 500, v: 1 }];
    expect(trendOf(b, now)!.close).toBe(100);
  });
  it("reads Coinbase candles oldest first and drops broken rows", () => {
    expect(readCandles([[2, 1, 4, 2, 3, 9], [1, 1, 4, 2, 5, 9], [3, null, 1, 1, 1, 1]]).map((b) => [b.t, b.c])).toEqual([[1000, 5], [2000, 3]]);
    expect(readCandles({ message: "NotFound" })).toEqual([]);
  });
  it("gives no reading on short or old data", () => {
    expect(trendOf(bars(() => 100, 90), now)).toBeNull();
    expect(trendOf(bars(() => 100, 130, now - 10 * DAY), now)).toBeNull();
    expect([trendBuys(null, false), trendSells(null, false)]).toEqual([false, false]);
  });
});

describe("buying Bitcoin's early rises", () => {
  // A long fall, three quiet weeks at 90, then a rise that is still far below the 100-day average.
  const turn = (last: number) => trendOf(bars((ago) => (ago >= 25 ? 150 : ago >= 5 ? 90 : ago > 0 ? 95 : last)), now)!;
  it("buys the turn that the 100-day rule is still waiting for, and holds it until it fails", () => {
    expect([trendBuys(turn(100), true), trendBuys(turn(100), false)]).toEqual([true, false]);
    expect([trendSells(turn(93), true), trendSells(turn(85), true)]).toEqual([false, true]);
    expect(trendWords(turn(100), true, false, true)).toMatch(/20-day average.*sells after a daily close below \$89/);
  });
  it("does not buy a bounce while the average is still falling", () => {
    const falling = trendOf(bars((ago) => (ago >= 25 ? 150 : ago >= 20 ? 120 : ago > 0 ? 100 : 110)), now)!;
    expect(trendBuys(falling, true)).toBe(false);
    expect(trendWords(falling, false, false, true)).toMatch(/once that average is rising/);
  });
});

describe("the gate on crypto orders", () => {
  const t = now;
  const policy = focusPolicy({ ...DEFAULT_POLICY, shortTerm: false }, 10);
  const price = 50_000;
  const intent = (o: Partial<OrderIntent>, usd: number): OrderIntent => ({ id: "t", createdAt: t, origin: "trend", venue: "robinhood", instrument: "crypto", symbol: "BTC-USD", side: "buy", quantity: usd / price, orderType: "market", limitPrice: null, estPrice: price, ...o });
  const up = { close: 52_000, average: 50_000, gap: 0.04, buyAbove: 51_500, sellBelow: 48_500, fast: 50_000, rising: true, at: t };
  const ok = { id: "cSpread", label: "s", value: "1", limit: "15", ok: true, reason: "" };
  const ctx = (o: Partial<GateContext> = {}): GateContext => ({ policy, killSwitch: false, equity: 10, dayStartEquity: 10, tradesToday: 0, openPositions: 0, heldQuantity: 0, currentPositionValue: 0,
    quote: { price, asOf: t, readAt: t, source: "a" }, brokerQuote: { price, source: "b" }, sessionOpen: true, signal: { composite: -47, stance: "AVOID", vol20: 1.2 } as any, liquidity: { participation: 1e-9 } as any, contract: null,
    brokerReview: { alerts: [], ok: true }, feedHalt: null, cryptoChecks: [ok], trend: up, ...o });
  const verdict = (i: OrderIntent, c = ctx()) => verdictOf(evaluateRules(i, c, t));
  it("lets the $10 plan buy in an uptrend, and only then", () => {
    expect(policy.maxOrderNotional).toBe(7.5);
    expect(verdict(intent({}, 6.86))).toBe("GO");
    expect(verdict(intent({}, 7.2))).toBe("NO-GO");
    expect(verdict(intent({}, 6.86), ctx({ trend: { ...up, close: 47_000, gap: -0.06 } }))).toBe("NO-GO");
    expect(verdict(intent({}, 6.86), ctx({ trend: null }))).toBe("NO-GO");
    expect(verdict(intent({ symbol: "ETH-USD" }, 6.86))).toBe("NO-GO");
  });
  it("lets a tiny test through in any trend, but nothing larger and nothing unsafe", () => {
    const test = (usd: number) => intent({ origin: "test" }, usd);
    expect(verdict(test(1.5), ctx({ trend: null }))).toBe("GO");
    expect(verdict(test(2.5))).toBe("NO-GO");
    expect(verdict(test(1.5), ctx({ killSwitch: true }))).toBe("NO-GO");
    expect(verdict(test(1.5), ctx({ brokerReview: { alerts: ["x"], ok: false } }))).toBe("HOLD");
    expect(verdict(test(1.5), ctx({ brokerQuote: null }))).toBe("HOLD");
  });
});

describe("money waiting for Bitcoin", () => {
  const p = focusPolicy(DEFAULT_POLICY, 10);
  const at = (last: number) => trendOf(bars((ago) => (ago === 0 ? last : 100)), now);
  it("waits in SPY only while Bitcoin is neither held nor a buy", () => {
    expect(spyShare(p, at(80), false)).toBeCloseTo(0.95);
    expect(spyShare(p, at(90), false)).toBeCloseTo(0.95);
    expect(spyShare(p, at(101), false)).toBe(0.25); // close to a buy: ready in cash
    expect(spyShare({ ...p, earlyBitcoin: false }, at(101), false)).toBeCloseTo(0.95);
    expect(spyShare(p, at(110), false)).toBe(0.25);
    expect(spyShare(p, at(99), true)).toBe(0.25);
  });
  it("buys nothing extra when the trend is unknown or the switch is off", () => {
    expect(spyShare(p, null, false)).toBe(0.25);
    expect(spyShare({ ...p, parkIdle: false }, at(80), false)).toBe(0.25);
  });
  it("lets the gate pass the larger SPY buy only then", () => {
    const i: OrderIntent = { id: "s", createdAt: now, origin: "core", venue: "robinhood", instrument: "equity", symbol: "SPY", side: "buy", quantity: 6.9 / 730, orderType: "market", limitPrice: null, estPrice: 730 };
    const c = (trend: any) => ({ policy: p, killSwitch: false, equity: 9.92, dayStartEquity: 9.92, tradesToday: 1, openPositions: 1, heldQuantity: 0.003397, currentPositionValue: 2.48, quote: { price: 730, asOf: now, readAt: now, source: "a" }, brokerQuote: { price: 730, source: "b" }, sessionOpen: true, signal: { composite: 0, stance: "NEUTRAL", vol20: 0.15 }, liquidity: { participation: 1e-9 }, contract: null, brokerReview: { alerts: [], ok: true }, feedHalt: null, trend } as any);
    const bad = (t: any) => evaluateRules(i, c(t), now).filter((r) => r.result === "NO-GO").map((r) => r.label);
    expect(bad(at(80))).toEqual([]);
    expect(bad(at(110)).length).toBeGreaterThan(0);
    expect(bad(null).length).toBeGreaterThan(0);
  });
});

describe("a dropped Robinhood session", () => {
  afterEach(() => vi.restoreAllMocks());
  const desk = () => {
    const d = new RobinhoodMcp() as any;
    d.tools = [{ name: "get_accounts", description: "" }];
    d.state = "connected";
    return d;
  };
  it("only counts errors where nothing was processed", () => {
    expect(sessionEnded({ code: 404 })).toBe(true);
    expect(sessionEnded({ code: 400, message: "Bad Request: No valid session ID" })).toBe(true);
    expect(sessionEnded({ code: 500, message: "session" })).toBe(false);
    expect(sessionEnded(new Error("Connection closed"))).toBe(false);
  });
  it("opens a new session and sends the request once more", async () => {
    const d = desk();
    d.client = { callTool: vi.fn().mockRejectedValue({ code: 404 }), close: vi.fn().mockResolvedValue(undefined) };
    d.startSession = vi.fn(async () => { d.client = { callTool: vi.fn().mockResolvedValue({ structuredContent: { ok: 1 } }) }; });
    expect(await d.accounts()).toEqual({ ok: 1 });
    expect(d.startSession).toHaveBeenCalledTimes(1);
  });
  it("never opens the browser by itself", async () => {
    const d = desk();
    d.client = { callTool: () => d.provider.redirectToAuthorization(new URL("https://example.com")) };
    await expect(d.accounts()).rejects.toThrow(SIGN_IN_AGAIN);
    expect([d.state, d.needsPerson]).toEqual(["error", true]);
  });
});
