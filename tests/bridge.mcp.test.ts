/**
 * The Nosh X bridge must speak MCP the way Claude Code does. This drives the
 * native bridge (examples/bridge_echo) with the official MCP client over
 * Streamable HTTP. Skipped when the example has not been built.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const bin = resolve(__dirname, "../src-tauri/target/debug/examples/bridge_echo");
const run = existsSync(bin) ? describe : describe.skip;

run("Nosh X MCP bridge", () => {
  let child: ChildProcess;
  let url = "";
  let token = "";

  beforeAll(async () => {
    child = spawn(bin);
    [url, token] = await new Promise<string[]>((ok, bad) => {
      child.stdout!.once("data", (d) => ok(String(d).trim().split(" ")));
      child.once("error", bad);
    });
  });
  afterAll(() => child?.kill());

  it("lists and calls tools with the bearer token", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo"]);
    const r: any = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(r.content[0].text).toBe("echo:hi");
    await client.close();
  });

  it("refuses requests without the token", async () => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(401);
  });
});
