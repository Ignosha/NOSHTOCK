import { describe, expect, it } from "vitest";
import { atr, maxDrawdown, pctChange, rsi, sma, smaSeries } from "../src/lib/quant/indicators";
import { parseOcc } from "../src/lib/market/cboe";
import { canonical } from "../src/lib/gate/policy";
import type { Bar } from "../src/lib/market/types";

// Arithmetic sequences: properties are known exactly, no market data implied.
const ramp = (n: number, start = 10, step = 1) => Array.from({ length: n }, (_, i) => start + i * step);
const bars = (xs: number[]): Bar[] => xs.map((c, i) => ({ t: i * 86_400_000, o: c, h: c + 1, l: c - 1, c, v: 1000 }));

describe("indicators", () => {
  it("sma averages the tail", () => {
    expect(sma([1, 2, 3, 4], 2)).toBe(3.5);
    expect(sma([1], 2)).toBeNull();
    expect(smaSeries([1, 2, 3], 2)).toEqual([null, 1.5, 2.5]);
  });
  it("rsi is 100 for a strictly rising series and 0 for a falling one", () => {
    expect(rsi(ramp(30))).toBe(100);
    expect(rsi(ramp(30, 100, -1))).toBe(0);
  });
  it("atr of constant-range bars equals the range", () => {
    expect(atr(bars(Array(30).fill(50)))).toBeCloseTo(2, 10);
  });
  it("max drawdown and pct change", () => {
    expect(maxDrawdown([100, 120, 60, 130])).toBeCloseTo(-0.5, 10);
    expect(pctChange([100, 110, 121], 2)).toBeCloseTo(0.21, 10);
  });
});

describe("OCC symbols", () => {
  it("parses root, expiry, type, strike", () => {
    expect(parseOcc("AAPL261218C00150000")).toEqual({ root: "AAPL", expiration: "2026-12-18", type: "call", strike: 150 });
    expect(parseOcc("SPXW270115P05912500")?.strike).toBe(5912.5);
    expect(parseOcc("garbage")).toBeNull();
  });
});

describe("canonical JSON", () => {
  it("is independent of key order", () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(canonical({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
  });
});
