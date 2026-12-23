import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined });
const executed: unknown[] = [];
vi.mock("../src/lib/desk", async (real) => ({
  ...(await real<typeof import("../src/lib/desk")>()),
  readAccount: async () => ({ venue: "robinhood", equity: 10, cash: 7, positions: [{ key: "BTC-USD", symbol: "BTC-USD", instrument: "crypto", quantity: 0.0001, avgCost: 40_000 }], readAt: Date.now() }),
  prepare: async (intent: any) => ({ scope: "s", signal: null, contract: null, optionId: null, decision: { intent, verdict: "GO", rules: [], receipt: "r", policyVersion: 1, decidedAt: Date.now() } }),
  execute: async (p: unknown) => (executed.push(p), { ok: true, message: "sent" }),
}));
vi.mock("../src/lib/market/yahoo", async (real) => ({ ...(await real<typeof import("../src/lib/market/yahoo")>()), getQuote: async () => ({ price: 50_000, asOf: Date.now() }) }));
vi.mock("../src/lib/native", async (real) => ({ ...(await real<typeof import("../src/lib/native")>()), notify: async () => undefined, nativeLedger: { append: async () => undefined, read: async () => [] } }));

const { answer, mask } = await import("../src/lib/chat/link");
const { CHAT_TOOLS, mcpList } = await import("../src/lib/chat/spec");
const { autopilot, ownerBlocks } = await import("../src/lib/agent/autopilot");
const { store } = await import("../src/lib/settings");
const ask = async (name: string, args = {}) => { const r = await answer(name, args); return { text: r.content[0]!.text, bad: "isError" in r }; };

afterEach(() => { memory.clear(); executed.length = 0; });

describe("what a Claude chat can do", () => {
  it("only queues a trade, even when Autopilot is set to trade by itself", async () => {
    store.saveSettings({ ...store.settings(), autonomy: "autopilot", venue: "robinhood" });
    const r = JSON.parse((await ask("noshtock_suggest_trade", { symbol: "btc-usd", side: "buy", dollars: 3, reason: "I want some" })).text);
    expect(r).toMatchObject({ status: "pending", sent: false, quantity: 0.00006 });
    expect(executed).toEqual([]);
    expect((await ask("noshtock_withdraw_suggestion", { id: r.id })).bad).toBe(false);
    expect(autopilot.queue().find((q) => q.id === r.id)!.status).toBe("rejected");
  });
  it("never sells more than is held", async () => {
    expect(JSON.parse((await ask("noshtock_suggest_trade", { symbol: "BTC-USD", side: "sell", dollars: 500, reason: "sell it" })).text).quantity).toBe(0.0001);
    expect((await ask("noshtock_suggest_trade", { symbol: "ETH-USD", side: "sell", dollars: 5, reason: "sell it" })).bad).toBe(true);
  });
  it("pauses buying and keeps a holding, without touching what a person approves", async () => {
    await ask("noshtock_pause_buying", { hours: 2 });
    await ask("noshtock_keep", { symbol: "BTC-USD", keep: true });
    expect(ownerBlocks({ origin: "core", side: "buy", symbol: "SPY" })).toMatch(/paused/);
    expect(ownerBlocks({ origin: "core", side: "sell", symbol: "SPY" })).toBe("");
    expect(ownerBlocks({ origin: "exit-rule", side: "sell", symbol: "BTC-USD" })).toMatch(/keep/);
    expect(ownerBlocks({ origin: "person", side: "sell", symbol: "BTC-USD" })).toBe("");
    await ask("noshtock_pause_buying", { hours: 0 });
    await ask("noshtock_keep", { symbol: "BTC-USD", keep: false });
    expect(store.owner()).toEqual({ pausedUntil: 0, keep: [] });
  });
  it("can stop trading but has no way to start it", async () => {
    await ask("noshtock_stop");
    expect(store.killSwitch()).toBe(true);
    expect(CHAT_TOOLS.map((t) => t.name).filter((n) => /start|resume|approve|order|buy$/.test(n))).toEqual([]);
  });
  it("refuses everything when the link is off, and bad arguments always", async () => {
    expect((await ask("noshtock_suggest_trade", { symbol: "BTC-USD", side: "buy", dollars: -3, reason: "xxx" })).bad).toBe(true);
    expect((await ask("place_order")).bad).toBe(true);
    store.saveSettings({ ...store.settings(), chatLink: false });
    expect((await ask("noshtock_stop")).bad).toBe(true);
    expect(store.killSwitch()).toBe(false);
  });
  it("masks account numbers", () => expect(mask('{"a":"123456789"}', ["123456789", ""])).toBe('{"a":"••••6789"}'));
});

describe("the Claude extension", () => {
  it("lists the app's tools, passes calls on, and says so when the app is closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "noshtock-connect-"));
    const seen: any[] = [];
    const app = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        seen.push([req.headers.authorization, JSON.parse(body).params]);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "all well" }] } }));
      });
    });
    await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
    const link = join(dir, "link.json");
    await build({ entryPoints: ["connect/server.mjs"], bundle: true, platform: "node", format: "cjs", outfile: join(dir, "server.cjs"), logLevel: "error" });
    const child = spawn(process.execPath, [join(dir, "server.cjs")], { env: { ...process.env, NOSHTOCK_LINK: link } });
    const replies = new Map<number, (x: any) => void>();
    let buffer = "";
    child.stdout.on("data", (d) => {
      const lines = (buffer += d).split("\n");
      buffer = lines.pop()!;
      for (const l of lines) { const m = JSON.parse(l); replies.get(m.id)?.(m); }
    });
    let id = 0;
    const call = (method: string, params = {}) => new Promise<any>((ok) => { replies.set(++id, ok); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
    try {
      const names = (await call("tools/list")).result.tools.map((t: any) => t.name);
      expect(names).toEqual(["noshtock_research", ...mcpList().map((t) => t.name)]);
      expect(JSON.parse(readFileSync("connect/manifest.json", "utf8")).tools.map((t: any) => t.name)).toEqual(names);
      expect((await call("tools/call", { name: "noshtock_status" })).result).toMatchObject({ isError: true });
      writeFileSync(link, JSON.stringify({ url: `http://127.0.0.1:${(app.address() as any).port}/mcp`, token: "t" }));
      expect((await call("tools/call", { name: "noshtock_status", arguments: {} })).result.content[0].text).toBe("all well");
      expect(seen).toEqual([["Bearer t", { name: "noshtock_status", arguments: {} }]]);
      writeFileSync(link, JSON.stringify({ url: "http://example.com/mcp", token: "t" }));
      expect((await call("tools/call", { name: "noshtock_status" })).result.isError).toBe(true);
      expect((await call("tools/call", { name: "place_order" })).error).toBeTruthy();
    } finally {
      child.kill();
      app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
