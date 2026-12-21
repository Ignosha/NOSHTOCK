import { describe, expect, it } from "vitest";
import { decide, evaluateRules, verdictOf, verifyReceipt, type GateContext, type OrderIntent } from "../src/lib/gate/gate";
import { DEFAULT_POLICY } from "../src/lib/gate/policy";

const NOW = 1_800_000_000_000;
const intent = (over: Partial<OrderIntent> = {}): OrderIntent => ({
  id: "t1",
  createdAt: NOW,
  origin: "person",
  venue: "paper",
  instrument: "equity",
  symbol: "TEST",
  side: "buy",
  quantity: 1,
  orderType: "limit",
  limitPrice: 100,
  estPrice: 100,
  ...over,
});
const ctx = (over: Partial<GateContext> = {}): GateContext => ({
  policy: { ...DEFAULT_POLICY, requireOpenSession: false },
  killSwitch: false,
  equity: 100_000,
  dayStartEquity: 100_000,
  tradesToday: 0,
  openPositions: 0,
  heldQuantity: 0,
  currentPositionValue: 0,
  quote: { price: 100, asOf: NOW, readAt: NOW, source: "test" },
  brokerQuote: null,
  sessionOpen: true,
  signal: { composite: 60, stance: "LONG", vol20: 0.2 } as any,
  liquidity: { advDollars: 1e9, participation: 1e-7, daysToExit: 0, spreadBps: null, quotedTopDollars: null, fillableDollars: null, slippageBps: null, bookSource: null },
  contract: null,
  brokerReview: null,
  ...over,
});

describe("gate", () => {
  it("passes a small, well-supported order", () => {
    expect(verdictOf(evaluateRules(intent(), ctx(), NOW))).toBe("GO");
  });
  it("kill switch is a NO-GO", () => {
    expect(verdictOf(evaluateRules(intent(), ctx({ killSwitch: true }), NOW))).toBe("NO-GO");
  });
  it("a missing quote is a HOLD, never a guess", () => {
    expect(verdictOf(evaluateRules(intent(), ctx({ quote: null }), NOW))).toBe("HOLD");
  });
  it("stale quote is a HOLD", () => {
    expect(verdictOf(evaluateRules(intent(), ctx({ quote: { price: 100, asOf: NOW, readAt: NOW - 10 * 60_000, source: "t" } }), NOW))).toBe("HOLD");
  });
  it("oversized order is a NO-GO", () => {
    expect(verdictOf(evaluateRules(intent({ quantity: 1000 }), ctx(), NOW))).toBe("NO-GO");
  });
  it("analyst entries need conviction; weak model support blocks them", () => {
    expect(verdictOf(evaluateRules(intent({ origin: "analyst", conviction: 30 }), ctx(), NOW))).toBe("NO-GO");
    expect(verdictOf(evaluateRules(intent({ origin: "analyst", conviction: 80 }), ctx({ signal: { composite: 5, stance: "NEUTRAL", vol20: 0.2 } as any }), NOW))).toBe("NO-GO");
  });
  it("daily loss breaker blocks new risk but never exits", () => {
    const c = ctx({ equity: 95_000, heldQuantity: 5 });
    expect(verdictOf(evaluateRules(intent(), c, NOW))).toBe("NO-GO");
    expect(verdictOf(evaluateRules(intent({ side: "sell", quantity: 5 }), c, NOW))).toBe("GO");
  });
  it("no naked shorts by default", () => {
    expect(verdictOf(evaluateRules(intent({ side: "sell", quantity: 5 }), ctx(), NOW))).toBe("NO-GO");
  });
  it("robinhood venue needs a clean broker review", () => {
    const r = evaluateRules(intent({ venue: "robinhood" }), ctx({ brokerQuote: { price: 100, source: "rh" }, brokerReview: { ok: false, alerts: ["PDT"] } }), NOW);
    expect(verdictOf(r)).toBe("HOLD");
  });
  it("receipts verify and detect tampering", async () => {
    const d = await decide(intent(), ctx(), NOW);
    expect(await verifyReceipt(d)).toBe(true);
    expect(await verifyReceipt({ ...d, verdict: "GO", rules: d.rules.slice(1) })).toBe(false);
  });
});
