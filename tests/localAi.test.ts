import { beforeEach, expect, it, vi } from "vitest";
import { applyReview, FREE_AI, localJson, localModels, rankFree, ReviewSchema } from "../src/lib/agent/local";
import { research, type Proposal } from "../src/lib/agent/analyst";
import { tradableProducts } from "../src/lib/broker/products";
import { netFetch } from "../src/lib/http";
import { DEFAULT_SETTINGS } from "../src/lib/settings";

import { opencodeRun } from "../src/lib/native";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn() }));
vi.mock("../src/lib/native", async (original) => ({ ...(await original<object>()), opencodeRun: vi.fn() }));
const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
beforeEach(() => { vi.mocked(netFetch).mockReset(); });

const buy = (symbol: string): Proposal => ({ symbol, action: "BUY", instrument: "equity", conviction: 80, horizon_days: 30, thesis: "t", risks: [], catalysts: [], disagrees_with_model: false, option: null, sources: [] });

it("a second opinion can lower conviction but never raise it", () => {
  expect(applyReview(buy("X"), { verdict: "AGREE", conviction: 95, reason: "" }).conviction).toBe(80);
  expect(applyReview(buy("X"), { verdict: "AGREE", conviction: 65, reason: "" }).conviction).toBe(65);
  expect(applyReview(buy("X"), { verdict: "OPPOSE", conviction: 90, reason: "" }).conviction).toBe(40);
});
it("lists local models only", async () => {
  vi.mocked(netFetch).mockResolvedValue(reply({ models: [{ name: "small:1b" }, { name: "big:cloud" }] }));
  expect(await localModels()).toEqual(["small:1b"]);
});
it("rejects malformed answers instead of guessing", async () => {
  vi.mocked(netFetch).mockResolvedValue(reply({ response: "buy it!" }));
  await expect(localJson("small:1b", "p", ReviewSchema)).rejects.toThrow(/JSON/);
  vi.mocked(netFetch).mockResolvedValue(reply({ response: '{"verdict":"MAYBE"}' }));
  await expect(localJson("small:1b", "p", ReviewSchema)).rejects.toThrow(/schema/);
});
it("drops proposals for symbols the local model was not shown", async () => {
  vi.mocked(netFetch).mockResolvedValue(reply({ response: JSON.stringify({ proposals: [buy("OTHER"), buy("SHOWN")], market_note: "" }) }));
  const r = await research([{ symbol: "SHOWN" }], "", { ...DEFAULT_SETTINGS, engine: "local", localModel: "small:1b" });
  expect(r.proposals.proposals.map((p) => p.symbol)).toEqual(["SHOWN"]);
});
it("prefers fast no-retention models and puts ones that train on prompts last", () => {
  expect(rankFree(["opencode/muse-contributor-free", "opencode/big-pickle", "opencode/glm-5.3-flash-free", "opencode/deepseek-v4.1-flash-free"]))
    .toEqual(["opencode/deepseek-v4.1-flash-free", "opencode/glm-5.3-flash-free", "opencode/big-pickle", "opencode/muse-contributor-free"]);
});
it("sends a hosted free model no account size or track record", async () => {
  vi.mocked(opencodeRun).mockResolvedValue("Here you go:\n```json\n" + JSON.stringify({ proposals: [buy("SHOWN")], market_note: "" }) + "\n```");
  const r = await research([{ symbol: "SHOWN", deskSizing: { notional: 777 } }], "limits\n\nTRACKRECORD", { ...DEFAULT_SETTINGS, engine: "local", localModel: "opencode/x-free" });
  expect(r.engine).toBe(FREE_AI);
  expect(r.proposals.proposals).toHaveLength(1);
  const sent = vi.mocked(opencodeRun).mock.calls[0][1];
  expect(sent).toContain("limits");
  expect(sent).not.toMatch(/777|TRACKRECORD/);
});
it("reads tradable products from the tools Robinhood offers", () => {
  const ok = tradableProducts([{ name: "place_equity_order" }, { name: "place_crypto_order" }, { name: "get_futures_quotes" }]).filter((p) => p.ok).map((p) => p.label);
  expect(ok).toEqual(["Stocks", "Crypto"]);
});
