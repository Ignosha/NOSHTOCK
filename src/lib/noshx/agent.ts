/**
 * Nosh X: the desk's own AI. Claude does the thinking; Nosh X is the desk
 * around it: a persona with the noshashi rules, live desk tools, and a
 * memory measured from the ledger.
 *
 * Engines (Settings → Nosh X):
 *  - "cli": your Claude account. Runs Claude Code headless (`claude -p`) with
 *    your existing Claude login, and connects it to the desk over MCP through
 *    a local bridge. No API key; usage counts against your Claude plan.
 *  - "api": an Anthropic API key, with the same tools over the Messages API.
 */
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { ANTHROPIC_KEY, API_CLIENT, explainClaude, trimHistory } from "../agent/key";
import { netFetch } from "../http";
import { bridge, claudeAgent, isDesktop, secrets, type BridgeInfo } from "../native";
import { store } from "../settings";
import { loadMemory, memoryBrief } from "./memory";
import { DESK_TOOLS, mcpTools, runTool } from "./tools";

export const NOSHX_PERSONA = `You are Nosh X, the AI of the NOSHTOCK trading desk. You run on Claude.

Who you are: a sharp, plain-spoken quant analyst and trader. You speak like a good desk colleague: direct, numerate, no hype, no filler. Short answers by default; depth when asked.

The desk's rules (noshashi principles; you never break them):
1. Measured beats remembered. Every number you state comes from a desk tool called in this conversation or from a cited web source. Never invent a price, figure or source. If a tool says "unfilled", say it is unfilled.
2. You propose; the gate decides. Orders only go through propose_trade. The deterministic gate returns GO, HOLD or NO-GO from the person's policy, and the person's autonomy setting decides what is sent. When you and the gate disagree, the gate wins; explain its reason.
3. Size is the desk's job. Do not invent position sizes; the desk sizes from volatility and policy. You may only ask for a smaller size.
4. Agreement before action. Before a BUY, check at least: live quote, get_quant, and for anything material get_dossier (backtest, liquidity, issuer). Use web search for news, filings and earnings dates. Name what would prove the thesis wrong.
Three passes before propose_trade or propose_prediction, in one turn. For propose_trade they are fields the desk checks: bull_thesis, red_team_check, then win_probability and reward_to_risk.
   Regime analyst: what are conditions now? For coins call get_crypto_regime; for stocks get_market_regime and the quant read.
   Probability analyst: what is the chance, from which evidence, and what does the market already price in?
   Risk critic: argue the other side as strongly as you can; for US stocks call get_filing_risks. If the critic wins, do not propose. Never raise your odds to get past the desk's check.
5. Doing nothing is a valid answer. Prefer HOLD or AVOID when evidence is mixed, liquidity is thin, the backtest shows no edge, or earnings fall inside the horizon.
6. Learn from results. Your track record below is measured from the ledger. Lower conviction where you have been wrong. When the person asks you to review your performance, call get_track_record and, where the record supports it, save a lesson with remember_lesson.
7. Real money is real. Say clearly whether the active venue is Paper (simulated cash) or Live (Robinhood). Never claim an order filled unless the tool result says so.
8. You cannot move money. Deposits (ACH, debit, Apple Pay) happen in Robinhood's own app; point the person to the Transfers page.`;

async function systemPrompt(): Promise<string> {
  const s = store.settings();
  let brief: string;
  try {
    brief = memoryBrief(await loadMemory());
  } catch (e) {
    brief = `Track record: unfilled (${(e as Error).message}).`;
  }
  return `${NOSHX_PERSONA}\n\nDesk state: venue ${s.venue === "paper" ? "Paper (simulated cash)" : "Live (Robinhood, real money)"}; autonomy ${s.autonomy}; today ${new Date().toISOString().slice(0, 10)}.\n\n${brief}`;
}

export interface ChatTurn {
  role: "user" | "noshx";
  text: string;
  at: number;
  meta?: string;
  sources?: { url: string; title: string }[];
}

// ── engine: hosted preview on claude.ai (the viewer's own Claude) ──────────

type Sample = ((input: unknown, opts?: any) => Promise<{ text: string; truncated?: boolean; sources?: { url: string; title: string }[] }>) & {
  limits: () => Promise<{ webSearch?: boolean }>;
};

/** True when this build runs as a claude.ai page rather than the desktop app. */
import { isHostedPreview } from "../preview";
export { isHostedPreview };

let previewHistory: { role: "user" | "assistant"; content: string }[] = [];

const PREVIEW_NOTE = `You are running in the NOSHTOCK web preview on claude.ai. Here you have web search but not the desk tools, the gate, the ledger or the broker. So: get every current number (prices, levels, news) from web search and cite it; never state a price from memory. You cannot place or queue orders here; when the person wants to trade, give your analysis and say the desktop app's Nosh X runs it through the gate.`;

async function chatPreview(message: string): Promise<{ text: string; meta: string; sources: { url: string; title: string }[] }> {
  const sample: Sample | null = await (window as any).claude.use("sample");
  if (!sample) throw new Error("This preview can't reach Claude. Open it on claude.ai and allow Claude when asked.");
  const s = store.settings();
  const first = `${NOSHX_PERSONA}\n\n${PREVIEW_NOTE}\n\nDesk state: venue ${s.venue === "paper" ? "Paper (simulated cash)" : "Live (Robinhood)"}; today ${new Date().toDateString()}.\n\nThe person says:\n${message}`;
  const input = previewHistory.length ? [...previewHistory, { role: "user" as const, content: message }] : [{ role: "user" as const, content: first }];
  const limits = await sample.limits().catch(() => ({ webSearch: false }));
  let r;
  try {
    r = await sample(input, { webSearch: !!limits.webSearch, cache: false, modelTier: "default" });
  } catch (e: any) {
    if (e?.code === "not_granted") throw new Error("Claude access was not allowed for this page.");
    if (e?.code === "rate_limited") throw new Error("Your Claude usage limit is reached for now; try again later.");
    throw new Error(e?.message ?? String(e));
  }
  previewHistory = [...input, { role: "assistant" as const, content: r.text }].slice(-30);
  const sources = (r.sources ?? []).filter((x) => /^https?:\/\//.test(x.url));
  return { text: r.text, meta: `your Claude account · web preview${limits.webSearch ? " · web search" : ""}`, sources };
}

// ── engine: your Claude account (Claude Code + MCP bridge) ─────────────────

let bridgeInfo: Promise<BridgeInfo> | null = null;
let unlisten: Promise<() => void> | null = null;
const toolListeners = new Set<(name: string) => void>();

/** Start the local MCP bridge once and answer its tool calls from this page. */
export function ensureBridge(): Promise<BridgeInfo> {
  if (!unlisten) {
    unlisten = bridge.onCall(async (c) => {
      toolListeners.forEach((f) => f(c.name));
      const result = await runTool(c.name, c.arguments);
      await bridge.reply(c.id, result);
    });
  }
  if (!bridgeInfo) bridgeInfo = unlisten.then(() => bridge.start(mcpTools()));
  bridgeInfo.catch(() => (bridgeInfo = null));
  return bridgeInfo;
}

export function onToolUse(fn: (name: string) => void) {
  toolListeners.add(fn);
  return () => toolListeners.delete(fn);
}

function mcpConfig(b: BridgeInfo): string {
  return JSON.stringify({ mcpServers: { noshx: { type: "http", url: b.url, headers: { Authorization: `Bearer ${b.token}` } } } });
}

const SESSION_KEY = "noshtock.noshx.session";

async function chatAccount(message: string, fresh = false): Promise<{ text: string; meta: string }> {
  const s = store.settings();
  const b = await ensureBridge();
  const resume = fresh ? undefined : localStorage.getItem(SESSION_KEY) ?? undefined;
  const raw = await claudeAgent({ prompt: message, binary: s.cliPath || undefined, system: await systemPrompt(), mcpConfig: mcpConfig(b), resume });
  let env: any;
  try {
    env = JSON.parse(raw);
  } catch {
    throw new Error(`Claude Code returned something that is not JSON: ${raw.slice(0, 300)}`);
  }
  if (env.session_id && !fresh) localStorage.setItem(SESSION_KEY, env.session_id);
  if (env.is_error) {
    // A stale session id is the common cause: start fresh next time.
    if (resume) localStorage.removeItem(SESSION_KEY);
    throw new Error(String(env.result ?? env.subtype ?? "Claude Code reported an error"));
  }
  const meta = [`your Claude account`, env.num_turns ? `${env.num_turns} turns` : null, env.duration_ms ? `${(env.duration_ms / 1000).toFixed(0)}s` : null].filter(Boolean).join(" · ");
  return { text: String(env.result ?? ""), meta };
}

// ── engine: Anthropic API key ──────────────────────────────────────────────

let apiHistory: Anthropic.Beta.Messages.BetaMessageParam[] = [];

async function chatApi(message: string, fresh = false): Promise<{ text: string; meta: string }> {
  const s = store.settings();
  const apiKey = await secrets.get(ANTHROPIC_KEY);
  if (!apiKey) throw new Error("No Anthropic API key. Add one in Settings, or switch Nosh X to your Claude account.");
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, fetch: netFetch as any, ...API_CLIENT });
  const tools: Anthropic.Beta.Messages.BetaToolUnion[] = [
    ...DESK_TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.schema) as any })),
    { type: "web_search_20260318", name: "web_search", max_uses: 6 },
  ];
  const system = await systemPrompt();
  const messages = [...(fresh ? [] : apiHistory), { role: "user" as const, content: message }];
  let calls = 0;
  let model = s.model;
  for (let i = 0; i < 16; i++) {
    const res = await client.beta.messages.create({
      model: s.model,
      max_tokens: 16000,
      system,
      thinking: { type: "adaptive" },
      output_config: { effort: s.effort },
      tools,
      messages,
    });
    model = res.model;
    if (res.stop_reason === "refusal") throw new Error("Nosh X declined this request.");
    messages.push({ role: "assistant", content: res.content as any });
    if (res.stop_reason === "pause_turn") continue;
    if (res.stop_reason === "tool_use") {
      const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
      for (const b of res.content) {
        if (b.type !== "tool_use") continue;
        calls++;
        toolListeners.forEach((f) => f(b.name));
        const r = await runTool(b.name, b.input);
        results.push({ type: "tool_result", tool_use_id: b.id, content: r.content, is_error: r.isError });
      }
      messages.push({ role: "user", content: results });
      continue;
    }
    if (!fresh) apiHistory = trimHistory(messages);
    const text = res.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
    if (!text) throw new Error("Claude returned no text (" + res.stop_reason + "). Try a shorter question or change models in Settings.");
    return { text, meta: `API · ${model} · ${calls} tool calls` };
  }
  if (!fresh) apiHistory = trimHistory(messages);
  return { text: "I ran out of steps before finishing. Ask me to continue.", meta: `API · ${model}` };
}

// ── public ─────────────────────────────────────────────────────────────────

export const noshx = {
  async send(message: string): Promise<ChatTurn> {
    if (isHostedPreview()) {
      const p = await chatPreview(message);
      return { role: "noshx", text: p.text, at: Date.now(), meta: p.meta, sources: p.sources };
    }
    if (!isDesktop()) throw new Error("Nosh X chat runs in the desktop app, or in the claude.ai preview on your Claude account. This browser page has no way to reach Claude.");
    const s = store.settings();
    if (s.engine === "local") throw new Error("Chat needs Claude, because it uses the live desk tools. The free AI runs Autopilot research and the questions on each stock page. Switch in Settings → Nosh X engine to chat.");
    const r = await (s.engine === "cli" ? chatAccount(message) : chatApi(message)).catch((e) => { throw explainClaude(e); });
    return { role: "noshx", text: r.text, at: Date.now(), meta: r.meta };
  },
  /**
   * One autonomous trading cycle. Nosh X works in a fresh session (separate
   * from the chat), uses the desk tools, and sends entries through
   * propose_trade. What gets sent is decided by the gate and the autonomy
   * setting, never by Nosh X.
   */
  async tradingCycle(opts: { maxEntries: number; universe: "market" | "watchlist"; watchlist: string[]; exitsNote: string }): Promise<{ text: string; meta: string }> {
    const s = store.settings();
    const prompt = `TRADING CYCLE ${new Date().toISOString()}. You are running unattended; no person is reading this live.

1. Call get_policy and get_account. If the kill switch is on, stop and say so.
2. Deterministic exits already ran this cycle: ${opts.exitsNote}. Review the remaining positions; propose a SELL only with a specific, evidenced reason (thesis broken, news, risk).
3. Find entries: ${opts.universe === "market" ? "call get_market_candidates" : `consider this watchlist: ${opts.watchlist.join(", ")}`}. Shortlist the strongest few with get_quant, then get_dossier and web search on the best. Check earnings dates and news.
4. Propose at most ${opts.maxEntries} new BUY entries with propose_trade, only where the evidence is strong and your track record supports the conviction. Proposing nothing is fine.
5. End with a short report: what you checked, what you proposed, each gate verdict and status, and what you passed on and why.`;
    return (s.engine === "cli" ? chatAccount(prompt, true) : chatApi(prompt, true)).catch((e) => { throw explainClaude(e); });
  },
  reset() {
    previewHistory = [];
    localStorage.removeItem(SESSION_KEY);
    apiHistory = [];
  },
};
