/**
 * The gate. A deterministic rule set decides GO, HOLD or NO-GO for every
 * order — the analyst's or the person's. The analyst never issues a
 * decision; when the analyst and the rules disagree, the rules win.
 *
 *   NO-GO  a hard limit is broken. The order cannot be sent.
 *   HOLD   a reading is missing, stale or marginal. A person may override
 *          in Propose mode; Autopilot never sends a HOLD.
 *   GO     every rule passed.
 */
import { BITCOIN_FUND, DIP, DIP3X } from "../quant/swing";
import type { LiquidityReading } from "../quant/liquidity";
import type { Signal } from "../quant/signals";
import type { OptionContract } from "../market/cboe";
import { daysToExpiry } from "../market/cboe";
import { MIN_FRACTIONAL_ORDER_USD } from "../quant/fit";
import { EARLY_DAYS, TREND_COIN, TREND_DAYS, spyShare, trendBuys, type Trend } from "../quant/trend";
import { CORE_SYMBOL } from "../agent/sleeves";
import { canonical, sha256Hex, type Policy, policyHash } from "./policy";

export type Verdict = "GO" | "HOLD" | "NO-GO";

export interface RuleResult {
  id: string;
  label: string;
  value: string;
  limit: string;
  result: Verdict | "SKIP";
  reason: string;
}

export interface OrderIntent {
  id: string;
  createdAt: number;
  origin: "analyst" | "person" | "exit-rule" | "rules" | "core" | "moonshot" | "breakout" | "trend" | "swing" | "test";
  venue: "paper" | "robinhood";
  instrument: "equity" | "option" | "crypto";
  symbol: string;
  side: "buy" | "sell";
  quantity: number; // shares or contracts
  orderType: "market" | "limit";
  limitPrice: number | null;
  estPrice: number; // per share / per contract premium (×100 for notional)
  option?: { occ: string; type: "call" | "put"; strike: number; expiration: string; positionEffect: "open" | "close" };
  thesis?: string;
  conviction?: number | null;
}

export interface GateContext {
  policy: Policy;
  killSwitch: boolean;
  equity: number | null;
  dayStartEquity: number | null;
  tradesToday: number;
  openPositions: number;
  heldQuantity: number; // of this instrument
  currentPositionValue: number; // of this symbol
  quote: { price: number; asOf: number; readAt: number; source: string } | null;
  brokerQuote: { price: number; source: string } | null;
  sessionOpen: boolean | null;
  signal: Signal | null;
  liquidity: LiquidityReading | null;
  contract: OptionContract | null;
  brokerReview: { alerts: string[]; ok: boolean } | null;
  /** Severe recent news about this symbol, if the news guard found any. */
  badNews?: string | null;
  /** Native crypto readings; null when they could not be taken. */
  cryptoChecks?: { id: string; label: string; value: string; limit: string; ok: boolean; reason: string }[] | null;
  /** Why the live feeds stopped new orders; null when healthy; undefined when not read. */
  feedHalt?: string | null;
  /** Next earnings report, YYYY-MM-DD, when known. */
  earnings?: string | null;
  /** Inside the automatic buying hours; null when the hours are unknown. */
  inWindow?: boolean | null;
  /** Bitcoin's daily trend, read only for a trend order. */
  trend?: Trend | null;
  /** Other moonshots already open. */
  openMoonshots?: number;
}

export interface Decision {
  intent: OrderIntent;
  verdict: Verdict;
  rules: RuleResult[];
  policyVersion: number;
  policyHash: string;
  decidedAt: number;
  receipt: string; // SHA-256 over canonical {intent, rules, policyHash, inputs}
  inputs: Record<string, unknown>;
}

/** The most a real-money connection test may spend. */
export const TEST_LIMIT_USD = 2;

const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

function rule(id: string, label: string, value: string, limit: string, result: RuleResult["result"], reason: string): RuleResult {
  return { id, label, value, limit, result, reason };
}

export function notionalOf(i: OrderIntent): number {
  return i.quantity * (i.limitPrice ?? i.estPrice) * (i.instrument === "option" ? 100 : 1);
}

export function evaluateRules(intent: OrderIntent, ctx: GateContext, now = Date.now()): RuleResult[] {
  const p = ctx.policy;
  const r: RuleResult[] = [];
  const notional = notionalOf(intent);
  const core = intent.origin === "core";
  const moon = intent.origin === "moonshot";
  const breakout = intent.origin === "breakout";
  const trend = intent.origin === "trend";
  const test = intent.origin === "test";
  const swing = intent.origin === "swing";
  const maxWeight = test || swing ? 1 : core ? spyShare(p, ctx.trend ?? null, false) + 0.02 : moon ? p.moonshotPct : intent.instrument === "crypto" && p.cryptoPct > 0 ? p.cryptoPct : p.maxPositionPct;
  const minPrice = moon ? 1 : p.minPrice;
  const maxVol = moon ? Math.max(2.5, p.maxAnnualVol) : p.maxAnnualVol;
  const minScore = moon ? Math.max(40, p.minCompositeScore) : p.minCompositeScore;
  const opening = intent.side === "buy" || (intent.instrument === "option" && intent.option?.positionEffect === "open");

  // 1. Kill switch
  r.push(ctx.killSwitch
    ? rule("kill", "Kill switch", "ENGAGED", "off", "NO-GO", "Trading is halted from the desk.")
    : rule("kill", "Kill switch", "off", "off", "GO", "Trading enabled."));

  if (opening && ctx.feedHalt !== undefined) r.push(ctx.feedHalt
    ? rule("feeds", "Live feeds", "down", "connected", intent.origin === "person" ? "HOLD" : "NO-GO", ctx.feedHalt)
    : rule("feeds", "Live feeds", "connected", "connected", "GO", "The exchange streams are current."));

  // 2. Symbol lists
  const sym = intent.symbol.toUpperCase();
  if (p.denylist.map((s) => s.toUpperCase()).includes(sym)) r.push(rule("list", "Symbol lists", sym, "not denylisted", "NO-GO", "Symbol is on the denylist."));
  else if (p.allowlist.length && !p.allowlist.map((s) => s.toUpperCase()).includes(sym)) r.push(rule("list", "Symbol lists", sym, "on allowlist", "NO-GO", "Allowlist is set and this symbol is not on it."));
  else r.push(rule("list", "Symbol lists", sym, p.allowlist.length ? "on allowlist" : "any", "GO", "Permitted."));

  // 3. Quote freshness
  if (!ctx.quote) r.push(rule("fresh", "Quote freshness", "no quote", `≤ ${p.maxQuoteAgeSec}s`, "HOLD", "No live price was read; nothing is substituted."));
  else {
    const { asOf, readAt } = ctx.quote;
    const age = (now - Math.min(asOf, readAt)) / 1000;
    r.push(asOf > 0 && readAt > 0 && asOf <= now && readAt <= now && age <= p.maxQuoteAgeSec
      ? rule("fresh", "Quote freshness", `${age.toFixed(0)}s`, `≤ ${p.maxQuoteAgeSec}s`, "GO", `${ctx.quote.source} quote age ${age.toFixed(0)}s.`)
      : rule("fresh", "Quote freshness", `${age.toFixed(0)}s`, `≤ ${p.maxQuoteAgeSec}s`, "HOLD", "Price is stale; re-read before deciding."));
  }

  // 4. Source agreement (several sources must agree, as on the ledger)
  if (intent.instrument !== "option") {
    if (ctx.quote && ctx.brokerQuote) {
      const maxDiv = opening ? p.maxSourceDivergenceBps : p.maxSourceDivergenceBps * 5; // prices move fast when it matters to get out
      const div = (Math.abs(ctx.quote.price - ctx.brokerQuote.price) / ctx.brokerQuote.price) * 10_000;
      r.push(div <= maxDiv
        ? rule("agree", "Source agreement", `${div.toFixed(1)} bps`, `≤ ${maxDiv} bps`, "GO", `${ctx.quote.source} and ${ctx.brokerQuote.source} agree.`)
        : rule("agree", "Source agreement", `${div.toFixed(1)} bps`, `≤ ${maxDiv} bps`, "HOLD", "Sources disagree on the price; one of them is wrong or stale."));
    } else if (p.requireSourceAgreement && intent.venue === "robinhood") {
      r.push(rule("agree", "Source agreement", "one source", "two sources", "HOLD", "Only one price source answered."));
    } else {
      r.push(rule("agree", "Source agreement", "one source", "two sources", "SKIP", "Paper venue: the public quote is the fill price."));
    }
  }

  // 5. Session (crypto trades around the clock)
  if (p.requireOpenSession && intent.instrument !== "crypto") {
    if (ctx.sessionOpen == null) r.push(rule("session", "Market session", "unknown", "open", "HOLD", "Session window not reported."));
    else if (!ctx.sessionOpen && intent.orderType === "market") r.push(rule("session", "Market session", "closed", "open", "HOLD", "Market orders wait for the regular session; use a limit order or wait."));
    else r.push(rule("session", "Market session", ctx.sessionOpen ? "open" : "closed (limit)", "open", "GO", ctx.sessionOpen ? "Regular session." : "Limit order will rest until the session opens."));
  }

  // 6. Order size
  // The cap limits what can be put in. A position that grew past it must still be sellable.
  if (!opening) r.push(rule("notional", "Order notional", usd(notional), "buys only", "SKIP", "The per-order cap does not apply to closing a position."));
  else r.push(notional <= p.maxOrderNotional
    ? rule("notional", "Order notional", usd(notional), `≤ ${usd(p.maxOrderNotional)}`, "GO", "Within the per-order cap.")
    : rule("notional", "Order notional", usd(notional), `≤ ${usd(p.maxOrderNotional)}`, "NO-GO", "Order exceeds the per-order cap."));

  if (opening && intent.venue === "robinhood" && intent.instrument === "equity" && !Number.isInteger(intent.quantity)) {
    const ok = notional >= MIN_FRACTIONAL_ORDER_USD;
    r.push(rule("brokerMin", "Broker minimum", usd(notional), `≥ ${usd(MIN_FRACTIONAL_ORDER_USD)}`, ok ? "GO" : "NO-GO",
      ok ? "Large enough for a fractional order." : "Below Robinhood's fractional minimum. The policy is too tight for this account size."));
  }

  // Growth plan: each sleeve only buys what it is for
  if (opening && (core || moon)) {
    const ok = core ? p.corePct > 0 && sym === CORE_SYMBOL && intent.instrument === "equity" : p.moonshotPct > 0 && intent.instrument === "equity" && (ctx.openMoonshots ?? 0) === 0;
    r.push(rule("sleeve", core ? "Growth core" : "Moonshot", core ? sym : `${ctx.openMoonshots ?? 0} open`, core ? CORE_SYMBOL : "one at a time", ok ? "GO" : "NO-GO",
      ok ? "Inside the growth plan." : core ? "The core only buys SPY, and only when it is switched on." : "Moonshots are off, or one is already open."));
  } else if (opening && p.corePct > 0 && sym === CORE_SYMBOL && intent.origin !== "person") {
    r.push(rule("sleeve", "Growth core", sym, "core only", "NO-GO", "SPY is held by the growth core."));
  }
  if (opening && swing) {
    const ok = p.shortTerm && intent.instrument === "equity" && (sym === (p.swingLeverage ? DIP3X : DIP) || sym === BITCOIN_FUND);
    r.push(rule("sleeve", "Short-term plan", sym, `${p.swingLeverage ? DIP3X : DIP} or ${BITCOIN_FUND}`, ok ? "GO" : "NO-GO", ok ? "Inside the short-term plan." : "The short-term plan is off, or does not buy this."));
  }
  if (opening && trend) {
    const ok = sym === TREND_COIN && trendBuys(ctx.trend ?? null, p.earlyBitcoin);
    r.push(rule("trend", p.earlyBitcoin ? `${EARLY_DAYS}- or ${TREND_DAYS}-day trend` : `${TREND_DAYS}-day trend`, ctx.trend ? pct(p.earlyBitcoin ? ctx.trend.close / ctx.trend.fast - 1 : ctx.trend.gap) : "unfilled", "> 3% above", ok ? "GO" : "NO-GO", ok ? "Bitcoin's last daily close is above its trend." : "Bitcoin is only bought after a daily close above its trend."));
  }
  if (opening && test)
    r.push(rule("test", "Connection test", usd(notional), `≤ ${usd(TEST_LIMIT_USD)} of ${TREND_COIN}`, sym === TREND_COIN && notional <= TEST_LIMIT_USD ? "GO" : "NO-GO", "A tiny order the person asked for, sold again straight away. No strategy is involved."));
  if (opening && ctx.badNews) r.push(rule("news", "Bad news", "found", "none", intent.origin === "person" ? "HOLD" : "NO-GO", ctx.badNews));

  if (opening && !core && !swing && intent.instrument !== "crypto" && p.earningsBlackoutDays > 0 && ctx.earnings) {
    const days = Math.ceil((Date.parse(ctx.earnings) - now) / 86_400_000);
    if (days <= p.earningsBlackoutDays)
      r.push(rule("earnings", "Earnings soon", ctx.earnings, `> ${p.earningsBlackoutDays} days away`, intent.origin === "person" ? "HOLD" : "NO-GO", "A report can move the price sharply overnight, past any stop."));
  }
  if (opening && intent.instrument === "crypto" && ctx.cryptoChecks !== undefined) {
    const block = intent.origin === "person" ? "HOLD" as const : "NO-GO" as const;
    if (!ctx.cryptoChecks) r.push(rule("cRead", "Crypto readings", "unfilled", "read", block, "The live crypto feeds did not answer."));
    else for (const c of ctx.cryptoChecks) r.push(rule(c.id, c.label, c.value, c.limit, c.ok ? "GO" : block, c.reason));
  }
  if (opening && p.buyWindow && intent.instrument === "equity" && intent.origin !== "person" && ctx.inWindow === false)
    r.push(rule("window", "Buying hours", "outside", "45 min after open to 15 min before close", "HOLD", "Spreads are widest near the open and close."));

  // 7–9. Portfolio limits (opening only)
  if (opening) {
    if (ctx.equity == null) r.push(rule("weight", "Position weight", "equity unknown", `≤ ${pct(maxWeight)}`, "HOLD", "Account equity was not read."));
    else {
      const w = (ctx.currentPositionValue + notional) / ctx.equity;
      r.push(w <= maxWeight
        ? rule("weight", "Position weight", pct(w), `≤ ${pct(maxWeight)}`, "GO", "Concentration within limit.")
        : rule("weight", "Position weight", pct(w), `≤ ${pct(maxWeight)}`, "NO-GO", "Position would be too concentrated."));
    }
    r.push(ctx.tradesToday < p.maxTradesPerDay
      ? rule("count", "Trades today", String(ctx.tradesToday), `< ${p.maxTradesPerDay}`, "GO", "Within the daily trade budget.")
      : rule("count", "Trades today", String(ctx.tradesToday), `< ${p.maxTradesPerDay}`, "NO-GO", "Daily trade budget used."));
    if (ctx.heldQuantity === 0) {
      r.push(ctx.openPositions < p.maxOpenPositions
        ? rule("positions", "Open positions", String(ctx.openPositions), `< ${p.maxOpenPositions}`, "GO", "Room for a new position.")
        : rule("positions", "Open positions", String(ctx.openPositions), `< ${p.maxOpenPositions}`, "NO-GO", "Too many open positions."));
    }
  }

  // 10. Daily loss circuit breaker (blocks new risk, never exits)
  if (ctx.equity != null && ctx.dayStartEquity) {
    const dd = ctx.equity / ctx.dayStartEquity - 1;
    const tripped = dd <= -p.maxDailyLossPct;
    r.push(rule("daily", "Daily loss", pct(dd, 2), `> −${pct(p.maxDailyLossPct)}`, tripped && opening ? "NO-GO" : "GO",
      tripped ? (opening ? "Daily loss limit hit: no new risk today." : "Limit hit, but exits are always allowed.") : "Within the daily loss limit."));
  }

  // 11. Selling what you hold
  if (intent.side === "sell" && intent.instrument !== "option") {
    if (intent.quantity <= ctx.heldQuantity + 1e-9) r.push(rule("held", "Units held", String(ctx.heldQuantity), `≥ ${intent.quantity}`, "GO", "Closing or reducing a held position."));
    else r.push(rule("held", "Units held", String(ctx.heldQuantity), `≥ ${intent.quantity}`, p.allowShort ? "HOLD" : "NO-GO", p.allowShort ? "This would open a short; confirm deliberately." : "Short selling is disabled by policy."));
  }

  // 12–15. Entry quality for equity and crypto buys
  if (intent.instrument !== "option" && intent.side === "buy") {
    const px = ctx.quote?.price ?? intent.estPrice;
    if (intent.instrument === "equity") r.push(px >= minPrice
      ? rule("price", "Minimum price", usd(px), `≥ ${usd(minPrice)}`, "GO", "Not a penny stock.")
      : rule("price", "Minimum price", usd(px), `≥ ${usd(minPrice)}`, "NO-GO", "Below the minimum price."));
    const s = ctx.signal;
    if (breakout) r.push(rule("score", "Quant composite", String(s?.composite ?? "unfilled"), "any", "SKIP", "A breakout is judged on five-minute volume, not the daily model."));
    else if (trend || test) r.push(rule("score", "Quant composite", String(s?.composite ?? "unfilled"), "any", "SKIP", trend ? "The crypto rule follows the 100-day trend. This score lost money on crypto in testing." : "A test does not need a signal."));
    else if (swing) r.push(rule("score", "Quant composite", String(s?.composite ?? "unfilled"), "any", "SKIP", "The short-term plan has its own tested signal."));
    else if (core) r.push(rule("score", "Quant composite", String(s?.composite ?? "unfilled"), "any", "SKIP", "The core is held through all conditions."));
    else if (!s || s.composite == null) r.push(rule("score", "Quant composite", "unfilled", `≥ ${minScore}`, "HOLD", "Not enough history to score."));
    else r.push(s.composite >= minScore
      ? rule("score", "Quant composite", String(s.composite), `≥ ${minScore}`, "GO", `Model stance ${s.stance}.`)
      : rule("score", "Quant composite", String(s.composite), `≥ ${minScore}`, intent.origin === "person" ? "HOLD" : "NO-GO", "The model does not support this entry."));
    if (s?.vol20 != null && !breakout && !trend && !test && !swing) r.push(s.vol20 <= maxVol
      ? rule("vol", "Realised volatility", pct(s.vol20, 0), `≤ ${pct(maxVol, 0)}`, "GO", "Volatility within tolerance.")
      : rule("vol", "Realised volatility", pct(s.vol20, 0), `≤ ${pct(maxVol, 0)}`, "HOLD", "Too volatile for the policy."));
    if (intent.origin === "analyst") {
      const c = intent.conviction ?? null;
      r.push(c != null && c >= p.minConviction
        ? rule("conviction", "Analyst conviction", String(c), `≥ ${p.minConviction}`, "GO", "Analyst case clears the bar.")
        : rule("conviction", "Analyst conviction", c == null ? "none" : String(c), `≥ ${p.minConviction}`, "NO-GO", "Analyst case is too weak."));
    }
  }

  // 16–18. Liquidity: quoted vs fillable
  if (intent.instrument !== "option") {
    const l = ctx.liquidity;
    if (!l || l.participation == null) r.push(rule("adv", "Volume participation", "unfilled", `≤ ${pct(p.maxAdvParticipation, 2)}`, "HOLD", "Average volume not read."));
    else r.push(l.participation <= p.maxAdvParticipation
      ? rule("adv", "Volume participation", pct(l.participation, 3), `≤ ${pct(p.maxAdvParticipation, 2)}`, "GO", "Small against traded volume.")
      : rule("adv", "Volume participation", pct(l.participation, 3), `≤ ${pct(p.maxAdvParticipation, 2)}`, "NO-GO", "Order is large against daily volume; the exit would move the price."));
    if (intent.instrument === "crypto") {
      /* no Level-2 book for crypto through Robinhood's agent tools */
    } else if (l?.spreadBps != null) r.push(l.spreadBps <= p.maxSpreadBps
      ? rule("spread", "Quoted spread", `${l.spreadBps.toFixed(1)} bps`, `≤ ${p.maxSpreadBps} bps`, "GO", `From ${l.bookSource}.`)
      : rule("spread", "Quoted spread", `${l.spreadBps.toFixed(1)} bps`, `≤ ${p.maxSpreadBps} bps`, "HOLD", "Spread is wide; prefer a limit order or wait."));
    else r.push(rule("spread", "Quoted spread", "no book", `≤ ${p.maxSpreadBps} bps`, intent.venue === "robinhood" ? "HOLD" : "SKIP", "Level-2 book not read."));
    if (l?.fillableDollars != null && l.quotedTopDollars != null) {
      const ok = l.fillableDollars >= notional;
      r.push(rule("fillable", "Fillable depth", usd(l.fillableDollars), `≥ ${usd(notional)}`, ok ? "GO" : "HOLD",
        ok ? `Within ${p.slippageBudgetBps} bps of mid the book holds enough.` : "The book quotes size, but not enough is fillable inside the slippage budget."));
    }
  }

  // 19–23. Options
  if (intent.instrument === "option") {
    r.push(p.allowOptions
      ? rule("optAllowed", "Options enabled", "yes", "yes", "GO", "Policy permits options.")
      : rule("optAllowed", "Options enabled", "no", "yes", "NO-GO", "Options trading is disabled by policy."));
    const c = ctx.contract;
    if (!c) r.push(rule("optQuote", "Contract quote", "unfilled", "read", "HOLD", "Contract quote not read."));
    else {
      const dte = daysToExpiry(c.expiration, now);
      if (intent.option?.positionEffect === "open") {
        r.push(dte >= p.minDte
          ? rule("dte", "Days to expiry", dte.toFixed(1), `≥ ${p.minDte}`, "GO", "Enough time value.")
          : rule("dte", "Days to expiry", dte.toFixed(1), `≥ ${p.minDte}`, "NO-GO", "Too close to expiry to open."));
        r.push(c.openInterest >= p.minOpenInterest
          ? rule("oi", "Open interest", String(c.openInterest), `≥ ${p.minOpenInterest}`, "GO", "Liquid contract.")
          : rule("oi", "Open interest", String(c.openInterest), `≥ ${p.minOpenInterest}`, "HOLD", "Thin open interest: exit may be hard."));
        if (intent.side === "sell") r.push(rule("naked", "Short premium", "sell to open", "buy only", "NO-GO", "Selling options to open is not permitted by this desk."));
        if (ctx.equity != null) {
          const riskPct = notional / ctx.equity;
          r.push(riskPct <= p.maxOptionsRiskPct
            ? rule("optRisk", "Premium at risk", pct(riskPct, 2), `≤ ${pct(p.maxOptionsRiskPct, 2)}`, "GO", "Defined risk within budget.")
            : rule("optRisk", "Premium at risk", pct(riskPct, 2), `≤ ${pct(p.maxOptionsRiskPct, 2)}`, "NO-GO", "Premium at risk exceeds the options budget."));
        }
      }
      const mid = (c.bid + c.ask) / 2;
      const sp = mid > 0 ? (c.ask - c.bid) / mid : Infinity;
      r.push(sp <= p.maxOptionSpreadPct
        ? rule("optSpread", "Option spread", pct(sp), `≤ ${pct(p.maxOptionSpreadPct)}`, "GO", "Quoted spread acceptable (15-min delayed quote).")
        : rule("optSpread", "Option spread", Number.isFinite(sp) ? pct(sp) : "no bid", `≤ ${pct(p.maxOptionSpreadPct)}`, "HOLD", "Spread too wide; quoted premium is not what you would get."));
      if (intent.orderType === "market") r.push(rule("optLimit", "Order type", "market", "limit", "NO-GO", "Options orders must be limit orders."));
    }
  }

  // 24. Broker pre-trade review
  if (intent.venue === "robinhood") {
    if (!ctx.brokerReview) r.push(rule("review", "Broker review", "not run", "clean", "HOLD", "Robinhood's pre-trade review did not answer."));
    else r.push(ctx.brokerReview.ok
      ? rule("review", "Broker review", "clean", "clean", "GO", "Robinhood review returned no blocking alerts.")
      : rule("review", "Broker review", `${ctx.brokerReview.alerts.length} alert(s)`, "clean", "HOLD", ctx.brokerReview.alerts.join("; ").slice(0, 300)));
  }

  // Getting out beats getting a good price: liquidity warnings never trap a held position.
  if (!opening) for (const x of r) if (["adv", "spread", "fillable"].includes(x.id) && x.result !== "GO") {
    x.result = "SKIP";
    x.reason = "Noted, but closing a position is not blocked by it. " + x.reason;
  }
  return r;
}

export function verdictOf(rules: RuleResult[]): Verdict {
  if (rules.some((x) => x.result === "NO-GO")) return "NO-GO";
  if (rules.some((x) => x.result === "HOLD")) return "HOLD";
  return "GO";
}

export async function decide(intent: OrderIntent, ctx: GateContext, now = Date.now()): Promise<Decision> {
  const rules = evaluateRules(intent, ctx, now);
  const verdict = verdictOf(rules);
  const ph = await policyHash(ctx.policy);
  const inputs = {
    quote: ctx.quote,
    brokerQuote: ctx.brokerQuote,
    sessionOpen: ctx.sessionOpen,
    equity: ctx.equity,
    dayStartEquity: ctx.dayStartEquity,
    tradesToday: ctx.tradesToday,
    heldQuantity: ctx.heldQuantity,
    composite: ctx.signal?.composite ?? null,
    signalAsOfBar: ctx.signal?.asOfBar ?? null,
    liquidity: ctx.liquidity,
    contract: ctx.contract ? { occ: ctx.contract.occ, bid: ctx.contract.bid, ask: ctx.contract.ask, oi: ctx.contract.openInterest } : null,
    brokerReview: ctx.brokerReview,
    badNews: ctx.badNews ?? null,
    earnings: ctx.earnings ?? null,
    feedHalt: ctx.feedHalt ?? null,
    cryptoChecks: ctx.cryptoChecks ?? null,
    inWindow: ctx.inWindow ?? null,
    openMoonshots: ctx.openMoonshots ?? 0,
    trend: ctx.trend ?? null,
    killSwitch: ctx.killSwitch,
  };
  const receipt = await sha256Hex(canonical({ intent, rules, verdict, policyHash: ph, policyVersion: ctx.policy.version, inputs, decidedAt: now }));
  return { intent, verdict, rules, policyVersion: ctx.policy.version, policyHash: ph, decidedAt: now, receipt, inputs };
}

/** Recompute a stored decision's receipt: proves it was not edited after the fact. */
export async function verifyReceipt(d: Decision): Promise<boolean> {
  const again = await sha256Hex(
    canonical({ intent: d.intent, rules: d.rules, verdict: d.verdict, policyHash: d.policyHash, policyVersion: d.policyVersion, inputs: d.inputs, decidedAt: d.decidedAt }),
  );
  return again === d.receipt;
}
