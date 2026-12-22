import { expect, it, vi } from "vitest";
import { confirmFill, readFill } from "../src/lib/broker/fills";
import { fitQuantity } from "../src/lib/quant/fit";
import { DEFAULT_POLICY } from "../src/lib/gate/policy";
import { compete } from "../src/lib/quant/research";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn() }));
const orders = (state: string, cumulative_quantity: string, average_price: string | null = null) => ({ data: { orders: [{ id: "a", state, quantity: "0.02", cumulative_quantity, average_price }] } });

it("reports what Robinhood recorded, not what was sent", () => {
  expect(readFill(orders("filled", "0.02", "100.5"), "a")).toMatchObject({ done: true, ok: true, price: 100.5, quantity: 0.02 });
  expect(readFill(orders("rejected", "0"), "a")).toMatchObject({ done: true, ok: false });
  expect(readFill(orders("partially_filled_rest_cancelled", "0.01", "100"), "a")).toMatchObject({ done: true, ok: true, quantity: 0.01 });
  expect(readFill(orders("queued", "0"), "a")).toMatchObject({ done: false });
  expect(readFill(orders("filled", "0.02", "100"), "other")).toBeNull();
});
it("keeps asking until the order is finished", async () => {
  const read = vi.fn().mockResolvedValueOnce(orders("queued", "0")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(orders("filled", "0.02", "99"));
  expect(await confirmFill(read, "a", 0)).toMatchObject({ done: true, price: 99 });
  expect(read).toHaveBeenCalledTimes(3);
});
it("never throws when an order cannot be read back", async () => {
  expect(await confirmFill(() => { throw new Error("x"); }, "a", 0, 2)).toBeNull();
});
it("shares one risk budget across the account", () => {
  const base = { quantity: 1, price: 10, equity: 1000, buyingPower: 1000, policy: DEFAULT_POLICY, crypto: false };
  expect(fitQuantity({ ...base, risk: { room: 0.5, perUnit: 1 } })).toBe(0.5);
  expect(fitQuantity({ ...base, risk: { room: -1, perUnit: 1 } })).toBe(0);
});
it("runs the competition on separate periods", () => {
  const bars = Array.from({ length: 1500 }, (_, i) => ({ t: i * 86_400_000, o: 100 + i, h: 100 + i, l: 100 + i, c: 100 + i, v: 1 }));
  const c = compete(bars, bars)!;
  expect(c.rows).toHaveLength(4);
  expect(compete(bars.slice(0, 600), bars)).toBeNull();
});
