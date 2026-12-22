import { describe, expect, it } from "vitest";
import { adaptiveTrendRule, runResearch, type Rule } from "../src/lib/quant/research";
import type { Bar } from "../src/lib/market/types";

// Hand-built paths with known answers, no market data implied.
const DAY = 86_400_000;
const flat = (xs: number[]): Bar[] => xs.map((c, i) => ({ t: i * DAY, o: c, h: c, l: c, c, v: 1000 }));
const up = Array.from({ length: 700 }, (_, i) => 100 + i);
const always: Rule = () => 1;

describe("research engine", () => {
  it("an always-invested rule equals buy-and-hold, costs included", () => {
    const r = runResearch(flat(up), [], always, { costBps: 25 })!;
    expect(r.strategy.totalReturn).toBeCloseTo(r.hold.totalReturn, 10);
    expect(r.rebalances).toBe(1);
    expect(r.verdict).toBe("NO_EDGE");
  });

  it("fills at the next open, not the close it decided on", () => {
    const bars = flat(Array(600).fill(100));
    // Overnight jump right after the first decision at bar 252.
    for (let i = 253; i < bars.length; i++) bars[i] = { ...bars[i], o: 200, h: 200, l: 200, c: 200 };
    expect(runResearch(bars, [], always, { costBps: 0 })!.strategy.totalReturn).toBeCloseTo(0, 10);
  });

  it("never sees the future: changing later bars leaves earlier decisions alone", () => {
    const seen: number[] = [];
    runResearch(flat(up), [], (h) => (seen.push(h.at(-1)!.t), 1));
    expect(seen[0]).toBe(252 * DAY);
    expect(seen.at(-1)!).toBeLessThan(699 * DAY);
  });

  it("reports the fall in holding and what the rule did over the same days", () => {
    const xs = [...Array(300).fill(100), ...Array(100).fill(50), ...Array(200).fill(120)];
    const r = runResearch(flat(xs), [], () => 0, { costBps: 0 })!;
    expect(r.hold.maxDrawdown).toBeCloseTo(-0.5, 10);
    expect(r.worstFalls[0].hold).toBeCloseTo(-0.5, 10);
    expect(r.worstFalls[0].strategy).toBe(0);
    expect(r.worstFalls[0].recovered).not.toBeNull();
  });

  it("yearly returns compound to the total", () => {
    const r = runResearch(flat(up), [], always)!;
    expect(r.byYear.reduce((a, y) => a * (1 + y.hold), 1) - 1).toBeCloseTo(r.hold.totalReturn, 10);
  });

  it("needs a year of test data", () => {
    expect(runResearch(flat(up.slice(0, 500)), [], always)).toBeNull();
  });
});

describe("adaptive trend rule", () => {
  it("is in for a steady rise, out for a steady fall, and never above 100%", () => {
    expect(adaptiveTrendRule(flat(up.slice(0, 301)), [])!).toBeGreaterThan(0.9);
    expect(adaptiveTrendRule(flat(up.slice(0, 301)), [])!).toBeLessThanOrEqual(1);
    expect(adaptiveTrendRule(flat(up.slice(0, 301).reverse()), [])).toBe(0);
  });
  it("gives no reading without enough history", () => {
    expect(adaptiveTrendRule(flat(up.slice(0, 100)), [])).toBeNull();
  });
});
