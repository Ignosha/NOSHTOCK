import { expect, it, vi } from "vitest";
import { inBuyWindow, judgeRegime } from "../src/lib/agent/marketState";
import { nextEarnings, rhBars, rhSymbol } from "../src/lib/broker/rhData";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn(), getJson: vi.fn(), SourceError: Error }));

it("keeps automatic buys away from the open and close", () => {
  const m = 60_000;
  const q = { regularOpen: 0, regularClose: 390 * m };
  expect([44, 45, 374, 375].map((x) => inBuyWindow(q, x * m))).toEqual([false, true, true, false]);
  expect(inBuyWindow({ regularOpen: null, regularClose: null })).toBe(false);
});
it("turns cautious when the market is weak or fearful", () => {
  expect(judgeRegime(100, 90, 15).cautious).toBe(false);
  expect(judgeRegime(80, 90, 15).cautious).toBe(true);
  expect(judgeRegime(100, 90, 30).cautious).toBe(true);
});
it("reads Robinhood bars and earnings dates", () => {
  const bar = { begins_at: "2026-12-17T00:00:00Z", open_price: "1", high_price: "2", low_price: "1", close_price: "2", volume: 5 };
  const bars = rhBars({ data: { results: [{ symbol: "BRK.B", bars: [bar, { ...bar, interpolated: true }, { ...bar, close_price: "x" }] }], not_found: ["Z"] } });
  expect(bars.get(rhSymbol("BRK-B"))).toHaveLength(1);
  const q = (date: string, actual: string | null) => ({ eps: { actual }, report: { date } });
  expect(nextEarnings({ data: { results: [q("2026-11-17", "2"), q("2027-02-24", null)] } }, "2026-12-22")).toBe("2027-02-24");
  expect(nextEarnings({ data: { results: [] } }, "2026-12-22")).toBeNull();
});
