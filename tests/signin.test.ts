import "../src/strictSchemas";
import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RobinhoodMcp } from "../src/lib/broker/robinhood";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn() }));
vi.mock("../src/lib/native", () => ({ secrets: {}, OAUTH_REDIRECT: "http://127.0.0.1:47913/callback" }));

it("recovers from failed sign-in and validates tool schemas under strict CSP", async () => {
  const desk = new RobinhoodMcp();
  const provider = (desk as any).provider;
  const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
  const finish = vi.spyOn(StreamableHTTPClientTransport.prototype, "finishAuth").mockResolvedValue(undefined);
  const tools = [{ name:"account", description:"account", inputSchema:{type:"object"}, outputSchema:{
    type:"object", properties:{id:{type:"string"}}, required:["id"]
  }}];
  vi.spyOn(Client.prototype, "request").mockResolvedValue({tools} as any);
  try {
    for (const valid of [false,true]) {
      const nonce = provider.state();
      provider.pendingCallback = Promise.resolve({code:"fixture", state: valid ? nonce : "wrong"});
      connect.mockRejectedValueOnce(new UnauthorizedError());
      if (!valid) {
        await expect(desk.connect()).rejects.toThrow(/match/);
        expect(desk.state).toBe("error");
        expect(finish).not.toHaveBeenCalled();
        continue;
      }
      const original = globalThis.Function;
      const block = () => { throw new EvalError("CSP"); };
      globalThis.Function = new Proxy(original, {construct:block,apply:block});
      try {
        await desk.connect();
      } finally { globalThis.Function = original; }
      expect(desk.state).toBe("connected");
      expect(finish).toHaveBeenCalledWith("fixture");
      const check = (desk as any).client.getToolOutputValidator("account");
      expect(check({id:"test"}).valid).toBe(true);
      expect(check({id:5}).valid).toBe(false);
    }
  } finally { vi.restoreAllMocks(); }
});
