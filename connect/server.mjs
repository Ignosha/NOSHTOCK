/**
 * NOSHTOCK Connect: a read-only MCP server (stdio) for Claude's desktop app.
 * One tool, noshtock_research: the desk's quant signal plus a walk-forward
 * backtest of that signal against holding the same stock, from Yahoo Finance
 * daily prices. It never places trades and writes no files.
 *
 * Built into an .mcpb bundle by scripts/build-connect.mjs, which compiles the
 * app's own src/lib/quant code into it so the two can't drift apart.
 */
import { createInterface } from "node:readline";
import { computeSignal } from "../src/lib/quant/signals";
import { backtest } from "../src/lib/quant/backtest";

var tool = {
  name: "noshtock_research",
  description: "Historical US stock signal and walk-forward comparison vs holding the same ticker. Includes costs and drawdown. Never places trades.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  inputSchema: { type: "object", properties: { symbol: { type: "string", pattern: "^[A-Za-z][A-Za-z.-]{0,9}$" } }, required: ["symbol"], additionalProperties: false }
};
async function history(symbol) {
  const response = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + symbol + "?range=5y&interval=1d", {
    headers: { "User-Agent": "Mozilla/5.0 NOSHTOCK/0.1" },
    signal: AbortSignal.timeout(15e3),
    redirect: "error"
  });
  if (!response.ok) throw Error("Unavailable");
  const r = (await response.json()).chart.result[0];
  if (r.meta.symbol !== symbol || r.meta.currency !== "USD") throw Error("Unsupported");
  const q = r.indicators.quote[0];
  return r.timestamp.map((t, i) => ({ t: t * 1e3, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] })).filter((b) => Object.values(b).every(Number.isFinite) && Math.min(b.o, b.h, b.l, b.c) > 0 && b.t < Date.now() - 864e5);
}
async function research(args) {
  if (typeof args?.symbol !== "string" || !/^[A-Za-z][A-Za-z.-]{0,9}$/.test(args.symbol) || Object.keys(args).length !== 1)
    throw Error("Invalid ticker");
  const symbol = args.symbol.toUpperCase();
  const [bars, spy] = await Promise.all([history(symbol), history("SPY")]);
  const result = backtest(bars, spy, { step: 5, costBps: 5 });
  if (!result || spy.length < 292) throw Error("Insufficient history");
  const { equity, ...stats } = result;
  const stress = backtest(bars, spy, { step: 5, costBps: 25 });
  return {
    symbol,
    source: "Yahoo Finance daily prices",
    asOf: new Date(bars.at(-1).t).toISOString(),
    signal: computeSignal(symbol, bars, spy).composite,
    stats,
    excessReturn: stats.strategyReturn - stats.buyHoldReturn,
    returnAt25bps: stress.strategyReturn,
    limitations: "Returns are fractions. Same stock buy-and-hold benchmark. SPY is a factor input. Rebalance every five sessions with same-close fills. Excludes taxes, dividends and actual execution. Historical only."
  };
}
var reply = (id, result, error) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result, error }));
var content = (text) => [{ type: "text", text }];
async function main() {
  for await (const line of createInterface({ input: process.stdin })) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      reply(null, void 0, { code: -32700, message: "Invalid JSON" });
      continue;
    }
    if (m?.id == null) continue;
    const { id, method, params } = m;
    if (method === "initialize") reply(id, { protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"].includes(params?.protocolVersion) ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "noshtock-connect", version: "0.1.0" } });
    else if (method === "ping") reply(id, {});
    else if (method === "tools/list") reply(id, { tools: [tool] });
    else if (method === "tools/call" && params?.name === tool.name) {
      try {
        reply(id, { content: content(JSON.stringify(await research(params.arguments))) });
      } catch {
        reply(id, { isError: true, content: content("Check the US ticker. Price history may be unavailable, rate-limited or too short.") });
      }
    } else reply(id, void 0, { code: -32601, message: "Unsupported method or tool" });
  }
}
main();
