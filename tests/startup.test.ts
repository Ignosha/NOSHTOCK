import { afterEach, expect, it, vi } from "vitest";
import { getSeries, getQuotes } from "../src/lib/market/yahoo";
import { store } from "../src/lib/settings";
import { evaluateRules, type GateContext, type OrderIntent } from "../src/lib/gate/gate";
import { DEFAULT_POLICY } from "../src/lib/gate/policy";

vi.mock("../src/lib/http", () => ({
  SourceError: class extends Error {},
  getJson: vi.fn(async () => ({ chart: { result: [{
    meta: { regularMarketPrice: 101, previousClose: 100 },
    indicators: { quote: [{}] },
  }] } })),
}));
import { getJson } from "../src/lib/http";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("shares overlapping chart and tape requests and refreshes after completion", async () => {
  await Promise.all([getSeries("SPY", "1D"), getQuotes(["SPY", "SPY"]), getSeries("SPY", "1Y")]);
  expect(getJson).toHaveBeenCalledTimes(2);
  await getSeries("SPY", "1D");
  expect(getJson).toHaveBeenCalledTimes(3);
});

it("releases failed requests for retry", async () => {
  vi.mocked(getJson).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  await expect(getSeries("QQQ", "1D")).rejects.toThrow();
  expect((await getSeries("QQQ", "1D")).quote.price).toBe(101);
});

it("separates paper and broker counters", () => {
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: memory.get.bind(memory), setItem: memory.set.bind(memory) });
  const paper = store.accountScope({ ...store.settings(), venue: "paper" });
  const live = store.accountScope({ ...store.settings(), venue: "robinhood", rhAccount: "a" });
  store.saveDay(paper, { ...store.day(paper), trades: 4, startEquity: 1000 });
  expect(store.day(paper).trades).toBe(4);
  expect(store.day(live)).toMatchObject({ trades: 0, startEquity: null });
});

it("marks stale market timestamps HOLD even on a new read", () => {
  const now = Date.now();
  const intent = { venue: "paper", symbol: "SPY", instrument: "equity", side: "buy", quantity: 1, estPrice: 101 } as OrderIntent;
  const ctx = { policy: DEFAULT_POLICY, quote: { price: 101, readAt: now, asOf: now - 600000 },
    equity: 10000, currentPositionValue: 0, heldQuantity: 0, tradesToday: 0, openPositions: 0 } as GateContext;
  expect(evaluateRules(intent, ctx, now).find(r => r.id === "fresh")?.result).toBe("HOLD");
});
