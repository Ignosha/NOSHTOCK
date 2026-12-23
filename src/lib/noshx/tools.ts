/**
 * The desk tools Nosh X can call. Each reads live data or goes through the
 * gate; none can place an order directly. The same list is served to Claude
 * Code over MCP (your Claude account) and to the Messages API (API key).
 */
import { z } from "zod";
import { ProposalSchema } from "../agent/analyst";
import { policySummary, submitProposal } from "../agent/autopilot";
import { buildDossier, forAnalyst } from "../agent/dossier";
import { sweep } from "../agent/sweep";
import { readAccount, readOtherAccounts } from "../desk";
import { atmIv, daysToExpiry, expectedMove, getChain } from "../market/cboe";
import { allCoins, marketsFor, marketsPage } from "../market/crypto";
import { getDaily, getQuote, news, search } from "../market/yahoo";
import { nativeLedger } from "../native";
import { computeSignal } from "../quant/signals";
import { cryptoReport, engineStatus, institutions, polymarketOdds, eventMarkets, eventsState, macroData, proposeEvent } from "../events";
import { cikFor, offerings } from "../market/sec";
import { insiderBuyers } from "../agent/insiders";
import { regime } from "../agent/marketState";
import { DebateFields, objections } from "./debate";
import { store } from "../settings";
import { addLesson, loadMemory, memoryBrief, scorecard } from "./memory";

export interface DeskTool {
  name: string;
  description: string;
  schema: z.ZodObject<any>;
  run: (args: any) => Promise<unknown>;
}

const sym = z.string().min(1).max(20).describe("Ticker as Yahoo spells it: AAPL, BRK-B, BTC-USD, ES=F, 7203.T");

const proposal = ProposalSchema.shape.proposals.element;

export const DESK_TOOLS: DeskTool[] = [
  {
    name: "get_quote",
    description: "Live quote for any stock, ETF, index, future or crypto pair: price, change, exchange, and when the source set the price.",
    schema: z.object({ symbol: sym }),
    run: async ({ symbol }) => getQuote(symbol),
  },
  {
    name: "search_symbols",
    description: "Find tickers by company or coin name.",
    schema: z.object({ query: z.string().min(1) }),
    run: async ({ query }) => (await search(query)).slice(0, 12),
  },
  {
    name: "get_quant",
    description: "The desk's 7-factor quant read on a symbol from 2 years of daily bars: composite score (-100..100), stance, each factor, ATR, volatility, RSI, beta vs SPY.",
    schema: z.object({ symbol: sym }),
    run: async ({ symbol }) => {
      const [d, spy] = await Promise.all([getDaily(symbol, "2y"), getDaily("SPY", "2y").catch(() => null)]);
      const s = computeSignal(symbol, d.bars, spy?.bars);
      return { ...s, factors: s.factors.map((f) => ({ factor: f.label, reading: f.display, score: f.score })) };
    },
  },
  {
    name: "get_dossier",
    description: "Full research dossier for one symbol: live quote, quant factors, walk-forward backtest of the desk's signal, liquidity, desk position sizing, SEC issuer facts, headlines and an options read. Slower; use for a symbol you are seriously considering.",
    schema: z.object({ symbol: sym }),
    run: async ({ symbol }) => {
      const s = store.settings();
      const p = store.policy();
      const acct = await readAccount().catch(() => null);
      return forAnalyst(await buildDossier(symbol, { policy: p, equity: acct?.equity ?? null, secContact: s.secContact, withOptions: true }));
    },
  },
  {
    name: "get_news",
    description: "Latest headlines for a symbol with publisher, date and link.",
    schema: z.object({ symbol: sym }),
    run: async ({ symbol }) => news(symbol, 10),
  },
  {
    name: "get_options",
    description: "Options read for an underlying (Cboe, delayed): expirations, ATM implied vol and expected move for the chosen expiry, and the contracts nearest the money.",
    schema: z.object({ symbol: sym, expiration: z.string().optional().describe("YYYY-MM-DD; nearest with at least 7 days if omitted") }),
    run: async ({ symbol, expiration }) => {
      const ch = await getChain(symbol);
      const exps = [...new Set(ch.contracts.map((c) => c.expiration))].sort();
      const exp = expiration && exps.includes(expiration) ? expiration : exps.find((e) => daysToExpiry(e) >= 7) ?? exps[0];
      const near = ch.contracts
        .filter((c) => c.expiration === exp)
        .sort((a, b) => Math.abs(a.strike - ch.underlyingPrice) - Math.abs(b.strike - ch.underlyingPrice))
        .slice(0, 12)
        .map((c) => ({ occ: c.occ, type: c.type, strike: c.strike, bid: c.bid, ask: c.ask, iv: c.iv, delta: c.delta, openInterest: c.openInterest, volume: c.volume }));
      return { underlying: symbol, price: ch.underlyingPrice, readAt: ch.readAt, source: ch.source, expirations: exps.slice(0, 16), expiration: exp, atmIv: atmIv(ch, exp), expectedMove: expectedMove(ch, exp), nearTheMoney: near };
    },
  },
  {
    name: "get_crypto_market",
    description: "Crypto market from CoinGecko: a page of coins ranked by market cap, or coins matching a search across every listed asset.",
    schema: z.object({ page: z.number().int().min(1).max(80).optional(), query: z.string().optional() }),
    run: async ({ page, query }) => {
      if (query) {
        const t = query.toLowerCase();
        const ids = (await allCoins()).coins.filter((c) => c.symbol.toLowerCase() === t || c.name.toLowerCase().includes(t)).slice(0, 25).map((c) => c.id);
        return (await marketsFor(ids)).map(({ spark7d, ...r }) => r);
      }
      return (await marketsPage(page ?? 1, 50)).map(({ spark7d, ...r }) => r);
    },
  },
  {
    name: "get_market_candidates",
    description: "Best candidates from the desk's latest full-market quant sweep, filtered by the policy's liquidity, price and score floors.",
    schema: z.object({ n: z.number().int().min(1).max(50).optional() }),
    run: async ({ n }) => {
      const s = store.settings();
      const p = store.policy();
      const rows = sweep.candidates({ n: n ?? 15, minAdv: s.minAdvDollars, minPrice: p.minPrice, minScore: p.minCompositeScore });
      return rows.length ? rows : { unfilled: "No fresh sweep yet. The person can start it on the All stocks page; meanwhile use get_quant on specific symbols." };
    },
  },
  {
    name: "get_account",
    description: "The active account (paper or live Robinhood): equity, cash, positions with average cost, and the venue.",
    schema: z.object({}),
    run: async () => readAccount(),
  },
  {
    name: "get_crypto_regime",
    description: "Live crypto conditions for one coin: Coinbase spread and depth, BTC 4-hour trend, Kraken futures funding and open interest, Fear & Greed, and total value locked. A null reading is unknown, not neutral.",
    schema: z.object({ coin: z.string().min(2).max(10).describe("BTC, ETH, SOL ...") }),
    run: async ({ coin }) => cryptoReport(coin, null),
  },
  {
    name: "get_market_regime",
    description: "Is the stock market healthy? SPY against its 50-day average, VIX, junk-bond spreads and the Treasury yield curve, from free official data. Check before any stock BUY.",
    schema: z.object({}),
    run: async () => ({ ...(await regime()), readings: await macroData() }),
  },
  {
    name: "get_filing_risks",
    description: "Red team helper for one US stock: SEC filings to sell new securities in the last 90 days (S-3, 424B5 and similar), and how many insiders bought with their own money in the last 30 days.",
    schema: z.object({ symbol: sym }),
    run: async ({ symbol }) => {
      const contact = store.settings().secContact;
      if (!contact) return { unfilled: "The person has not set an SEC contact email in Settings." };
      const [sales, insiders] = await Promise.allSettled([offerings(symbol, contact), insiderBuyers(symbol, contact)]);
      const read = <T,>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : { unfilled: (r.reason as Error).message });
      return { offerings90d: read(sales), insiderBuyers30d: read(insiders) };
    },
  },
  {
    name: "get_event_markets",
    description: "Open Kalshi contracts in one series with live bid and ask, for example KXHIGHMIA (Miami daily high), KXFED or KXCPI. Also returns the latest official CPI, fed funds and unemployment.",
    schema: z.object({ series: z.string().min(2).max(40) }),
    run: async ({ series }) => ({ markets: (await eventMarkets(series)).slice(0, 60), macro: await macroData() }),
  },
  {
    name: "get_polymarket_odds",
    description: "What Polymarket's crowd thinks, for comparing with a Kalshi price. Check that the question, date and settlement rule really match before treating a gap as an edge. Read only.",
    schema: z.object({ search: z.string().min(2).max(100) }),
    run: async ({ search }) => polymarketOdds(search),
  },
  {
    name: "get_institutional_ownership",
    description: "Every institution reporting a stock on SEC Form 13F last quarter: how many, total shares and value, the 20 largest, and money in options. Up to 45 days old after the quarter ends. Check that the issuer name returned is the right company.",
    schema: z.object({ ticker: z.string().min(1).max(10) }),
    run: async ({ ticker }) => { const contact = store.settings().secContact; return institutions((await cikFor(ticker, contact)).title, contact); },
  },
  {
    name: "get_desk_telemetry",
    description: "The always-on engine: feed health, whether new orders are stopped and why, market state per coin, order book pressure, lead-lag, slippage, and the opportunities it has found.",
    schema: z.object({}),
    run: async () => engineStatus(),
  },
  {
    name: "get_event_record",
    description: "The desk's predictions, results, Brier score and calibration.",
    schema: z.object({}),
    run: async () => eventsState(),
  },
  {
    name: "propose_prediction",
    description: "Submit your probability that a Kalshi contract resolves YES. The gate calibrates it, needs an edge above 15 points, sizes it by quarter-Kelly and rests a maker order, on paper unless the person switched live on. Do the three passes first.",
    schema: z.object({ ticker: z.string().min(3).max(80), probability_yes: z.number().min(0).max(1), reason: z.string().min(20).max(300).describe("Evidence for, and the strongest case against") }),
    run: async ({ ticker, probability_yes, reason }) => (await proposeEvent(await readAccount().catch(() => null), ticker, probability_yes, reason)).log,
  },
  {
    name: "get_other_accounts",
    description: "The person's other Robinhood accounts, such as investing: value and holdings. Read-only context for concentration and overlap; the desk cannot trade in them.",
    schema: z.object({}),
    run: async () => readOtherAccounts(),
  },
  {
    name: "get_policy",
    description: "The person's risk policy the gate enforces, plus autonomy mode and kill-switch state.",
    schema: z.object({}),
    run: async () => ({ policy: policySummary(store.policy()), autonomy: store.settings().autonomy, venue: store.settings().venue, killSwitch: store.killSwitch() }),
  },
  {
    name: "read_ledger",
    description: "Recent ledger entries: gate decisions, executions, research, lessons. Use to explain what the desk did and why.",
    schema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
    run: async ({ limit }) => {
      const recs = await nativeLedger.read(limit ?? 30);
      return recs.map((r) => {
        let p: any = null;
        try {
          p = JSON.parse(r.payload);
        } catch {
          /* raw */
        }
        if (p?.kind === "decision") {
          const d = p.decision;
          return { seq: r.seq, at: new Date(r.ts).toISOString(), kind: "decision", symbol: d.intent.symbol, side: d.intent.side, quantity: d.intent.quantity, verdict: d.verdict, receipt: d.receipt, blocking: d.rules.filter((x: any) => x.result !== "GO").map((x: any) => `${x.label}: ${x.reason}`) };
        }
        return { seq: r.seq, at: new Date(r.ts).toISOString(), ...p };
      });
    },
  },
  {
    name: "get_track_record",
    description: "Your own measured record on this desk: past calls scored against SPY, trades marked to market, hit rates by conviction, and your saved lessons.",
    schema: z.object({}),
    run: async () => {
      const m = await loadMemory(true);
      return { brief: memoryBrief(m), scorecard: scorecard(m), recentCalls: m.calls.slice(-20), trades: m.trades.slice(-20), unfilled: m.unfilled };
    },
  },
  {
    name: "remember_lesson",
    description: "Save a short lesson learned from your track record (e.g. 'my high-conviction BUYs before earnings underperformed'). It is written to the ledger and shown to you in every later session. Only save lessons backed by the record.",
    schema: z.object({ text: z.string().min(8).max(600), tags: z.array(z.string()).max(6).optional() }),
    run: async ({ text, tags }) => addLesson(text, tags ?? []),
  },
  {
    name: "propose_trade",
    description:
      "Propose an order. The desk sizes it from volatility and policy, the deterministic gate returns GO / HOLD / NO-GO, and the person's autonomy setting decides: observe (record only), propose (queued for the person's approval) or autopilot (GO orders are sent). You cannot bypass the gate. A BUY must carry both sides of the argument: the desk sends it back if red_team_check is empty or generic, if a risk is unresolved, or if the odds after the red team leave no edge. SELL closes an existing position. Returns the verdict and any rules that did not pass.",
    schema: proposal.extend({ ...DebateFields, quantity: z.number().positive().optional().describe("Optional smaller size than the desk's sizing; never larger") }),
    run: async ({ quantity, bull_thesis, invalidation_price, red_team_check, unresolved_risks, win_probability, reward_to_risk, ...pr }) => {
      const debate = { bull_thesis, invalidation_price, red_team_check, unresolved_risks, win_probability, reward_to_risk };
      if (pr.action === "BUY") {
        const contact = store.settings().secContact;
        const [q, sales] = await Promise.all([getQuote(pr.symbol), contact && pr.instrument === "equity" ? offerings(pr.symbol, contact).catch(() => []) : []]);
        const wrong = objections(debate, pr.action, q.price, sales);
        if (wrong.length) {
          await nativeLedger.append({ kind: "noshx-sent-back", symbol: pr.symbol, debate, wrong });
          return { verdict: "SENT BACK", status: "nothing was sent to the gate", fix: wrong };
        }
      }
      return submitProposal({ ...pr, debate } as typeof pr, quantity);
    },
  },
];

/** MCP tool descriptors for tools/list. */
export function mcpTools() {
  return DESK_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.schema) }));
}

const MAX_RESULT = 60_000;

/** Small replies stretch a Claude plan further: no layout spaces, and six significant digits are plenty. */
export function compact(x: unknown): string {
  return JSON.stringify(x, (_k, v) => (typeof v === "number" && !Number.isInteger(v) ? Number(v.toPrecision(6)) : v)) ?? "null";
}

/** Run one tool and shape the reply as an MCP CallToolResult. */
export async function runTool(name: string, args: unknown): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const t = DESK_TOOLS.find((x) => x.name === name);
  if (!t) return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
  const parsed = t.schema.safeParse(args ?? {});
  if (!parsed.success) return { content: [{ type: "text", text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}` }], isError: true };
  try {
    const out = await t.run(parsed.data);
    let text = compact(out);
    if (text.length > MAX_RESULT) text = text.slice(0, MAX_RESULT) + "\n…(truncated)";
    return { content: [{ type: "text", text }] };
  } catch (e) {
    // A source that cannot be reached is reported, never filled in.
    return { content: [{ type: "text", text: `unfilled: ${(e as Error).message}` }], isError: true };
  }
}
