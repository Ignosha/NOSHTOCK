import { describe, expect, it } from "vitest";
import { evaluateRules, type GateContext, type OrderIntent } from "../src/lib/gate/gate";
import { DEFAULT_POLICY, SMALL_ACCOUNT_LIMITS } from "../src/lib/gate/policy";
import { mode, onlyAccount, readiness, type ReadinessFacts } from "../src/lib/agent/readiness";
import { fitQuantity } from "../src/lib/quant/fit";
import { sizePosition } from "../src/lib/quant/signals";
import { DEFAULT_SETTINGS } from "../src/lib/settings";

const small = { ...DEFAULT_POLICY, ...SMALL_ACCOUNT_LIMITS };
const order = (policy: typeof small, price = 150, atr = 4.5, buyingPower = 10) => {
  const s = sizePosition({ ...policy, equity: 10, price, atr, fractional: true })!;
  return fitQuantity({ quantity: s.shares, price, equity: 10, buyingPower, policy, crypto: false });
};

describe("a $10 account", () => {
  it("cannot reach the $1 minimum on the default policy", () => {
    expect(order(DEFAULT_POLICY) * 150).toBeLessThan(1);
  });
  it("can on the small-account limits, inside every cap", () => {
    const notional = order(small) * 150;
    expect(notional).toBeGreaterThan(1);
    expect(notional).toBeLessThanOrEqual(2.5);
  });
  it("never spends more than the buying power", () => {
    expect(order(small, 150, 4.5, 1.5) * 150).toBeLessThanOrEqual(1.5);
  });
  it("buys nothing when equity is unread", () => {
    expect(fitQuantity({ quantity: 1, price: 10, equity: null, buyingPower: null, policy: small, crypto: false })).toBe(0);
  });
});

describe("the gate", () => {
  const now = 1_800_000_000_000;
  const intent = (over: Partial<OrderIntent>): OrderIntent => ({ id: "t", createdAt: now, origin: "rules", venue: "robinhood", instrument: "equity", symbol: "TEST", side: "buy", quantity: 0.005, orderType: "market", limitPrice: null, estPrice: 150, ...over });
  const ctx = { policy: small, killSwitch: false, equity: 10, dayStartEquity: 10, tradesToday: 0, openPositions: 0, heldQuantity: 0, currentPositionValue: 0, quote: { price: 150, asOf: now, readAt: now, source: "t" }, brokerQuote: { price: 150, source: "t" }, sessionOpen: true, signal: { composite: 10, stance: "NEUTRAL", vol20: 0.2 }, liquidity: null, contract: null, brokerReview: null } as unknown as GateContext;
  const result = (over: Partial<OrderIntent>, id: string) => evaluateRules(intent(over), ctx, now).find((r) => r.id === id)?.result;
  it("explains an order under the broker minimum", () => {
    expect(result({}, "brokerMin")).toBe("NO-GO");
    expect(result({ quantity: 0.015 }, "brokerMin")).toBe("GO");
  });
  it("holds the free rules to the model score, like the analyst", () => {
    expect(result({}, "score")).toBe("NO-GO");
  });
});

describe("will it trade?", () => {
  const facts = (over: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
    settings: { ...DEFAULT_SETTINGS, venue: "robinhood", rhAccount: "TEST0001", autonomy: "autopilot" },
    policy: small, killSwitch: false, schedulerOn: true,
    broker: { state: "connected", canPlaceEquity: true },
    account: { equity: 10, buyingPower: 10 }, accountError: "", ...over,
  });
  const failing = (f: ReadinessFacts) => readiness(f).filter((c) => c.state !== "ok").map((c) => c.label);
  it("is clear when everything is set", () => expect(failing(facts())).toEqual([]));
  it("names each blocker", () => {
    expect(failing(facts({ policy: DEFAULT_POLICY }))).toEqual(["Order size"]);
    expect(failing(facts({ account: { equity: 10, buyingPower: 0 } }))).toEqual(["Buying power", "Order size"]);
    expect(failing(facts({ account: null }))).toEqual(["Buying power"]);
    expect(failing(facts({ settings: { ...DEFAULT_SETTINGS }, schedulerOn: false }))).toEqual(["Agentic account", "Venue", "Autonomy", "Scheduler"]);
  });
});

describe("what is really happening", () => {
  const at = (venue: string, autonomy: string, running = true, connected = true) => mode({ running, connected, settings: { venue, autonomy, rhAccount: "1" } as any }).mode;
  it("never calls paper or watch-only mode live", () => {
    expect(at("robinhood", "autopilot")).toBe("live");
    expect(at("paper", "autopilot")).toBe("paper");
    expect(at("robinhood", "observe")).toBe("off");
    expect(at("robinhood", "autopilot", false)).toBe("off");
    expect(at("robinhood", "autopilot", true, false)).toBe("off");
  });
  it("chooses an account only when there is exactly one it may trade", () => {
    const a = (account_number: string, agentic_allowed: boolean) => ({ account_number, agentic_allowed });
    expect(onlyAccount([a("1", false), a("2", true), a("3", false)])?.account_number).toBe("2");
    expect(onlyAccount([a("1", true), a("2", true)])).toBeNull();
    expect(onlyAccount([a("1", false)])).toBeNull();
  });
});
