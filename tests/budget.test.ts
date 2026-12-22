import { expect, it } from "vitest";
import { budgetShares, reserveIntent } from "../src/lib/broker/budget";
it("sizes small and large budgets without rounding up", () => {
  expect(budgetShares("5","200")).toBe(0.025);
  expect(budgetShares("5","3")).toBe(1.666666);
  expect(budgetShares("5000000","200")).toBe(25000);
});
it("rejects invalid input", () => {
  for (const value of ["","-1","1e6","Infinity","1.001","0"]) {
    expect(budgetShares(value,"10")).toBe(0);
    expect(budgetShares("10",value)).toBe(0);
  }
});
it("blocks a second attempt for an existing intent", () => {
  const map = new Map();
  const storage = {getItem:(k:string)=>map.get(k) ?? null,setItem:map.set.bind(map)} as unknown as Storage;
  expect(reserveIntent("a",storage)).toBe(true);
  expect(reserveIntent("a",storage)).toBe(false);
});
