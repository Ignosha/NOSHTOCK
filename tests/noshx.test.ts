import { describe, expect, it } from "vitest";
import { memoryBrief, scorecard, type Memory } from "../src/lib/noshx/memory";
import { DESK_TOOLS, mcpTools, runTool } from "../src/lib/noshx/tools";

const call = (action: "BUY" | "AVOID", conviction: number, excess: number) => ({
  at: 0, symbol: "X", action, conviction, horizonDays: 30, disagreedWithModel: false,
  priceThen: 100, priceNow: 100 * (1 + excess), ret: excess, spyRet: 0, excess,
  right: action === "BUY" ? excess > 0 : excess < 0, matured: true,
});

describe("Nosh X memory", () => {
  const m: Memory = {
    calls: [call("BUY", 80, 0.05), call("BUY", 80, -0.02), call("AVOID", 50, -0.04), call("BUY", 40, 0.01)],
    trades: [{ at: 0, symbol: "X", venue: "paper", origin: "analyst", quantity: 10, entry: 100, exit: 110, closed: true, ret: 0.1, pnl: 100 }],
    lessons: [{ at: 0, text: "Avoid buying into earnings.", tags: [] }],
    readAt: 0,
    unfilled: [],
  };
  it("scores calls against SPY by conviction", () => {
    const s = scorecard(m);
    expect(s.scoredCalls).toBe(4);
    expect(s.hitRate).toBe(0.75);
    expect(s.highConvHit).toBe(0.5);
    expect(s.lowConvHit).toBe(1);
    expect(s.totalPnl).toBe(100);
  });
  it("puts the record and lessons into the brief", () => {
    const b = memoryBrief(m);
    expect(b).toContain("hit rate vs SPY 75.0%");
    expect(b).toContain("Avoid buying into earnings.");
  });
  it("says so when there is no record", () => {
    expect(memoryBrief({ calls: [], trades: [], lessons: [], readAt: 0, unfilled: [] })).toMatch(/none yet/);
  });
});

describe("Nosh X tools", () => {
  it("exposes unique tools with object schemas", () => {
    const t = mcpTools();
    expect(new Set(t.map((x) => x.name)).size).toBe(DESK_TOOLS.length);
    for (const x of t) expect((x.inputSchema as any).type).toBe("object");
    expect(t.map((x) => x.name)).toContain("propose_trade");
  });
  it("rejects bad arguments without running the tool", async () => {
    const r = await runTool("propose_trade", { symbol: "AAPL" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Invalid arguments/);
  });
  it("reports unknown tools", async () => {
    expect((await runTool("nope", {})).isError).toBe(true);
  });
});
