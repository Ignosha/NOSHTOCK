/**
 * The autopilot cycle.
 *
 *   1. Exits first: every held position is checked against its ATR stop,
 *      trailing stop and target, deterministically. No model involved.
 *   2. Candidates: the best-ranked liquid names from the full-market sweep
 *      (or the watchlist), not already held.
 *   3. Research: the analyst reads each candidate's dossier and proposes.
 *   4. Gate: every proposal becomes an order intent sized by the desk and
 *      judged GO / HOLD / NO-GO.
 *   5. Act by autonomy mode:
 *        observe   → record only
 *        propose   → queue for a person to approve
 *        autopilot → send GO orders; HOLD and NO-GO are never sent
 */
import { buildDossier, forAnalyst } from "./dossier";
import type { Proposal } from "./analyst";
import { applyReview, secondOpinion } from "./local";
import { loadMemory, memoryBrief } from "../noshx/memory";
import { sweep } from "./sweep";
import { execute, prepare, readAccount, type AccountView, type PreparedOrder } from "../desk";
import { getChain, daysToExpiry } from "../market/cboe";
import { getDaily, getQuote } from "../market/yahoo";
import { atr as atrOf } from "../quant/indicators";
import { fitQuantity } from "../quant/fit";
import { computeSignal, sizePosition } from "../quant/signals";
import { nativeLedger } from "../native";
import { paper } from "../broker/paper";
import { store } from "../settings";
import type { OrderIntent } from "../gate/gate";
import type { Policy } from "../gate/policy";

export interface QueueItem {
  id: string;
  createdAt: number;
  proposal: Proposal | null; // null for exit-rule orders
  prepared: PreparedOrder;
  status: "pending" | "sent" | "rejected" | "failed" | "recorded";
  note: string;
  stop: number | null;
  target: number | null;
}

export interface LogLine {
  t: number;
  level: "info" | "warn" | "error";
  text: string;
}

let queue: QueueItem[] = [];
let log: LogLine[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let lastMemo = "";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());

function say(level: LogLine["level"], text: string) {
  log = [...log.slice(-300), { t: Date.now(), level, text }];
  emit();
}

function intentBase(symbol: string): Pick<OrderIntent, "id" | "createdAt" | "venue" | "symbol"> {
  return { id: crypto.randomUUID(), createdAt: Date.now(), venue: store.settings().venue, symbol };
}

export function policySummary(p: Policy): string {
  return [
    `version ${p.version}`,
    `max position ${(p.maxPositionPct * 100).toFixed(0)}% of equity, max order $${p.maxOrderNotional}`,
    `risk per trade ${(p.riskPerTradePct * 100).toFixed(2)}% to a ${p.stopAtr}×ATR stop, target ${p.targetAtr}×ATR, trail ${p.trailAtr}×ATR`,
    `entries need quant composite ≥ ${p.minCompositeScore} and analyst conviction ≥ ${p.minConviction}`,
    `min price $${p.minPrice}, max realised vol ${(p.maxAnnualVol * 100).toFixed(0)}%`,
    `options ${p.allowOptions ? `enabled (long only, DTE ≥ ${p.minDte}, OI ≥ ${p.minOpenInterest})` : "disabled"}`,
    `short selling ${p.allowShort ? "allowed" : "disabled"}`,
  ].join("\n");
}

async function act(item: QueueItem) {
  const mode = store.settings().autonomy;
  const d = item.prepared.decision;
  if (mode === "observe") {
    item.status = "recorded";
    item.note = `Observe mode: ${d.verdict} recorded, not sent.`;
  } else if (mode === "autopilot" && d.verdict === "GO") {
    const r = await execute(item.prepared, { override: false, by: "autopilot", stop: item.stop, target: item.target });
    item.status = r.ok ? "sent" : "failed";
    item.note = r.message;
    say(r.ok ? "info" : "warn", r.message);
  } else if (d.verdict === "NO-GO") {
    item.status = "rejected";
    item.note = `NO-GO: ${d.rules.filter((x) => x.result === "NO-GO").map((x) => x.label).join(", ")}`;
  } else {
    item.status = "pending";
    item.note = mode === "autopilot" ? "HOLD: waiting for a person." : `${d.verdict}: waiting for approval.`;
  }
  queue = [item, ...queue].slice(0, 200);
  emit();
}

async function exitsPass(policy: Policy) {
  const acct = await readAccount();
  for (const pos of acct.positions.filter((p) => p.instrument !== "option" && p.quantity > 0)) {
    try {
      const [d, q] = await Promise.all([getDaily(pos.symbol, "1y"), getQuote(pos.symbol)]);
      const a = atrOf(d.bars, 14);
      if (!a || pos.avgCost == null) continue;
      const paperPos = acct.venue === "paper" ? paper.book().positions.find((p) => paper.key(p) === pos.key) : null;
      const recentHigh = Math.max(...d.bars.slice(-20).map((b) => b.h), q.price);
      const high = paperPos ? Math.max(paperPos.highWater, q.price) : recentHigh;
      if (paperPos) paper.mark(pos.key, q.price);
      const hardStop = paperPos?.stop ?? pos.avgCost - policy.stopAtr * a;
      const trail = high - policy.trailAtr * a;
      const stop = Math.max(hardStop, high > pos.avgCost + a ? trail : -Infinity);
      const target = paperPos?.target ?? pos.avgCost + policy.targetAtr * a;
      const sig = computeSignal(pos.symbol, d.bars);
      let why = "";
      if (q.price <= stop) why = `stop ${stop.toFixed(2)} hit`;
      else if (q.price >= target) why = `target ${target.toFixed(2)} reached`;
      else if (sig.stance === "AVOID") why = `model turned AVOID (${sig.composite})`;
      if (!why) continue;
      say("info", `Exit signal ${pos.symbol}: ${why}`);
      const prepared = await prepare({
        ...intentBase(pos.symbol),
        origin: "exit-rule",
        instrument: pos.instrument === "crypto" ? "crypto" : "equity",
        side: "sell",
        quantity: pos.quantity,
        orderType: "market",
        limitPrice: null,
        estPrice: q.price,
        thesis: `Exit rule: ${why}.`,
      });
      await act({ id: prepared.decision.intent.id, createdAt: Date.now(), proposal: null, prepared, status: "pending", note: "", stop: null, target: null });
    } catch (e) {
      say("warn", `Exit check ${pos.symbol}: ${(e as Error).message}`);
    }
  }
  return acct;
}

async function candidateSymbols(held: Set<string>): Promise<string[]> {
  const s = store.settings();
  const p = store.policy();
  if (s.universe === "market") {
    const c = sweep.candidates({ n: s.maxResearchPerCycle * 4, minAdv: s.minAdvDollars, minPrice: p.minPrice, minScore: p.minCompositeScore });
    if (c.length) return c.map((r) => r.symbol).filter((x) => !held.has(x)).slice(0, s.maxResearchPerCycle);
    say("warn", "No fresh full-market sweep yet — start the sweep on the Market page. Using the watchlist this cycle.");
  }
  // Watchlist: rank by the live composite.
  const scored = await Promise.all(
    s.watchlist.filter((x) => !held.has(x)).map(async (sym) => {
      try {
        const d = await getDaily(sym, "1y");
        return { sym, score: computeSignal(sym, d.bars).composite ?? -999 };
      } catch {
        return { sym, score: -999 };
      }
    }),
  );
  return scored.filter((x) => x.score >= p.minCompositeScore).sort((a, b) => b.score - a.score).slice(0, s.maxResearchPerCycle).map((x) => x.sym);
}

/** Spendable money: broker buying power live, cash on paper. */
const spendable = (a: AccountView) => (a.venue === "robinhood" ? a.detail?.buyingPower ?? null : a.cash);

async function proposalToIntent(pr: Proposal, acct: AccountView, policy: Policy, dossierSizing: { shares: number; stop: number; target: number } | null): Promise<{ intent: OrderIntent; stop: number | null; target: number | null } | null> {
  if (pr.action !== "BUY" && pr.action !== "SELL") return null;
  const equity = acct.equity;
  if (pr.instrument === "option" && pr.option) {
    const ch = await getChain(pr.symbol);
    const legs = ch.contracts.filter((c) => c.type === pr.option!.type && daysToExpiry(c.expiration) >= policy.minDte);
    if (!legs.length) return null;
    const exp = legs.map((c) => c.expiration).sort((a, b) => Math.abs(Date.parse(a) - Date.parse(pr.option!.expiration)) - Math.abs(Date.parse(b) - Date.parse(pr.option!.expiration)))[0];
    const c = legs.filter((x) => x.expiration === exp).sort((a, b) => Math.abs(a.strike - pr.option!.strike) - Math.abs(b.strike - pr.option!.strike))[0];
    const mid = Number(((c.bid + c.ask) / 2).toFixed(2));
    const contracts = equity && mid > 0 ? Math.floor((equity * policy.maxOptionsRiskPct) / (mid * 100)) : 0;
    if (contracts < 1) return null;
    return {
      intent: {
        ...intentBase(pr.symbol),
        origin: "analyst",
        instrument: "option",
        side: "buy",
        quantity: contracts,
        orderType: "limit",
        limitPrice: mid,
        estPrice: mid,
        option: { occ: c.occ, type: c.type, strike: c.strike, expiration: c.expiration, positionEffect: "open" },
        thesis: pr.thesis,
        conviction: pr.conviction,
      },
      stop: null,
      target: null,
    };
  }
  if (pr.action === "SELL") return null; // analyst sells of held names arrive through the exit rules
  if (!dossierSizing) return null;
  const q = await getQuote(pr.symbol);
  const crypto = /-USD$/.test(pr.symbol);
  const quantity = fitQuantity({ quantity: dossierSizing.shares, price: q.price, equity, buyingPower: spendable(acct), policy, crypto });
  if (quantity <= 0) return null;
  return {
    intent: {
      ...intentBase(pr.symbol),
      origin: "analyst",
      instrument: crypto ? "crypto" : "equity",
      side: "buy",
      quantity,
      orderType: "market",
      limitPrice: null,
      estPrice: q.price,
      thesis: pr.thesis,
      conviction: pr.conviction,
    },
    stop: dossierSizing.stop,
    target: dossierSizing.target,
  };
}

/**
 * The free driver: no AI and no usage. It buys names the quant model already
 * rates LONG, through the same sizing, gate and autonomy as everything else.
 */
async function rulesCycle(symbols: string[], acct: AccountView, policy: Policy) {
  const bench = await getDaily("SPY", "2y").then((d) => d.bars, () => undefined);
  let cash = spendable(acct);
  for (const symbol of symbols) {
    try {
      const [d, q] = await Promise.all([getDaily(symbol, "2y"), getQuote(symbol)]);
      const sig = computeSignal(symbol, d.bars, bench);
      if (sig.stance !== "LONG") {
        say("info", `${symbol}: model is ${sig.stance} (${sig.composite ?? "unfilled"}), no buy.`);
        continue;
      }
      const crypto = /-USD$/.test(symbol);
      const sized = sig.atr && acct.equity
        ? sizePosition({ ...policy, equity: acct.equity, price: q.price, atr: sig.atr, fractional: policy.allowFractional || crypto, unit: crypto ? 1e8 : 1e6 })
        : null;
      const quantity = sized ? fitQuantity({ quantity: sized.shares, price: q.price, equity: acct.equity, buyingPower: cash, policy, crypto }) : 0;
      if (!sized || quantity <= 0) {
        say("warn", `${symbol}: could not size an order (equity, buying power or price range missing or too small).`);
        continue;
      }
      const prepared = await prepare({
        ...intentBase(symbol),
        origin: "rules",
        instrument: crypto ? "crypto" : "equity",
        side: "buy",
        quantity,
        orderType: "market",
        limitPrice: null,
        estPrice: q.price,
        thesis: `Free rules: quant composite ${sig.composite} is LONG. No AI research was done.`,
      });
      const item: QueueItem = { id: prepared.decision.intent.id, createdAt: Date.now(), proposal: null, prepared, status: "pending", note: "", stop: sized.stop, target: sized.target };
      await act(item);
      if (item.status === "sent" && cash != null) cash = Math.max(0, cash - quantity * q.price);
      say(item.status === "sent" ? "info" : "warn", `${symbol}: ${prepared.decision.verdict} · ${item.note}`);
    } catch (e) {
      say("warn", `${symbol}: ${(e as Error).message}`);
    }
  }
}

/** The helper is optional: if it cannot answer, the desk says so and goes on with the gate alone. */
async function reviewed(pr: Proposal, dossier: Parameters<typeof forAnalyst>[0] | null): Promise<Proposal> {
  const s = store.settings();
  if (pr.action !== "BUY" || !s.localHelper || s.engine === "local" || !dossier) return pr;
  try {
    const r = await secondOpinion(s.localModel, pr, forAnalyst(dossier));
    say("info", `Second opinion on ${pr.symbol}: ${r.verdict} (${r.conviction}). ${r.reason}`);
    return applyReview(pr, r);
  } catch (e) {
    say("warn", `No second opinion on ${pr.symbol}: ${(e as Error).message}`);
    return pr;
  }
}

const TOOL_LOG: Record<string, string> = {
  get_market_candidates: "checking the market sweep",
  get_quant: "scoring",
  get_dossier: "building a dossier",
  propose_trade: "sending a proposal to the gate",
  get_account: "reading the account",
  get_news: "reading headlines",
  get_options: "reading options",
};

async function noshxCycle(openPositions: number) {
  const s = store.settings();
  const before = queue.length;
  say("info", "Nosh X is running the cycle");
  const { noshx, onToolUse } = await import("../noshx/agent");
  const off = onToolUse((name) => TOOL_LOG[name] && say("info", `Nosh X: ${TOOL_LOG[name]}`));
  try {
    const r = await noshx.tradingCycle({
      maxEntries: s.maxResearchPerCycle,
      universe: s.universe,
      watchlist: s.watchlist,
      exitsNote: `${openPositions} position(s) open after the stop/trail/target check`,
    });
    lastMemo = r.text;
    await nativeLedger.append({ kind: "noshx-cycle", report: r.text, meta: r.meta, autonomy: s.autonomy, venue: s.venue });
    const made = queue.length - before;
    say("info", `Nosh X finished (${r.meta}): ${made} order(s) through the gate`);
  } finally {
    off();
  }
}

export async function runCycle(): Promise<void> {
  if (busy) return;
  busy = true;
  emit();
  let s = store.settings();
  const policy = store.policy();
  try {
    say("info", `Cycle start · ${s.autonomy} · ${s.venue} · ${s.universe === "market" ? "full market" : "watchlist"}`);
    if (store.killSwitch()) {
      say("warn", "Kill switch engaged: cycle skipped.");
      return;
    }
    const acct = await exitsPass(policy);
    if (acct.equity != null) store.addSnapshot(acct.equity, acct.venue);
    const held = new Set(acct.positions.map((p) => p.symbol));
    if (s.driver === "noshx" && s.engine !== "local") {
      const before = queue.length;
      try {
        await noshxCycle(acct.positions.length);
        return;
      } catch (e) {
        // Never run a second analyst over a cycle that already proposed something.
        if (!s.localHelper || queue.length !== before) throw e;
        say("warn", `Claude is unavailable (${(e as Error).message}). The free local AI is taking this cycle.`);
        s = { ...s, engine: "local" };
      }
    }
    const symbols = await candidateSymbols(held);
    if (!symbols.length) {
      say("info", "No candidate clears the quant bar this cycle.");
      return;
    }
    if (s.driver === "rules") {
      await rulesCycle(symbols, acct, policy);
      return;
    }
    say("info", `Researching ${symbols.join(", ")}`);
    let bench;
    try {
      bench = (await getDaily("SPY", "5y")).bars;
    } catch {
      bench = undefined;
    }
    const dossiers = await Promise.all(
      symbols.map((sym) => buildDossier(sym, { policy, equity: acct.equity, secContact: s.secContact, withOptions: policy.allowOptions, benchmark: bench })),
    );
    let brief = "";
    try {
      brief = memoryBrief(await loadMemory());
    } catch (e) {
      brief = `Track record: unfilled (${(e as Error).message}).`;
    }
    const { research } = await import("./analyst");
    const told = `${policySummary(policy)}\n\n${brief}`;
    const res = await research(dossiers.map(forAnalyst), told, s).catch((e) => {
      if (!s.localHelper || s.engine === "local") throw e;
      say("warn", `Claude is unavailable (${(e as Error).message}). The free local AI is taking this cycle.`);
      return research(dossiers.map(forAnalyst), told, { ...s, engine: "local" });
    });
    lastMemo = res.memo;
    await nativeLedger.append({ kind: "research", engine: res.engine, model: res.model, symbols, proposals: res.proposals, usage: res.usage ?? null });
    say("info", `${res.engine}: ${res.proposals.proposals.map((p) => `${p.symbol} ${p.action} (${p.conviction})`).join(" · ")}`);
    for (const first of res.proposals.proposals) {
      let pr = first;
      const dz = dossiers.find((d) => d.symbol.toUpperCase() === pr.symbol.toUpperCase());
      try {
        if (res.engine !== "Free local AI") pr = await reviewed(pr, dz ?? null);
        const built = await proposalToIntent(pr, acct, policy, dz?.sizing ?? null);
        if (!built) continue;
        const prepared = await prepare(built.intent);
        await act({ id: built.intent.id, createdAt: Date.now(), proposal: pr, prepared, status: "pending", note: "", stop: built.stop, target: built.target });
      } catch (e) {
        say("warn", `${pr.symbol}: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    say("error", (e as Error).message);
  } finally {
    busy = false;
    emit();
  }
}

/**
 * A proposal from a Nosh X conversation. It takes exactly the analyst's path:
 * desk sizing, the gate, then the autonomy setting (observe / approval /
 * autopilot GO only). Returns what happened, in words, for the chat.
 */
export async function submitProposal(pr: Proposal, quantity?: number): Promise<{ verdict: string; status: string; note: string; receipt: string; rules: { label: string; result: string; reason: string }[] }> {
  const s = store.settings();
  const policy = store.policy();
  if (store.killSwitch()) throw new Error("Kill switch engaged: no orders.");
  const acct = await readAccount();
  await nativeLedger.append({ kind: "noshx-proposal", proposal: pr });
  let built: { intent: OrderIntent; stop: number | null; target: number | null } | null = null;
  if (pr.action === "SELL" && pr.instrument !== "option") {
    const held = acct.positions.find((p) => p.symbol.toUpperCase() === pr.symbol.toUpperCase() && p.instrument !== "option");
    if (!held) throw new Error(`No ${pr.symbol} position to sell on the ${acct.venue} account.`);
    const q = await getQuote(pr.symbol);
    built = {
      intent: {
        ...intentBase(held.symbol),
        origin: "analyst",
        instrument: held.instrument === "crypto" ? "crypto" : "equity",
        side: "sell",
        quantity: quantity && quantity > 0 ? Math.min(quantity, held.quantity) : held.quantity,
        orderType: "market",
        limitPrice: null,
        estPrice: q.price,
        thesis: pr.thesis,
        conviction: pr.conviction,
      },
      stop: null,
      target: null,
    };
  } else {
    const dz = await buildDossier(pr.symbol, { policy, equity: acct.equity, secContact: s.secContact, withOptions: pr.instrument === "option" });
    pr = await reviewed(pr, dz);
    built = await proposalToIntent(pr, acct, policy, dz.sizing ?? null);
    if (built && quantity && quantity > 0 && quantity < built.intent.quantity) built.intent.quantity = quantity; // a person may size down, never up
  }
  if (!built) throw new Error("The desk could not size this proposal (no ATR sizing or no matching option contract).");
  const prepared = await prepare(built.intent);
  const item: QueueItem = { id: built.intent.id, createdAt: Date.now(), proposal: pr, prepared, status: "pending", note: "", stop: built.stop, target: built.target };
  await act(item);
  const d = prepared.decision;
  return {
    verdict: d.verdict,
    status: item.status,
    note: item.note,
    receipt: d.receipt,
    rules: d.rules.filter((r) => r.result !== "GO").map((r) => ({ label: r.label, result: r.result, reason: r.reason })),
  };
}

const approving = new Set<string>();
export const autopilot = {
  queue: () => queue,
  log: () => log,
  memo: () => lastMemo,
  busy: () => busy,
  running: () => timer != null,
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  start() {
    if (timer) return;
    const minutes = Math.max(5, store.settings().cycleMinutes);
    timer = setInterval(runCycle, minutes * 60_000);
    say("info", `Scheduler on: every ${minutes} min`);
    runCycle();
  },
  stop() {
    if (timer) clearInterval(timer);
    timer = null;
    say("info", "Scheduler off");
  },
  async approve(id: string, override: boolean) {
    const item = queue.find((q) => q.id === id);
    if (!item || item.status !== "pending") return;
    if (item.prepared.scope !== store.accountScope(store.settings())) {
      item.status = "rejected";
      item.note = "Account or venue changed. Create a new proposal.";
      emit();
      return;
    }
    if (approving.has(id)) return;
    approving.add(id);
    try {
      // Re-judge with fresh inputs: approval never sends a stale decision.
      const fresh = await prepare({ ...item.prepared.decision.intent, createdAt: Date.now() });
      if (item.status !== "pending") return;
      item.prepared = fresh;
      const r = await execute(fresh, { override, by: "person", stop: item.stop, target: item.target });
      item.status = r.ok ? "sent" : "failed";
      item.note = r.message;
      say(r.ok ? "info" : "warn", r.message);
      emit();
    } finally {
      approving.delete(id);
    }
  },
  reject(id: string) {
    const item = queue.find((q) => q.id === id);
    if (item && item.status === "pending") {
      item.status = "rejected";
      item.note = "Rejected by a person.";
      nativeLedger.append({ kind: "rejection", receipt: item.prepared.decision.receipt }).catch(() => undefined);
      emit();
    }
  },
};
