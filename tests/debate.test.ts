import { describe, expect, it, vi } from "vitest";
import { judgeRegime } from "../src/lib/agent/marketState";
import { sellingForms } from "../src/lib/market/sec";
import { kelly, objections, type Debate } from "../src/lib/noshx/debate";
import { mistakesOf, warnings } from "../src/lib/noshx/mistakes";
import { compact, runTool } from "../src/lib/noshx/tools";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn(), getJson: vi.fn(), SourceError: Error }));

const good: Debate = {
  bull_thesis: "Composite is 62 with 6-month strength of 38%, and the company raised full-year guidance by 9% on Tuesday with volume at 3 times normal.",
  invalidation_price: 92,
  red_team_check: "The stock already jumped 11% on the guidance, so much may be priced in; it trades 14% above its 50-day average and reports again in 71 days.",
  unresolved_risks: [], win_probability: 0.5, reward_to_risk: 1.6,
};
const wrong = (o: Partial<Debate>, filings: any[] = []) => objections({ ...good, ...o }, "BUY", 100, filings).join(" ");

describe("both sides of the argument", () => {
  it("lets a specific, balanced case through", () => expect(objections(good, "BUY", 100, [])).toEqual([]));
  it("sends back an empty, evasive or copied red team", () => {
    expect(wrong({ red_team_check: "" })).toMatch(/too thin/);
    expect(wrong({ red_team_check: "There are no major risks here that I can see, the chart looks good and the 62 score is strong across the board." })).toMatch(/waves the risk away/);
    expect(wrong({ red_team_check: good.bull_thesis })).toMatch(/repeats/);
  });
  it("stops open risks, missed share sales, a bad stop level and thin odds", () => {
    expect(wrong({ unresolved_risks: ["earnings_inside_horizon"] })).toMatch(/unresolved/);
    expect(wrong({}, [{ form: "424B5", filed: "2026-12-01" }])).toMatch(/424B5 on 2026-12-01/);
    expect(wrong({ red_team_check: good.red_team_check + " A 424B5 share offering was filed." }, [{ form: "424B5", filed: "2026-12-01" }])).toBe("");
    expect(wrong({ invalidation_price: 105 })).toMatch(/below the current price/);
    expect(wrong({ win_probability: 0.4, reward_to_risk: 1.5 })).toMatch(/edge is too small/);
    expect(kelly(0.5, 1)).toBe(0);
  });
  it("never blocks a sale", () => expect(objections({ ...good, red_team_check: "" }, "SELL", 100, [])).toEqual([]));
  it("requires the fields before anything runs", async () => {
    const r = await runTool("propose_trade", { symbol: "AAPL", action: "BUY", instrument: "equity", conviction: 70, horizon_days: 20, thesis: "x", risks: [], catalysts: [], disagrees_with_model: false, option: null, sources: [] });
    expect(r.content[0].text).toMatch(/red_team_check/);
  });
});

describe("free market data", () => {
  it("spots filings to sell securities, not routine ones", () => {
    const recent = { form: ["8-K", "424B5", "S-3ASR", "S-3", "4"], filingDate: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-01-01", "2026-12-05"] };
    expect(sellingForms(recent, "2026-09-24")).toEqual([{ form: "424B5", filed: "2026-12-02" }]);
  });
  it("turns cautious when junk-bond spreads jump", () => {
    expect(judgeRegime(100, 90, 15, { now: 3.2, before: 3 }).cautious).toBe(false);
    expect(judgeRegime(100, 90, 15, { now: 4.2, before: 3 }).cautious).toBe(true);
    expect(judgeRegime(100, 90, 15, { now: 5.5, before: null }).cautious).toBe(true);
  });
});

describe("learning from losses", () => {
  const bars = Array.from({ length: 250 }, (_, i) => { const c = 100 + i * 0.1 + (i > 235 ? (i - 235) * 3 : 0); return { t: i * 86_400_000, o: c, h: c + 1, l: c - 1, c, v: 1 }; });
  it("names what was wrong with a losing buy, and nothing on a winner", () => {
    const at = 250 * 86_400_000;
    expect(mistakesOf({ at, ret: -0.05, closedAt: at + 3_600_000 }, bars)).toEqual(expect.arrayContaining(["bought when overbought", "bought far above the 50-day average", "stopped out within two days"]));
    expect(mistakesOf({ at, ret: 0.05 }, bars)).toEqual([]);
  });
  it("warns only when a mistake repeats", () => {
    const m = { mistakes: ["bought when overbought" as const] };
    expect(warnings([m, m])).toEqual([]);
    expect(warnings([m, m, m])[0]).toMatch(/3 of your recent losses/);
  });
});

it("keeps tool replies small without changing what they say", () => {
  expect(compact({ a: 1.23456789, b: null, t: 1797000000000 })).toBe('{"a":1.23457,"b":null,"t":1797000000000}');
});
