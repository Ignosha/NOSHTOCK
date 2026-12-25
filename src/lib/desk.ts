import { invoke } from "@tauri-apps/api/core";
import { reserveIntent } from "./broker/budget";
/**
 * The desk: one path for every order, whoever proposed it.
 *
 *   intent → read live inputs → gate (GO / HOLD / NO-GO) → ledger receipt
 *          → execute (paper or Robinhood) → ledger fill record
 *
 * The analyst can only create intents. Only this module talks to a venue.
 */
import { decide, notionalOf, type Decision, type GateContext, type OrderIntent } from "./gate/gate";
import { getChain, type OptionContract } from "./market/cboe";
import { getDaily, getQuote, sessionOpen } from "./market/yahoo";
import { nativeLedger, notify } from "./native";
import { computeSignal, type Signal } from "./quant/signals";
import { blocks, checkNews } from "./agent/newsGuard";
import { cryptoReport, engineHalt, recordFill, streamPrice } from "./events";
import { atr } from "./quant/indicators";
import { readTrend } from "./market/trendFeed";
import { inBuyWindow } from "./agent/marketState";
import { marks } from "./agent/sleeves";
import { nextEarnings, rhSymbol } from "./broker/rhData";
import { readLiquidity } from "./quant/liquidity";
import { paper } from "./broker/paper";
import { confirmFill } from "./broker/fills";
import {
  cryptoPreviewAlerts,
  rhAccounts,
  rhPairs,
  rhBook,
  rhCryptoPositions,
  rhCryptoPrice,
  type CryptoOrderArgs,
  type RhPortfolio,
  rhOptionId,
  rhPortfolio,
  rhPositions,
  rhQuotePrice,
  reviewAlerts,
  robinhood,
  type EquityOrderArgs,
  type OptionOrderArgs,
} from "./broker/robinhood";
import { store } from "./settings";

export interface AccountView {
  venue: "paper" | "robinhood";
  equity: number | null;
  cash: number | null;
  positions: { key: string; symbol: string; instrument: "equity" | "option" | "crypto"; quantity: number; avgCost: number | null; occ?: string }[];
  readAt: number;
  /** Live only: Robinhood's own breakdown (cash, pending deposits, buying power ...). */
  detail?: RhPortfolio;
  cryptoRead?: boolean;
}

export async function readAccount(): Promise<AccountView> {
  const s = store.settings();
  if (s.venue === "robinhood") {
    if (robinhood.state !== "connected") throw new Error("Robinhood is not connected (Settings → Robinhood).");
    if (!s.rhAccount) throw new Error("Choose the agentic account in Settings → Robinhood.");
    const [pf, pos, cpos] = await Promise.all([
      robinhood.portfolio(s.rhAccount),
      robinhood.positions(s.rhAccount),
      s.rhRhsAccount ? robinhood.cryptoPositions(s.rhRhsAccount).catch(() => null) : Promise.resolve(null),
    ]);
    const p = rhPortfolio(pf);
    return {
      venue: "robinhood",
      equity: p.total,
      cash: p.cash,
      positions: [
        ...rhPositions(pos).map((x) => ({ key: x.symbol, symbol: x.symbol, instrument: "equity" as const, quantity: x.quantity, avgCost: x.avgCost })),
        ...(cpos ? rhCryptoPositions(cpos).map((x) => ({ key: x.symbol, symbol: x.symbol, instrument: "crypto" as const, quantity: x.quantity, avgCost: x.avgCost })) : []),
      ],
      readAt: Date.now(),
      detail: p,
      cryptoRead: cpos != null,
    };
  }
  const b = paper.book();
  const marks = await Promise.all(
    b.positions.map(async (p) => {
      try {
        if (p.instrument === "option" && p.occ) {
          const ch = await getChain(p.symbol);
          const c = ch.contracts.find((x) => x.occ === p.occ);
          return c ? ((c.bid + c.ask) / 2) * 100 * p.quantity : null;
        }
        return (await getQuote(p.symbol)).price * p.quantity;
      } catch {
        return null;
      }
    }),
  );
  const unmarked = marks.some((m) => m == null);
  const equity = unmarked ? null : b.cash + marks.reduce((a: number, m) => a + (m as number), 0);
  return {
    venue: "paper",
    equity,
    cash: b.cash,
    positions: b.positions.map((p) => ({ key: paper.key(p), symbol: p.symbol, instrument: p.instrument, quantity: p.quantity, avgCost: p.avgCost, occ: p.occ })),
    readAt: Date.now(),
  };
}

/** The person's other Robinhood accounts, read-only: agents can only trade the agentic one. */
export async function readOtherAccounts() {
  if (robinhood.state !== "connected") return [];
  const mine = store.settings().rhAccount;
  const list = rhAccounts(await robinhood.accounts()).filter((a) => a.account_number && a.account_number !== mine);
  return Promise.all(list.map(async (a) => {
    const base = { account: `••••${a.account_number.slice(-4)}`, type: a.type, readOnly: true };
    try {
      const [pf, pos] = await Promise.all([robinhood.portfolio(a.account_number), robinhood.positions(a.account_number)]);
      return { ...base, value: rhPortfolio(pf).total, holdings: rhPositions(pos).map((p) => ({ symbol: p.symbol, quantity: p.quantity })) };
    } catch (e) {
      return { ...base, unfilled: (e as Error).message };
    }
  }));
}

export interface PreparedOrder {
  scope: string;
  decision: Decision;
  signal: Signal | null;
  contract: OptionContract | null;
  optionId: string | null;
}

let pairList: { at: number; pairs: string[] } | null = null;
/** Coins Robinhood trades. The list rarely changes, so it is read every ten minutes. */
export async function tradablePairs(): Promise<string[]> {
  if (!pairList || Date.now() - pairList.at > 600_000) pairList = { at: Date.now(), pairs: rhPairs(await robinhood.currencyPairs()) };
  return pairList.pairs;
}

/** Read every live input the gate needs and judge the intent. Records the decision. */
export async function prepare(intent: OrderIntent): Promise<PreparedOrder> {
  const s = store.settings();
  if (!Number.isFinite(intent.quantity) || intent.quantity <= 0 || !Number.isFinite(notionalOf(intent)) || notionalOf(intent) <= 0)
    throw new Error("Invalid quantity or price.");
  if (intent.instrument === "equity" && intent.orderType === "limit" &&
      (!intent.limitPrice || Number(intent.limitPrice.toFixed(2)) !== intent.limitPrice))
    throw new Error("Enter an equity limit in whole cents.");
  if (intent.instrument === "crypto" && (intent.quantity !== Number(intent.quantity.toFixed(8)) ||
      !/^[A-Z0-9]{1,15}-USD$/.test(intent.symbol))) throw new Error("Check pair and quantity (up to eight decimals).");
  const scope = store.accountScope(s);
  if (intent.venue !== s.venue) throw new Error("Venue changed. Create a new order.");
  const policy = store.policy();
  // Getting out needs a price, the position and the broker's review. History, news
  // and the order book only matter for getting in, so a sale never waits for them.
  const closing = intent.side === "sell" && intent.instrument !== "option";
  const reading = Promise.allSettled([getQuote(intent.symbol), closing ? Promise.reject(new Error("not needed")) : getDaily(intent.symbol, "2y"), closing ? Promise.reject(new Error("not needed")) : getDaily("SPY", "2y")]);
  const reviewing = intent.venue === "robinhood" && robinhood.state === "connected" && s.rhAccount && intent.instrument === "equity"
    ? robinhood.reviewEquity(equityArgs(intent, s.rhAccount)).then((r) => ({ r, e: null }), (e) => ({ r: null, e }))
    : null;
  const account = await readAccount().catch(() => null);
  const day = store.day(scope);
  if (account?.equity != null && day.startEquity == null) {
    day.startEquity = account.equity;
    store.saveDay(scope, day);
  }
  if (account?.equity != null) store.addSnapshot(account.equity, account.venue);

  const [quoteR, dailyR, benchR] = await reading;
  let quote = quoteR.status === "fulfilled" ? quoteR.value : null;
  if (quote && intent.instrument === "crypto") {
    // The exchange stream is seconds fresher than the public quote.
    const live = await streamPrice(intent.symbol);
    if (live != null) quote = { ...quote, price: live, asOf: Date.now(), readAt: Date.now(), source: "Coinbase stream" };
  }
  const daily = dailyR.status === "fulfilled" ? dailyR.value : null;
  const bench = benchR.status === "fulfilled" ? benchR.value.bars : undefined;
  const signal = daily ? computeSignal(intent.symbol, daily.bars, bench) : null;

  let brokerQuote: GateContext["brokerQuote"] = null;
  let book: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[]; source: string } | null = null;
  let brokerReview: GateContext["brokerReview"] = null;
  let contract: OptionContract | null = null;
  let optionId: string | null = null;

  if (intent.instrument === "option" && intent.option) {
    try {
      const ch = await getChain(intent.symbol);
      contract = ch.contracts.find((c) => c.occ === intent.option!.occ) ?? null;
    } catch {
      contract = null;
    }
  }

  if (robinhood.state === "connected") {
    if (intent.instrument === "crypto") {
      try {
        const q = rhCryptoPrice(await robinhood.cryptoQuotes([intent.symbol], s.rhRhsAccount || undefined), intent.symbol);
        if (q != null) brokerQuote = { price: q, source: "Robinhood Crypto" };
      } catch {
        /* stays null */
      }
    }
    if (intent.instrument === "equity") {
      const [q, b] = await Promise.all([
        robinhood.quotes([intent.symbol]).then((r) => rhQuotePrice(r, intent.symbol), () => null),
        closing ? null : robinhood.priceBook([intent.symbol]).then((r) => rhBook(r, intent.symbol), () => null),
      ]);
      // Anything unread stays null, and the gate reports it.
      if (q != null) brokerQuote = { price: q, source: "Robinhood" };
      if (b) book = { ...b, source: "Robinhood Level 2" };
    }
    if (intent.venue === "robinhood" && s.rhAccount) {
      try {
        if (intent.instrument === "crypto") {
          if (!s.rhRhsAccount) throw new Error("No crypto (rhs) account number; reselect the agentic account in Settings");
          if (!account?.cryptoRead || !brokerQuote) throw new Error("Missing crypto positions or matching broker quote");
          const [pairs, r] = await Promise.all([tradablePairs(), robinhood.previewCrypto(cryptoArgs(intent, s.rhRhsAccount))]);
          if (!pairs.includes(intent.symbol)) throw new Error("Robinhood pair unavailable");
          const alerts = cryptoPreviewAlerts(r, { symbol: intent.symbol, side: intent.side, type: intent.orderType });
          brokerReview = { alerts, ok: alerts.length === 0 };
        } else if (intent.instrument === "equity") {
          const got = await reviewing!;
          if (got.e) throw got.e;
          const alerts = reviewAlerts(got.r);
          brokerReview = { alerts, ok: alerts.length === 0 };
        } else if (intent.option) {
          optionId = rhOptionId(
            await robinhood.optionInstruments({
              chain_symbol: intent.symbol,
              expiration_dates: intent.option.expiration,
              strike_price: intent.option.strike.toFixed(4),
              type: intent.option.type,
            }),
          );
          if (optionId) {
            const r = await robinhood.reviewOption(optionArgs(intent, s.rhAccount, optionId));
            const alerts = reviewAlerts(r);
            brokerReview = { alerts, ok: alerts.length === 0 };
          } else brokerReview = { alerts: ["Robinhood has no matching option instrument"], ok: false };
        }
      } catch (e) {
        brokerReview = { alerts: [(e as Error).message], ok: false };
      }
    }
  }

  const held = account?.positions.find((p) => p.key === (intent.option?.occ ?? intent.symbol));
  const symValue = quote && account ? account.positions.filter((p) => p.symbol === intent.symbol && p.instrument !== "option").reduce((a, p) => a + p.quantity * quote.price, 0) : 0;

  const liquidity = daily
    ? readLiquidity({
        bars: daily.bars,
        orderNotional: notionalOf(intent),
        side: intent.side,
        maxParticipation: policy.maxAdvParticipation,
        slippageBudgetBps: policy.slippageBudgetBps,
        book,
      })
    : null;

  let cryptoChecks: GateContext["cryptoChecks"];
  if (intent.instrument === "crypto" && intent.side === "buy") {
    const range = daily ? atr(daily.bars, 14) : null;
    const move = range && quote ? (policy.targetAtr * range) / quote.price : null;
    const breakout = intent.origin === "breakout";
    cryptoChecks = await cryptoReport(intent.symbol, breakout ? 0.04 : move, breakout, brokerQuote?.price ?? null).then((r) => {
      if (intent.origin !== "trend" && intent.origin !== "test") return r.checks;
      // The trend rule was tested without the short-term filters, which would block it on most days.
      // Spread, breaking news, a lagging price and a volatility shock still stop it.
      const kept = r.checks.filter((c) => ["cSpread", "cNews", "cLead"].includes(c.id));
      return intent.origin === "trend" ? [...kept, { id: "cShock", label: "Market state", value: r.regime ?? "unfilled", limit: "no shock", ok: r.regime !== "SHOCK", reason: "A volatility shock delays a buy until it passes." }] : kept;
    }, () => null);
  }
  const trend = intent.origin === "trend" || (intent.origin === "core" && policy.parkIdle) ? await readTrend().catch(() => null) : null;
  let earnings: string | null = null;
  if (policy.earningsBlackoutDays > 0 && intent.side === "buy" && intent.instrument !== "crypto" && intent.origin !== "core" && intent.origin !== "swing" && robinhood.state === "connected") {
    // Funds have no report, and an unread date is recorded as unknown rather than guessed.
    earnings = await robinhood.earnings(rhSymbol(intent.symbol)).then((r) => nextEarnings(r, new Date().toISOString().slice(0, 10)), () => null);
  }
  let badNews: string | null = null;
  if (policy.newsGuard && intent.side === "buy" && intent.instrument === "equity" && intent.origin !== "core" && intent.origin !== "swing") {
    // Headlines that cannot be read are not bad news; every other rule still applies.
    await checkNews(intent.symbol, quote?.changePct ?? 0).catch(() => undefined);
    badNews = blocks()[intent.symbol.toUpperCase()]?.reason ?? null;
  }

  const ctx: GateContext = {
    policy,
    killSwitch: store.killSwitch(),
    equity: account?.equity ?? null,
    dayStartEquity: day.startEquity,
    tradesToday: day.trades,
    openPositions: account?.positions.length ?? 0,
    heldQuantity: held?.quantity ?? 0,
    currentPositionValue: symValue,
    quote: quote ? { price: quote.price, asOf: quote.asOf, readAt: quote.readAt, source: quote.source }
      // To get out, Robinhood's own price is enough when the public one cannot be read.
      : closing && brokerQuote ? { price: brokerQuote.price, asOf: Date.now(), readAt: Date.now(), source: brokerQuote.source } : null,
    brokerQuote,
    sessionOpen: quote ? sessionOpen(quote) : null,
    signal,
    liquidity,
    contract,
    brokerReview,
    badNews,
    cryptoChecks,
    feedHalt: await engineHalt(),
    earnings,
    inWindow: quote && quote.regularOpen != null ? inBuyWindow(quote) : null,
    trend,
    openMoonshots: marks.moonshots(scope).filter((x) => x !== intent.symbol.toUpperCase()).length,
  };
  if (quote && intent.instrument !== "option" && intent.orderType === "market") intent.estPrice = quote.price;
  if (contract && intent.instrument === "option" && intent.limitPrice == null) intent.limitPrice = Number(((contract.bid + contract.ask) / 2).toFixed(2));

  const decision = await decide(intent, ctx);
  await nativeLedger.append({ kind: "decision", decision });
  return { scope, decision, signal, contract, optionId };
}

function equityArgs(i: OrderIntent, account: string): EquityOrderArgs {
  return {
    account_number: account,
    symbol: i.symbol,
    side: i.side,
    type: i.orderType,
    quantity: String(i.quantity),
    ...(i.orderType === "limit" && i.limitPrice != null ? { limit_price: i.limitPrice.toFixed(2) } : {}),
    time_in_force: "gfd",
    market_hours: "regular_hours",
  };
}

function cryptoArgs(i: OrderIntent, rhs: string): CryptoOrderArgs {
  return {
    rhs_account_number: rhs,
    symbol: i.symbol,
    side: i.side,
    type: i.orderType,
    quantity: i.quantity.toFixed(8).replace(/0+$/, "").replace(/\.$/, ""),
    ...(i.orderType === "limit" && i.limitPrice != null ? { limit_price: String(i.limitPrice) } : {}),
    time_in_force: "gtc",
  };
}

function optionArgs(i: OrderIntent, account: string, optionId: string): OptionOrderArgs {
  return {
    account_number: account,
    legs: [{ option_id: optionId, side: i.side, position_effect: i.option!.positionEffect, ratio_quantity: 1 }],
    type: "limit",
    price: (i.limitPrice ?? i.estPrice).toFixed(2),
    quantity: String(Math.round(i.quantity)),
    time_in_force: "gfd",
  };
}

export interface ExecutionResult {
  ok: boolean;
  message: string;
  brokerOrderId?: string;
  /** Paper: the fill price. Live: the price the order was sent at (Robinhood confirms the fill). */
  price?: number;
}

/**
 * Send a prepared order. A GO is sent; a HOLD only when a person overrides
 * it explicitly (never by Autopilot); a NO-GO never.
 */
export async function execute(p: PreparedOrder, opts: { override: boolean; by: "person" | "autopilot"; stop?: number | null; target?: number | null }): Promise<ExecutionResult> {
  const d = p.decision;
  const scope = p.scope;
  const current = store.settings();
  if (scope !== store.accountScope(current) || d.intent.venue !== current.venue)
    return { ok: false, message: "Account or venue changed. Create a new order." };
  if (d.verdict === "NO-GO") return { ok: false, message: "NO-GO: the gate blocks this order." };
  if (d.verdict === "HOLD" && !(opts.override && opts.by === "person")) return { ok: false, message: "HOLD: needs a person to override deliberately." };
  if (store.killSwitch()) return { ok: false, message: "Kill switch engaged." };

  const i = d.intent;
  if (i.side === "buy") {
    const halt = await engineHalt();
    if (halt) return { ok: false, message: `New orders are stopped: ${halt}` };
  }
  let result: ExecutionResult;
  try {
    if (i.venue === "paper") {
      let price = i.instrument === "option" ? (i.limitPrice ?? i.estPrice) : (d.inputs.quote as any)?.price ?? i.estPrice;
      if (i.instrument === "option" && p.contract) price = i.side === "buy" ? p.contract.ask : p.contract.bid;
      if (i.orderType === "limit" && i.limitPrice != null) {
        const marketable = i.side === "buy" ? price <= i.limitPrice : price >= i.limitPrice;
        if (!marketable) return { ok: false, message: `Limit ${i.limitPrice} is not marketable at ${price}; the paper venue does not rest orders.` };
      }
      const f = paper.fill({
        symbol: i.symbol,
        instrument: i.instrument,
        occ: i.option?.occ,
        side: i.side,
        quantity: i.quantity,
        price,
        receipt: d.receipt,
        stop: opts.stop,
        target: opts.target,
      });
      result = { ok: true, message: `Paper ${i.side} ${i.quantity} ${i.option?.occ ?? i.symbol} @ ${f.price.toFixed(2)}`, price: f.price };
    } else {
      const s = store.settings();
      if (!s.rhAccount) throw new Error("No agentic account selected");
      if (d.verdict !== "GO" || !d.rules.some(r => r.id === "review" && r.result === "GO"))
        throw new Error("Live orders require GO and a clean broker review.");
      if (store.policy().version !== d.policyVersion || Date.now() - d.decidedAt > 30000 || Date.now() < d.decidedAt)
        throw new Error("Review expired or policy changed. Review again.");
      await invoke("live_preflight", { notional: notionalOf(i), cap: i.side === "sell" ? Math.max(store.policy().maxOrderNotional, notionalOf(i)) : store.policy().maxOrderNotional, quantity: i.quantity, reviewedAt: d.decidedAt, verdict: d.verdict });
      const after = store.settings();
      if (store.killSwitch() || store.accountScope(after) !== scope || store.policy().version !== d.policyVersion || Date.now()-d.decidedAt > 30000)
        throw new Error("Desk changed during preflight. Review again.");
      if (!reserveIntent(i.id, localStorage))
        throw new Error("Already attempted. Check Robinhood before another order.");
      const ref_id = i.id;
      const reply =
        i.instrument === "equity"
          ? await robinhood.placeEquity({ ...equityArgs(i, s.rhAccount), ref_id })
          : i.instrument === "crypto"
            ? await robinhood.placeCrypto({ ...cryptoArgs(i, s.rhRhsAccount), ref_id })
            : await robinhood.placeOption({ ...optionArgs(i, s.rhAccount, p.optionId ?? ""), ref_id });
      const order = reply?.data?.order ?? reply?.data ?? reply;
      if (!order?.id) throw new Error("No order ID returned. Check Robinhood before retrying.");
      const state = String(order.state ?? "submitted").toLowerCase();
const placed = !["rejected","failed","canceled","cancelled","expired"].includes(state);
      const fill = placed && i.instrument !== "option"
        ? await confirmFill(() => (i.instrument === "crypto" ? robinhood.cryptoOrder(s.rhRhsAccount, order.id) : robinhood.equityOrder(s.rhAccount, order.id)), order.id)
        : null;
      result = {
        ok: placed && (fill?.ok ?? true),
        message: fill?.done ? `Robinhood confirmed: ${i.side} ${i.symbol} ${fill.text}` : `Robinhood accepted ${i.side} ${i.symbol} (${fill?.text ?? state}), not confirmed filled yet. Check Robinhood.`,
        brokerOrderId: order.id,
        ...(fill?.price ? { price: fill.price } : {}),
      };
      const mid = d.inputs?.brokerQuote as { price: number } | null | undefined;
      if (fill?.price && mid?.price && i.instrument !== "option")
        await recordFill({ symbol: i.symbol, side: i.side, decidedMs: d.decidedAt, mid: mid.price, price: fill.price, filledMs: Date.now() }).catch(() => undefined);
    }
  } catch (e) {
    result = { ok: false, message: (e as Error).message };
  }

  await nativeLedger.append({
    kind: "execution",
    receipt: d.receipt,
    verdict: d.verdict,
    override: d.verdict === "HOLD" && opts.override,
    by: opts.by,
    venue: i.venue,
    symbol: i.symbol,
    side: i.side,
    quantity: i.quantity,
    mid: (d.inputs?.brokerQuote as { price: number } | null | undefined)?.price ?? null,
    result,
  });
  if (result.ok) {
    if (i.side === "buy" && i.instrument !== "option") marks.bought(scope, i.symbol, i.origin === "core" || i.origin === "moonshot" || i.origin === "breakout" || i.origin === "trend" || i.origin === "swing" ? i.origin : "active", result.price ?? i.estPrice);
    const day = store.day(scope);
    day.trades += 1;
    store.saveDay(scope, day);
    notify("NOSHTOCK", result.message).catch(() => undefined);
  }
  return result;
}
