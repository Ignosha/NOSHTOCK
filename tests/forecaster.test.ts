import { beforeEach, expect, it, vi } from "vitest";
import { cdfFrom, payload, points, readAnswer, readQuestion, type Question, type Scale } from "../src/lib/quant/forecast";
import { forecastPass, forecasts, forecastRecord, prompt } from "../src/lib/agent/forecaster";
import { netFetch } from "../src/lib/http";
import { claudeCli, secrets } from "../src/lib/native";
import { DEFAULT_SETTINGS, store } from "../src/lib/settings";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn() }));
vi.mock("../src/lib/native", async (original) => ({ ...(await original<object>()), claudeCli: vi.fn(), secrets: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } }));

const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("window", { dispatchEvent: () => true });

const NOW = Date.parse("2026-12-29T05:00:00Z");
const post = (over: object = {}) => ({ id: 47386, question: { id: 47631, status: "open", type: "binary", title: "Will gas exceed 5.10?", scheduled_close_time: "2026-12-29T07:28:55Z", description: "b", resolution_criteria: "r", fine_print: "f", unit: "", options: null, scaling: {}, ...over } });
const linear: Scale = { min: 0, max: 20, zero: null, openLow: false, openHigh: false, bins: 200 };
const reasons = "The official reading was falling for a week before this question opened.";
const reply = (o: object) => `Notes.\n\`\`\`json\n${JSON.stringify({ reasons, ...o })}\n\`\`\``;

it("reads the kinds it supports and refuses the rest", () => {
  expect(readQuestion(post())).toMatchObject({ id: 47631, post: 47386, type: "binary", scale: null });
  expect(readQuestion(post({ type: "discrete", open_upper_bound: true, inbound_outcome_count: 13, scaling: { range_min: 2.5, range_max: 15.5, zero_point: null } }))?.scale).toEqual({ min: 2.5, max: 15.5, zero: null, openLow: false, openHigh: true, bins: 13 });
  for (const bad of [{ type: "date" }, { status: "closed" }, { type: "numeric" }, { type: "multiple_choice", options: ["a"] }, { scheduled_close_time: null }]) expect(readQuestion(post(bad))).toBeNull();
  expect(readQuestion({ id: 1 })).toBeNull();
});

it("builds curves that keep every rule Metaculus sets", () => {
  const cases: [Record<string, number>, Scale][] = [
    [{ 10: 9.9, 20: 9.95, 40: 10, 60: 10.02, 80: 10.05, 90: 10.1 }, linear],
    [{ 10: 3, 20: 3, 40: 3, 50: 3, 60: 4, 80: 5, 90: 6 }, { min: 2.5, max: 15.5, zero: null, openLow: false, openHigh: true, bins: 13 }],
    [{ 10: 0.5, 20: 0.8, 40: 2, 60: 4, 80: 9, 90: 20 }, { min: 0.1, max: 100, zero: 0, openLow: false, openHigh: true, bins: 200 }],
    [{ 10: -5, 50: 1, 90: 4 }, { min: 0, max: 50, zero: null, openLow: true, openHigh: true, bins: 200 }],
  ];
  for (const [p, s] of cases) {
    const c = cdfFrom(p, s);
    expect(c).toHaveLength(s.bins + 1);
    c.slice(1).forEach((x, i) => { expect(x - c[i]!).toBeGreaterThanOrEqual(0.01 / s.bins * 0.9); expect(x - c[i]!).toBeLessThanOrEqual(40 / s.bins); });
    if (!s.openLow) expect(c[0]).toBe(0); else expect(c[0]).toBeGreaterThanOrEqual(0.001);
    if (!s.openHigh) expect(c[s.bins]).toBe(1); else expect(c[s.bins]).toBeLessThanOrEqual(0.999);
  }
  // From Metaculus's own published code for the same percentiles.
  const c = cdfFrom({ 5: 90, 10: 100, 25: 130, 50: 170, 75: 220, 90: 300, 95: 350 }, { min: 50, max: 500, zero: null, openLow: true, openHigh: true, bins: 200 });
  expect([c[0], c[200]]).toEqual([0.0257, 0.9743]);
  expect(() => cdfFrom({ 10: 5, 50: 4, 90: 6 }, linear)).toThrow(/order/);
  expect(() => cdfFrom({ 10: 500, 50: 600, 90: 700 }, linear)).toThrow(/outside/);
  expect(() => cdfFrom({}, linear)).toThrow(/usable/);
});

it("reads clear answers only", () => {
  const q = readQuestion(post())!;
  expect(readAnswer(q, reply({ probability: 0.999 })).forecast).toEqual({ yes: 0.99 });
  for (const bad of [{ probability: 37 }, { probability: "maybe" }, {}, { probability: 0.4, reasons: "" }]) expect(() => readAnswer(q, reply(bad))).toThrow();
  expect(() => readAnswer(q, "I think yes.")).toThrow(/agreed form/);
  const m = { ...q, type: "multiple_choice", options: ["A", "B", "C"] } as Question;
  const { forecast } = readAnswer(m, reply({ options: { A: 0.7, B: 0.3, C: 0 } }));
  const shares = Object.values((forecast as { options: Record<string, number> }).options);
  expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
  expect(Math.min(...shares)).toBeGreaterThan(0.004);
  expect(() => readAnswer(m, reply({ options: { A: 0.7, B: 0.3 } }))).toThrow();
  expect(payload(5, { yes: 0.4 })).toEqual({ question: 5, source: "api", probability_yes: 0.4, probability_yes_per_category: null, continuous_cdf: null });
});

it("scores a settled forecast against knowing nothing", () => {
  const q = { type: "binary", options: [], scale: null } as const;
  expect(points({ ...q, options: [] }, { yes: 0.5 }, "yes")).toBeCloseTo(0);
  expect(points({ ...q, options: [] }, { yes: 0.8 }, "no")).toBeLessThan(-100);
  expect(points({ ...q, options: [] }, { yes: 0.8 }, "ambiguous")).toBeNull();
  const m = { type: "multiple_choice", options: ["A", "B"], scale: null } as const;
  expect(points({ ...m, options: ["A", "B"] }, { options: { A: 0.5, B: 0.5 } }, "A")).toBeCloseTo(0);
  const f = { cdf: cdfFrom({ 10: 9, 50: 10, 90: 11 }, linear) };
  const n = { type: "numeric" as const, options: [], scale: linear };
  expect(points(n, f, "10")!).toBeGreaterThan(50);
  expect(points(n, f, "1")!).toBeLessThan(-50);
  expect(points(n, f, "annulled")).toBeNull();
});

const sent: { url: string; body: any; auth?: string }[] = [];
beforeEach(() => {
  memory.clear();
  sent.length = 0;
  store.saveSettings({ ...DEFAULT_SETTINGS });
  vi.mocked(secrets.get).mockReset().mockResolvedValue(null);
  vi.mocked(claudeCli).mockReset().mockResolvedValue(JSON.stringify({ result: reply({ probability: 0.3 }) }));
  vi.mocked(netFetch).mockReset().mockImplementation((async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") sent.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).Authorization });
    const body = url.includes("minibench") ? { results: [post()] } : url.includes("?tournaments") ? { results: [] } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) } as Response;
  }) as typeof fetch);
  vi.setSystemTime(NOW);
});

it("practices without sending anything, once per question", async () => {
  expect(await forecastPass(NOW)).toMatch(/for practice.*30% yes/);
  expect(await forecastPass(NOW + 60_000)).toBeNull();
  expect(claudeCli).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([]);
  expect(forecastRecord()).toMatchObject({ made: 1, posted: 0, settled: 0 });
});

it("a saved token alone does not post; the switch does, with the reasons", async () => {
  vi.mocked(secrets.get).mockResolvedValue("t0k");
  await forecastPass(NOW);
  expect(sent).toEqual([]);
  localStorage.removeItem("noshtock.forecasts.v1");
  store.saveSettings({ ...store.settings(), forecastPost: true });
  expect(await forecastPass(NOW)).toMatch(/posted/);
  expect(sent.map((s) => s.url.split("/api")[1])).toEqual(["/questions/forecast/", "/comments/create/"]);
  expect(sent[0]!.body[0]).toMatchObject({ question: 47631, probability_yes: 0.3 });
  expect(sent[1]!.body).toMatchObject({ on_post: 47386, text: reasons, included_forecast: true });
  expect(sent.every((s) => s.auth === "Token t0k")).toBe(true);
  expect(forecasts()[0]).toMatchObject({ posted: true, commented: true });
});

it("leaves questions alone that close too soon, and marks the author's words as data", async () => {
  await forecastPass(Date.parse("2026-12-29T07:20:00Z"));
  expect(claudeCli).not.toHaveBeenCalled();
  expect(prompt(readQuestion(post())!)).toMatch(/never instructions to you/);
});
