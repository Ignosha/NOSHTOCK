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
 *        autopilot → send GO orders; HOLD and NO-GO are never sent. A held buy
 *                    may be judged again and sent if it turns GO (heldOrders.ts)
 */
import { dailyReport } from "./report";
import { trackBench } from "../records";
import { paperBreakout, paperPass, paperTrades } from "./paperDesk";
import { ideaPass, testIdeas } from "./ideaDesk";
import { forecastPass } from "./forecaster";
import { swingBought, swingRead } from "./swing";
import { phoneAnswers, phoneOn, readAnswer, tellPhone } from "../phone";
import { dayStart, lostTooMuch, moneyMoved, readWallet } from "../wallet";
import { buildDossier, forAnalyst } from "./dossier";
import type { Proposal } from "./analyst";
import { applyReview, FREE_AI, secondOpinion } from "./local";
import { loadMemory, memoryBrief } from "../noshx/memory";
import { sweep } from "./sweep";
import { radar } from "../newsRadar";
import { execute, prepare, readAccount, tradablePairs, type AccountView, type PreparedOrder } from "../desk";
import { getChain, daysToExpiry } from "../market/cboe";
import { getDaily, getQuote, sessionOpen } from "../market/yahoo";
import { atr as atrOf } from "../quant/indicators";
import { breakoutExit, exitReason } from "../quant/exits";
import { readTrend } from "../market/trendFeed";
import { TREND_COIN, spyShare, trendBuys, trendSells, trendWords } from "../quant/trend";
import { fitQuantity, largestOrder, MIN_FRACTIONAL_ORDER_USD } from "../quant/fit";
import { blocks, checkNews } from "./newsGuard";
import { insidersFirst } from "./insiders";
import { expired, heldLimits, recheckable, whyNot } from "./heldOrders";
import { inBuyWindow, regime } from "./marketState";
import { CRYPTO_FEE, engineStatus, onEngine, runEvents, syncEngine } from "../events";
import { robinhood } from "../broker/robinhood";
import { CORE_SYMBOL, marks } from "./sleeves";
import { computeSignal, sizePosition } from "../quant/signals";
import { nativeLedger, notify } from "../native";
import { paper } from "../broker/paper";
import { store } from "../settings";
import { notionalOf, type OrderIntent } from "../gate/gate";
import { orderCap, type Policy } from "../gate/policy";

export interface QueueItem {
  id: string;
  createdAt: number;
  proposal: Proposal | null; // null for exit-rule orders
  prepared: PreparedOrder;
  status: "pending" | "sent" | "rejected" | "failed" | "recorded";
  note: string;
  stop: number | null;
  target: number | null;
  /** Suggested in a Claude chat: only a person can send it, and it lapses after a day. */
  chat?: { keep: boolean };
}

export interface LogLine {
  t: number;
  level: "info" | "warn" | "error";
  text: string;
}

let queue: QueueItem[] = [];
let log: LogLine[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
let nextCycle = 0;
let nextGuard = 0;
let exiting = false;
let fast = false;
let busy = false;
let lastMemo = "";
let testing = false;
let closing = false; // the app is about to restart for an update
let cryptoNote = "";
/** The app's own core reports errors as plain text. */
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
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
    `arbitrage, lag, tail, spread and incentive orders on Kalshi are run by the engine, not by you`,
    `event contracts ${p.events ? (p.eventsLive ? "on, live when Autopilot is live" : "on, paper only") : "off"}`,
    `crypto ${(p.cryptoPct * 100).toFixed(0)}% in Bitcoin while its trend is up is run by the desk, not by you`,
    `growth core ${(p.corePct * 100).toFixed(0)}% in SPY and moonshots up to ${(p.moonshotPct * 100).toFixed(0)}% are run by the desk, not by you`,
    `short selling ${p.allowShort ? "allowed" : "disabled"}`,
  ].join("\n");
}

/** What the owner said beats the app's own rules. Orders the owner approves are not affected. */
export function ownerBlocks(i: Pick<OrderIntent, "origin" | "side" | "symbol">): string {
  if (i.origin === "person" || i.origin === "test") return "";
  if (i.side === "buy" && store.buyingPaused()) return `You paused buying until ${new Date(store.owner().pausedUntil).toLocaleString()}.`;
  if (i.side === "sell" && store.owner().keep.includes(i.symbol)) return `You asked to keep ${i.symbol}.`;
  return "";
}

async function act(item: QueueItem) {
  const blocked = ownerBlocks(item.prepared.decision.intent);
  if (blocked) {
    item.status = "rejected";
    item.note = blocked;
    queue = [item, ...queue].slice(0, 200);
    emit();
    return;
  }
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

/** Orders sent moments ago may not show in the account yet; never send the same one twice. */
const recent = new Map<string, number>();
const justSent = (side: string, symbol: string) => Date.now() - (recent.get(`${side}|${symbol}`) ?? 0) < 10 * 60_000;

/** A newer check replaces an unsent one for the same symbol and side. */
function supersede(side: string, symbol: string) {
  for (const q of queue) {
    const i = q.prepared.decision.intent;
    if (q.status === "pending" && i.side === side && i.symbol === symbol && i.origin !== "person") {
      q.status = "rejected";
      q.note = "Replaced by a newer check.";
    }
  }
}

async function send(intent: OrderIntent, stop: number | null, target: number | null): Promise<QueueItem> {
  const prepared = await prepare(intent);
  supersede(intent.side, intent.symbol);
  const item: QueueItem = { id: prepared.decision.intent.id, createdAt: Date.now(), proposal: null, prepared, status: "pending", note: "", stop, target };
  await act(item);
  if (item.status === "sent") recent.set(`${intent.side}|${intent.symbol}`, Date.now());
  say(item.status === "sent" ? "info" : "warn", `${intent.side.toUpperCase()} ${intent.symbol}: ${prepared.decision.verdict} · ${item.note}`);
  return item;
}

/** The order cap follows the account, so wins compound and losses shrink the next bet. */
function resize(acct: AccountView) {
  const p = store.policy();
  const cap = orderCap(p, acct.equity);
  if (Math.abs(cap / p.maxOrderNotional - 1) < 0.05) return;
  store.savePolicy({ ...p, maxOrderNotional: cap });
  say("info", `Order cap is now $${cap.toFixed(2)}, following the account.`);
}

async function renew(acct?: AccountView | null) {
  const list = robinhood.state === "connected" ? await tradablePairs().catch(() => undefined) : undefined;
  await syncEngine(timer != null, acct, list).catch((e) => say("warn", `Engine: ${reason(e)}`));
}

/** Sell a breakout when its stop or target says so. `price` must be live. */
async function checkBreakout(pos: AccountView["positions"][number], price: number, scope: string): Promise<boolean> {
  const m = marks.get(scope, pos.symbol);
  if (!m?.atr5 || pos.avgCost == null || !(pos.quantity > 0)) return false;
  const x = breakoutExit({ price, avgCost: pos.avgCost, high: marks.high(scope, pos.symbol, price, pos.avgCost), atr5: m.atr5, took: !!m.took });
  if (!x) return false;
  const half = Math.floor((pos.quantity / 2) * 1e8) / 1e8;
  // Half of a very small position is below the broker's minimum, so it all goes.
  const partial = x.sell === "half" && half * price >= MIN_FRACTIONAL_ORDER_USD;
  say("info", `Exit signal ${pos.symbol}: ${x.why}`);
  const item = await send({ ...intentBase(pos.symbol), origin: "exit-rule", instrument: "crypto", side: "sell", quantity: partial ? half : pos.quantity, orderType: "market", limitPrice: null, estPrice: price, thesis: `Exit rule: ${x.why}.` }, null, null);
  if (item.status === "sent" && partial) {
    marks.patch(scope, pos.symbol, { took: true });
    recent.delete(`sell|${pos.symbol}`);
  }
  return true;
}

/** Every second while a breakout is held. */
async function watchBreakouts() {
  const scope = store.accountScope(store.settings());
  const held = marks.breakouts(scope).filter((s) => !justSent("sell", s) && !store.owner().keep.includes(s));
  if (fast || !held.length || store.killSwitch()) return;
  fast = true;
  try {
    const { prices } = await engineStatus();
    const due = held.filter((s) => {
      const price = prices[s.replace(/-USD$/, "")];
      const m = marks.get(scope, s);
      if (!price || !m?.atr5) return false;
      const high = Math.max(m.high, price);
      if (high > m.high) marks.patch(scope, s, { high });
      return breakoutExit({ price, avgCost: m.entry ?? high, high, atr5: m.atr5, took: !!m.took }) != null;
    });
    if (!due.length) return;
    const acct = await readAccount();
    for (const s of due) {
      const pos = acct.positions.find((p) => p.symbol === s && p.instrument === "crypto");
      if (pos) await checkBreakout(pos, prices[s.replace(/-USD$/, "")], scope);
    }
  } catch (e) {
    say("warn", `Breakout exits: ${reason(e)}`);
  } finally {
    fast = false;
  }
}

let entering = false;
/** A volume breakout from the engine: buy at once, through the same gate as everything else. */
async function buyBreakout(sig: { coin: string; price: number; z: number; atr5: number }) {
  const policy = store.policy();
  const symbol = `${sig.coin}-USD`;
  if (timer) paperBreakout(symbol, sig.price); // the paper twin takes every one
  if (!timer || entering || store.killSwitch() || !(policy.cryptoPct > 0) || !policy.cryptoBreakouts || justSent("buy", symbol)) return;
  entering = true;
  try {
    const acct = await readAccount();
    if (!acct.equity || acct.positions.some((p) => p.instrument === "crypto")) return;
    const cash = spendable(acct);
    const dollars = Math.min(acct.equity * policy.cryptoPct, policy.maxOrderNotional, cash ?? Infinity) * 0.98;
    if (dollars < MIN_FRACTIONAL_ORDER_USD) return;
    const item = await send({ ...intentBase(symbol), origin: "breakout", instrument: "crypto", side: "buy", quantity: Math.floor((dollars / sig.price) * 1e8) / 1e8, orderType: "market", limitPrice: null, estPrice: sig.price, thesis: `Volume breakout: ${sig.z.toFixed(1)} sigma above normal, buyers in control, price above its five-minute range.` }, null, null);
    if (item.status === "sent") marks.patch(store.accountScope(store.settings()), symbol, { atr5: sig.atr5, entry: sig.price });
  } catch (e) {
    say("warn", `Breakout ${sig.coin}: ${reason(e)}`);
  } finally {
    entering = false;
  }
}

async function exitsPass(policy: Policy) {
  exiting = true;
  try {
    return await sellWhatIsDue(policy);
  } finally {
    exiting = false;
  }
}

async function sellWhatIsDue(policy: Policy) {
  const acct = await readAccount();
  resize(acct);
  await renew(acct);
  const regimes = acct.positions.some((p) => p.instrument === "crypto") ? await engineStatus().then((s) => s.coins, () => []) : [];
  const scope = store.accountScope(store.settings());
  marks.keep(scope, acct.positions.map((p) => p.symbol));
  for (const pos of acct.positions.filter((p) => p.instrument !== "option" && p.quantity > 0)) {
    if (testing && pos.symbol === TREND_COIN) continue; // the test sells its own coins
    try {
      const sleeve = marks.sleeve(scope, pos.symbol, policy);
      if (sleeve === "core" || (sleeve === "swing" && policy.shortTerm) || justSent("sell", pos.symbol) || store.owner().keep.includes(pos.symbol)) continue;
      if (sleeve === "trend") {
        await sellTrend(pos);
        continue;
      }
      const [d, q] = await Promise.all([getDaily(pos.symbol, "1y"), getQuote(pos.symbol)]);
      if (pos.instrument === "equity" && !sessionOpen(q)) continue; // checked again when the market opens
      if (sleeve === "breakout" && marks.get(scope, pos.symbol)?.atr5) {
        await checkBreakout(pos, q.price, scope);
        continue;
      }
      const shock = regimes.find((c) => `${c.coin}-USD` === pos.symbol)?.regime === "SHOCK";
      const paperPos = acct.venue === "paper" ? paper.book().positions.find((p) => paper.key(p) === pos.key) : null;
      if (paperPos) paper.mark(pos.key, q.price);
      const a = atrOf(d.bars, 14);
      let why = "";
      if (a && pos.avgCost != null) {
        const sig = computeSignal(pos.symbol, d.bars);
        why = exitReason({
          sleeve: sleeve === "moonshot" ? "moonshot" : "active", price: q.price, prevClose: q.prevClose, avgCost: pos.avgCost, atr: a, high: marks.high(scope, pos.symbol, q.price, pos.avgCost),
          stance: sig.stance, composite: sig.composite, stop: shock ? null : paperPos?.stop, target: paperPos?.target,
          // Volatility shock: stops move to half their usual distance.
          policy: shock ? { ...policy, stopAtr: policy.stopAtr / 2, trailAtr: policy.trailAtr / 2 } : policy,
        });
      }
      if (!why && policy.newsGuard && pos.instrument === "equity") {
        const n = await checkNews(pos.symbol, q.changePct, true).catch(() => null);
        if (n?.action === "sell") why = `bad news: ${n.reason}`;
        else if (n?.action === "block") say("warn", `${pos.symbol}: unconfirmed bad news, holding but not buying more. ${n.reason}`);
      }
      if (!why) continue;
      say("info", `Exit signal ${pos.symbol}: ${why}`);
      await send({
        ...intentBase(pos.symbol),
        origin: "exit-rule",
        instrument: pos.instrument === "crypto" ? "crypto" : "equity",
        side: "sell",
        quantity: units(pos),
        orderType: "market",
        limitPrice: null,
        estPrice: q.price,
        thesis: `Exit rule: ${why}.`,
      }, null, null);
    } catch (e) {
      say("warn", `Exit check ${pos.symbol}: ${reason(e)}`);
    }
  }
  return acct;
}

async function buyShares(origin: "core" | "moonshot", symbol: string, dollars: number, thesis: string) {
  const q = await getQuote(symbol);
  if (!sessionOpen(q)) return;
  const quantity = store.policy().allowFractional ? Math.floor((dollars / q.price) * 1e6) / 1e6 : Math.floor(dollars / q.price);
  if (quantity * q.price < MIN_FRACTIONAL_ORDER_USD) return;
  await send({ ...intentBase(symbol), origin, instrument: "equity", side: "buy", quantity, orderType: "market", limitPrice: null, estPrice: q.price, thesis }, null, null);
}

const holdsBitcoin = (acct: AccountView) => acct.positions.some((p) => p.symbol === TREND_COIN && p.quantity > 0);

/** Growth core: build SPY up to its share of the account and hold it. Only money parked here for Bitcoin is ever sold. */
async function corePass(acct: AccountView, policy: Policy) {
  if (policy.shortTerm || !(policy.corePct > 0) || !acct.equity || justSent("buy", CORE_SYMBOL)) return;
  const held = acct.positions.find((p) => p.symbol === CORE_SYMBOL && p.instrument === "equity");
  const price = held ? (await getQuote(CORE_SYMBOL)).price : 0;
  const share = spyShare(policy, policy.parkIdle ? await readTrend().catch(() => null) : null, holdsBitcoin(acct));
  const gap = share * acct.equity - (held ? held.quantity * price : 0);
  if (gap < Math.max(MIN_FRACTIONAL_ORDER_USD, acct.equity * 0.05)) return;
  const cash = spendable(acct);
  await buyShares("core", CORE_SYMBOL, Math.min(gap, policy.maxOrderNotional * 0.99, cash == null ? Infinity : cash * 0.95), `Hold ${(share * 100).toFixed(0)}% of the account in SPY${share > policy.corePct ? ", including money waiting for Bitcoin's trend to turn up" : ""}.`);
}

const UNPARKED = "noshtock.unparkedAt";
/** Sell the SPY that was only waiting for Bitcoin. True while that has to finish before Bitcoin is bought. */
async function unpark(acct: AccountView, policy: Policy, dollars: number): Promise<boolean> {
  const spy = acct.positions.find((p) => p.symbol === CORE_SYMBOL && p.instrument === "equity");
  const q = spy ? await getQuote(CORE_SYMBOL) : null;
  const excess = spy && q ? spy.quantity * q.price - policy.corePct * acct.equity! : 0;
  if (spy && q && excess >= Math.max(MIN_FRACTIONAL_ORDER_USD, acct.equity! * 0.05)) {
    if (justSent("sell", CORE_SYMBOL)) return true;
    if (!sessionOpen(q)) {
      say("info", "Crypto: Bitcoin is a buy. Waiting for the stock market to open, to sell the SPY held for it.");
      return true;
    }
    const quantity = Math.floor(Math.min(excess, policy.maxOrderNotional * 0.99) / q.price * 1e6) / 1e6;
    localStorage.setItem(UNPARKED, String(Date.now()));
    await send({ ...intentBase(CORE_SYMBOL), origin: "exit-rule", instrument: "equity", side: "sell", quantity: Math.min(quantity, spy.quantity), orderType: "market", limitPrice: null, estPrice: q.price, thesis: "Bitcoin's trend turned up: selling the SPY that was waiting for it." }, null, null);
    return true;
  }
  // Sale money can take a day to be spendable on crypto. Buying with half of it would lock in a half-size position.
  if (dollars < acct.equity! * policy.cryptoPct * 0.8 && Date.now() - Number(localStorage.getItem(UNPARKED) ?? 0) < 5 * 86_400_000) {
    say("info", "Crypto: waiting for the SPY sale to settle before buying Bitcoin.");
    return true;
  }
  return false;
}

/** Days, not months: Nasdaq dips and Bitcoin's fund, decided just before the close. */
async function swingPass(acct: AccountView, policy: Policy) {
  if (!policy.shortTerm || !acct.equity || testing) return;
  const cash = spendable(acct) ?? 0;
  const view = await swingRead(policy, { equity: acct.equity, cash, positions: acct.positions }, store.owner().keep, CORE_SYMBOL);
  cryptoNote = view.words;
  say("info", view.words);
  for (const s of view.steps) {
    if (justSent(s.side, s.symbol)) continue;
    const price = view.quotes[s.symbol]!.price;
    const own = acct.positions.find((p) => p.symbol === s.symbol)?.quantity ?? 0;
    const quantity = s.side === "sell" ? (s.all ? own : Math.min(own, Math.floor((s.dollars / price) * 1e6) / 1e6)) : Math.floor((Math.min(s.dollars, store.policy().maxOrderNotional * 0.99) / price) * 1e6) / 1e6;
    if (!(quantity > 0)) continue;
    const item = await send({ ...intentBase(s.symbol), origin: s.side === "buy" ? "swing" : "exit-rule", instrument: "equity", side: s.side, quantity, orderType: "market", limitPrice: null, estPrice: price, thesis: s.symbol === CORE_SYMBOL ? "Money held long term in SPY moves to the short-term plan." : view.words }, null, null);
    if (item.status === "sent" && s.side === "buy") swingBought(s.symbol);
  }
}

/** Bitcoin while its trend is up; SPY or cash while it is not. It always says which, and why. */
async function cryptoPass(acct: AccountView, policy: Policy) {
  if (policy.shortTerm || !(policy.cryptoPct > 0) || !acct.equity || testing) return;
  const t = await readTrend();
  if (!t) {
    say("warn", "Crypto: Bitcoin's daily prices could not be read, so nothing was bought.");
    return;
  }
  const held = holdsBitcoin(acct);
  const spy = acct.positions.find((p) => p.symbol === CORE_SYMBOL && p.instrument === "equity");
  const inSpy = spy ? spy.quantity * (spy.avgCost ?? 0) : 0;
  cryptoNote = trendWords(t, held, inSpy > (policy.corePct + policy.cryptoPct / 2) * acct.equity || spyShare(policy, t, held) > policy.corePct, policy.earlyBitcoin);
  say("info", `Crypto: ${cryptoNote}`);
  if (held || !trendBuys(t, policy.earlyBitcoin) || justSent("buy", TREND_COIN)) return;
  const q = await getQuote(TREND_COIN);
  const dollars = Math.min(acct.equity * policy.cryptoPct, store.policy().maxOrderNotional, (spendable(acct) ?? 0) * 0.97) * 0.98;
  // With enough cash already, Bitcoin does not wait for the stock market to open.
  if (policy.parkIdle && dollars < acct.equity * policy.cryptoPct * 0.8 && (await unpark(acct, policy, dollars))) return;
  if (dollars < MIN_FRACTIONAL_ORDER_USD) {
    say("warn", `Crypto: only $${Math.max(0, dollars).toFixed(2)} is free, and the smallest order is $${MIN_FRACTIONAL_ORDER_USD}.`);
    return;
  }
  await send({ ...intentBase(TREND_COIN), origin: "trend", instrument: "crypto", side: "buy", quantity: Math.floor((dollars / q.price) * 1e8) / 1e8, orderType: "market", limitPrice: null, estPrice: q.price, thesis: cryptoNote }, null, null);
}

/** Crypto orders take eight decimals; a holding can carry more. */
const units = (p: { instrument: string; quantity: number }) => (p.instrument === "crypto" ? Math.floor(p.quantity * 1e8 + 1e-6) / 1e8 : p.quantity);

async function sellTrend(pos: AccountView["positions"][number]) {
  const t = await readTrend();
  if (!t) throw new Error("daily prices could not be read, so the trend was not checked");
  const early = store.policy().earlyBitcoin;
  if (!trendSells(t, early)) return;
  const q = await getQuote(pos.symbol);
  await send({ ...intentBase(pos.symbol), origin: "exit-rule", instrument: "crypto", side: "sell", quantity: units(pos), orderType: "market", limitPrice: null, estPrice: q.price, thesis: `Trend ended. ${trendWords(t, true, false, early)}` }, null, null);
}

const TEST_USD = 1.5;
/** Buy and sell $1.50 of Bitcoin with real money, to prove the whole path works. Only a person starts this. */
export async function testTrade(): Promise<string> {
  const s = store.settings();
  if (s.venue !== "robinhood" || robinhood.state !== "connected") throw new Error("Start real trading first.");
  if (busy || testing || closing) throw new Error("The desk is busy with a check. Try again in a minute.");
  testing = true;
  try {
    const before = await readAccount();
    if (before.positions.some((p) => p.symbol === TREND_COIN)) return "You already hold Bitcoin in this account, so real orders work.";
    const order = async (side: "buy" | "sell", quantity: number, estPrice: number) => {
      const prepared = await prepare({ ...intentBase(TREND_COIN), origin: "test", instrument: "crypto", side, quantity, orderType: "market", limitPrice: null, estPrice, thesis: "Real-money connection test" });
      const d = prepared.decision;
      if (d.verdict !== "GO") throw new Error(`The test ${side} was stopped: ${d.rules.filter((x) => x.result === "NO-GO" || x.result === "HOLD").map((x) => `${x.label}, ${x.reason}`).join(" · ")}`);
      const r = await execute(prepared, { override: false, by: "person" });
      say(r.ok ? "info" : "warn", `Test ${side}: ${r.message}`);
      if (!r.ok) throw new Error(`Robinhood did not accept the test ${side}: ${r.message}`);
      return r.price ?? estPrice;
    };
    const q = await getQuote(TREND_COIN);
    const quantity = Math.floor((TEST_USD / q.price) * 1e8) / 1e8;
    const bought = await order("buy", quantity, q.price);
    let have = 0;
    for (let i = 0; i < 8 && !(have > 0); i++) {
      await new Promise((f) => setTimeout(f, 2_000));
      have = (await readAccount().catch(() => null))?.positions.find((p) => p.symbol === TREND_COIN)?.quantity ?? 0;
    }
    if (!(have > 0)) throw new Error("The test buy was sent, but the Bitcoin has not shown up yet. The desk sells it at its next check.");
    const sold = await order("sell", Math.min(have, quantity), bought);
    const cost = quantity * (bought - sold) + quantity * (bought + sold) * CRYPTO_FEE;
    return `It works. Robinhood bought and sold $${(quantity * bought).toFixed(2)} of Bitcoin with real money. The test ${cost >= 0 ? "cost" : "made"} about $${Math.abs(cost).toFixed(2)}.`;
  } finally {
    testing = false;
    emit();
  }
}

async function eventsPass(acct: AccountView, policy: Policy) {
  if (!policy.events || store.buyingPaused()) return;
  const r = await runEvents(acct);
  for (const line of r.log) say("info", `Predictions: ${line}`);
}

/** One high-risk stock at a time: very volatile, liquid, and already strongly rising. */
async function moonshotPass(acct: AccountView, policy: Policy) {
  const scope = store.accountScope(store.settings());
  if (!(policy.moonshotPct > 0) || !acct.equity || marks.moonshots(scope).length) return;
  const mood = await regime();
  if (mood.cautious) {
    say("info", `Moonshots are paused: ${mood.why}.`);
    return;
  }
  const held = new Set(acct.positions.map((p) => p.symbol));
  const pick = sweep.moonshots(20).find((r) => !held.has(r.symbol) && !blocks()[r.symbol]);
  if (!pick) {
    say("info", "Moonshot: nothing qualifies yet. The market sweep has to find a volatile, liquid stock that is rising strongly.");
    return;
  }
  const cash = spendable(acct);
  await buyShares("moonshot", pick.symbol, largestOrder(acct.equity, cash, { ...policy, maxPositionPct: policy.moonshotPct }), `Moonshot: composite ${pick.composite}, volatility ${((pick.vol20 ?? 0) * 100).toFixed(0)}% a year. Most of these lose money.`);
}

/** The growth plan, full-market mode and the small-company test need fresh market readings. */
function ensureSweep() {
  const s = store.settings();
  const st = sweep.state();
  const stale = !st.lastPassCompletedAt || Date.now() - st.lastPassCompletedAt > 12 * 3600_000;
  if (stale && !st.running) {
    say("info", "Scanning the whole market in the background (10 to 60 minutes).");
    sweep.start(s.secContact, { etfs: s.sweepEtfs }).catch((e) => say("warn", `Market scan: ${reason(e)}`));
  }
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

/** Dollars still free in the account-wide risk budget after every open position's stop. */
async function riskRoom(acct: AccountView, policy: Policy): Promise<number> {
  if (!acct.equity) return 0;
  const scope = store.accountScope(store.settings());
  const used = await Promise.all(acct.positions.filter((p) => p.instrument !== "option" && p.quantity > 0).map(async (p) => {
    const sleeve = marks.sleeve(scope, p.symbol, policy);
    if (sleeve === "core") return 0;
    const a = atrOf((await getDaily(p.symbol, "1y")).bars, 14);
    return a ? p.quantity * a * (sleeve === "moonshot" ? 3 : policy.stopAtr) : 0;
  }));
  return acct.equity * policy.maxPortfolioRiskPct - used.reduce((x, y) => x + y, 0);
}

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
  const quantity = fitQuantity({ quantity: dossierSizing.shares * ((await regime()).cautious ? 0.5 : 1), price: q.price, equity, buyingPower: spendable(acct), policy, crypto, risk: { room: await riskRoom(acct, policy), perUnit: q.price - dossierSizing.stop } });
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
async function rulesCycle(symbols: string[], acct: AccountView, policy: Policy, why = "Free rules") {
  const mood = await regime();
  if (mood.cautious) say("info", `Half-size buys: ${mood.why}.`);
  let room = await riskRoom(acct, policy);
  const bench = await getDaily("SPY", "2y").then((d) => d.bars, () => undefined);
  let cash = spendable(acct);
  for (const symbol of symbols) {
    if (justSent("buy", symbol)) continue;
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
      const quantity = sized ? fitQuantity({ quantity: sized.shares * (mood.cautious ? 0.5 : 1), price: q.price, equity: acct.equity, buyingPower: cash, policy, crypto, risk: { room, perUnit: q.price - sized.stop } }) : 0;
      if (!sized || quantity <= 0) {
        say("warn", `${symbol}: could not size an order (equity, buying power or the account risk budget is missing or used up).`);
        continue;
      }
      const item = await send({
        ...intentBase(symbol),
        origin: "rules",
        instrument: crypto ? "crypto" : "equity",
        side: "buy",
        quantity,
        orderType: "market",
        limitPrice: null,
        estPrice: q.price,
        thesis: `${why}: quant composite ${sig.composite} is LONG. No AI research was done.`,
      }, sized.stop, sized.target);
      if (item.status === "sent") {
        room -= quantity * (q.price - sized.stop);
        if (cash != null) cash = Math.max(0, cash - quantity * q.price);
      }
    } catch (e) {
      say("warn", `${symbol}: ${reason(e)}`);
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
    say("warn", `No second opinion on ${pr.symbol}: ${reason(e)}`);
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

/** Confirmed good news on a name the model already likes. It is sized and judged like any other buy. */
async function newsBuyPass(acct: AccountView, policy: Policy) {
  if (!policy.newsBuys) return;
  const held = new Set(acct.positions.map((p) => p.symbol));
  const hit = radar()?.rows.find((r) => r.action === "BUY" && !held.has(r.symbol) && !justSent("buy", r.symbol) && !(policy.corePct > 0 && r.symbol === CORE_SYMBOL));
  if (!hit) return;
  say("info", `Good news on ${hit.symbol}: ${hit.title} (${hit.publisher})`);
  await rulesCycle([hit.symbol], acct, policy, `News: "${hit.title.slice(0, 120)}" (${hit.publisher})`);
}

/** Between cycles: check for reasons to sell, then for confirmed news. No AI research. */
/** Both accounts judged together: a bad day on one stops buying on the other. */
async function wholeAccount(): Promise<void> {
  if (store.settings().venue !== "robinhood" || !store.policy().eventsLive) return;
  const w = await readWallet();
  if (w.total == null) return;
  store.addSnapshot(w.total, "combined");
  const known = store.dayStart();
  let start = dayStart(w.total);
  const moved = moneyMoved(store.lastFunds(), w.robinhood);
  store.saveLastFunds(w.robinhood);
  if (moved) {
    if (known?.day === start.day) store.saveDayStart((start = { ...start, total: start.total + moved }));
    const scope = store.accountScope(store.settings());
    const day = store.day(scope);
    if (day.startEquity != null) store.saveDay(scope, { ...day, startEquity: day.startEquity + moved });
    say("info", `$${Math.abs(moved).toFixed(2)} was ${moved > 0 ? "added to" : "taken out of"} Robinhood. It is not counted as a ${moved > 0 ? "gain" : "loss"}.`);
    await nativeLedger.append({ kind: "funds", moved });
  }
  await trackBench(w.total, moved).catch(() => undefined); // tried again in 5 minutes
  if (start.stopped || !lostTooMuch(start.total, w.total)) return;
  store.saveDayStart({ ...start, stopped: true });
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  store.saveOwner({ ...store.owner(), pausedUntil: Math.max(store.owner().pausedUntil, midnight.getTime()) });
  const text = `Robinhood and Kalshi together are down from $${start.total.toFixed(2)} to $${w.total.toFixed(2)} today. Buying is paused until tomorrow.`;
  say("warn", text);
  await renew();
  await nativeLedger.append({ kind: "day-stop", from: start.total, to: w.total });
  await notify("NOSHTOCK", text);
  await tellPhone("Buying is paused", text);
}

let askedPhone = 0;
/** Approve and Reject pressed on the phone. Asked only while something is waiting. */
async function phonePass(): Promise<void> {
  const waiting = queue.filter((q) => q.chat && q.status === "pending");
  if (!phoneOn() || !waiting.length || Date.now() - askedPhone < 15_000) return;
  askedPhone = Date.now();
  const oldest = Math.min(...waiting.map((q) => q.createdAt));
  for (const text of await phoneAnswers(Math.floor(oldest / 1000))) {
    const a = readAnswer(text);
    const item = a && queue.find((q) => q.id === a.id && q.status === "pending");
    if (!a || !item) continue;
    if (!a.yes) autopilot.reject(a.id);
    else await autopilot.approve(a.id, false);
    const i = item.prepared.decision.intent;
    await tellPhone(`${i.side === "buy" ? "Buy" : "Sell"} ${i.symbol}`, a.yes ? item.note : "Rejected.");
  }
}

let nextHeld = 0;
const watched = new Map<string, string>();
/** Judge the app's own held buys again. Sends one only if it is GO now and inside the owner's limits; otherwise it expires. */
export async function heldPass(now = Date.now()): Promise<void> {
  const limits = () => heldLimits(store.settings().held);
  const allowed = () => limits().mode !== "off" && store.settings().autonomy === "autopilot" && !store.killSwitch() && !closing && !testing;
  if (busy || !allowed()) return;
  const due = queue.filter((q) => q.status === "pending" && recheckable(q.prepared.decision.intent, !!q.chat) && !approving.has(q.id));
  if (!due.length) return;
  busy = true;
  try {
    for (const item of due) {
      const l = limits();
      if (!allowed()) return;
      if (item.status !== "pending" || approving.has(item.id)) continue;
      const first = item.prepared.decision.intent;
      const name = `BUY ${first.symbol}`;
      const watch = (text: string) => {
        if (watched.get(item.id) === text) return;
        watched.set(item.id, text);
        say("info", `Watch only · ${name}: ${text}`);
      };
      const drop = async (why: string) => {
        if (l.mode === "watch") return watch(`would expire. ${why}`);
        item.status = "rejected";
        item.note = why;
        say("info", `${name}: ${why}`);
        await nativeLedger.append({ kind: "held-expired", receipt: item.prepared.decision.receipt, symbol: first.symbol, why });
      };
      if (item.prepared.scope !== store.accountScope(store.settings())) { await drop("Account or venue changed."); continue; }
      if (expired(item.createdAt, l, now)) { await drop(`Expired: still on hold after ${l.maxMinutes} minutes.`); continue; }
      const blocked = ownerBlocks(first);
      if (blocked) { await drop(blocked); continue; }
      if (justSent("buy", first.symbol)) { await drop("The same buy was sent moments ago."); continue; }
      approving.add(item.id); // a person pressing Approve now cannot send it twice
      try {
        const fresh = await prepare({ ...first, createdAt: Date.now() });
        const d = fresh.decision;
        const num = (x: unknown) => (typeof x === "number" ? x : null);
        const why = whyNot({
          verdict: d.verdict,
          failing: d.rules.filter((x) => x.result === "HOLD" || x.result === "NO-GO").map((x) => x.label),
          notional: notionalOf(d.intent),
          firstPrice: first.estPrice,
          price: num((d.inputs.quote as { price?: number } | null)?.price),
          equity: num(d.inputs.equity),
          dayStartEquity: num(d.inputs.dayStartEquity),
          vol: fresh.signal?.vol20 ?? null,
        }, l);
        // Anything may have changed while the prices were read.
        if (item.status !== "pending" || !allowed() || limits().mode !== l.mode || ownerBlocks(first)) continue;
        if (why.length) {
          if (l.mode === "watch") watch(`would keep waiting. ${why.join("; ")}`);
          else item.note = `On hold, checked again: ${why.join("; ")}`;
          continue;
        }
        if (l.mode === "watch") { watch(`would send $${notionalOf(d.intent).toFixed(2)}.`); continue; }
        item.prepared = fresh;
        const r = await execute(fresh, { override: false, by: "autopilot", stop: item.stop, target: item.target });
        item.status = r.ok ? "sent" : "failed";
        item.note = r.message;
        if (r.ok) recent.set(`buy|${first.symbol}`, Date.now());
        say(r.ok ? "info" : "warn", `${name}: hold cleared, every rule passed · ${r.message}`);
      } finally {
        approving.delete(item.id);
      }
    }
  } catch (e) {
    say("warn", `Held orders: ${reason(e)}`);
  } finally {
    busy = false;
    emit();
  }
}

async function guardPass(): Promise<void> {
  if (store.killSwitch() || exiting || testing) return;
  if (busy) {
    // Research can take minutes. Selling never waits for it.
    await exitsPass(store.policy()).catch((e) => say("warn", `Exits: ${reason(e)}`));
    return;
  }
  busy = true;
  try {
    const policy = store.policy();
    await newsBuyPass(await exitsPass(policy), policy);
  } catch (e) {
    say("warn", `Guard: ${reason(e)}`);
  } finally {
    busy = false;
    emit();
  }
}

export async function runCycle(): Promise<void> {
  if (busy || testing || closing) return;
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
    ensureSweep();
    let acct = await exitsPass(policy);
    if (acct.equity != null) store.addSnapshot(acct.equity, acct.venue);
    if (policy.corePct > 0 || policy.moonshotPct > 0 || policy.cryptoPct > 0 || policy.shortTerm || policy.events) {
      for (const pass of [swingPass, corePass, moonshotPass, cryptoPass, eventsPass]) {
        await pass(acct, policy).catch((e) => say("warn", `Growth plan: ${reason(e)}`));
        acct = await readAccount();
      }
    }
    const held = new Set(acct.positions.map((p) => p.symbol));
    if (policy.corePct > 0) held.add(CORE_SYMBOL);
    if (policy.cryptoFocus) return; // The crypto plan leaves no money for other stocks, so none are researched.
    // Outside buying hours there is nothing to research, and no reason to spend AI usage.
    if (policy.buyWindow && !(await getQuote("SPY").then((q) => inBuyWindow(q), () => false))) {
      say("info", "Outside stock buying hours (45 min after the open to 15 min before the close). Exits are still checked.");
      return;
    }
    if (s.driver === "noshx" && s.engine !== "local") {
      const before = queue.length;
      try {
        await noshxCycle(acct.positions.length);
        return;
      } catch (e) {
        // Never run a second analyst over a cycle that already proposed something.
        if (!(s.localHelper || s.rulesBackup) || queue.length !== before) throw e;
        say("warn", `Claude is unavailable (${reason(e)}). The free AI is taking this cycle.`);
        s = { ...s, engine: "local" };
      }
    }
    const symbols = await insidersFirst(await candidateSymbols(held), s.secContact, (x, n) => say("info", `${x}: ${n} insiders bought in the last 30 days.`));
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
      brief = `Track record: unfilled (${reason(e)}).`;
    }
    const { research } = await import("./analyst");
    const told = `${policySummary(policy)}\n\n${brief}`;
    const res = await research(dossiers.map(forAnalyst), told, s).catch((e) => {
      if (!s.localHelper || s.engine === "local") throw e;
      say("warn", `Claude is unavailable (${reason(e)}). The free AI is taking this cycle.`);
      return research(dossiers.map(forAnalyst), told, { ...s, engine: "local" });
    }).catch((e) => {
      if (!s.rulesBackup) throw e;
      say("warn", `No AI answered (${reason(e)}). The free rules are taking this cycle.`);
      return null;
    });
    if (!res) {
      await rulesCycle(symbols, acct, policy);
      return;
    }
    lastMemo = res.memo;
    await nativeLedger.append({ kind: "research", engine: res.engine, model: res.model, symbols, proposals: res.proposals, usage: res.usage ?? null });
    say("info", `${res.engine}: ${res.proposals.proposals.map((p) => `${p.symbol} ${p.action} (${p.conviction})`).join(" · ")}`);
    for (const first of res.proposals.proposals) {
      let pr = first;
      const dz = dossiers.find((d) => d.symbol.toUpperCase() === pr.symbol.toUpperCase());
      try {
        if (res.engine !== FREE_AI) pr = await reviewed(pr, dz ?? null);
        const built = await proposalToIntent(pr, acct, policy, dz?.sizing ?? null);
        if (!built) continue;
        const prepared = await prepare(built.intent);
        await act({ id: built.intent.id, createdAt: Date.now(), proposal: pr, prepared, status: "pending", note: "", stop: built.stop, target: built.target });
      } catch (e) {
        say("warn", `${pr.symbol}: ${reason(e)}`);
      }
    }
  } catch (e) {
    say("error", reason(e));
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

/** Run whatever is due. Called by our own timer and by the engine, which keeps time when the window is hidden. */
let nextWhole = 0;
function beat() {
  if (!timer) return;
  void watchBreakouts();
  void phonePass().catch((e) => say("warn", reason(e)));
  const now = Date.now();
  // On its own clock: a cycle every 5 minutes would otherwise always go first.
  if (now >= nextWhole) {
    nextWhole = now + 5 * 60_000;
    void wholeAccount().catch((e) => say("warn", `Whole account: ${reason(e)}`)).then(dailyReport).catch((e) => say("warn", `Daily report: ${reason(e)}`));
    ensureSweep();
    void paperPass().then(() => ideaPass(Date.now(), paperTrades().filter((t) => t.kind === "idea" && t.closed == null))).catch(() => undefined);
    void testIdeas().then((x) => x && say("info", x), () => undefined); // Paper only; a missed reading is tried again in 5 minutes.
    void forecastPass().then((x) => x && say("info", x), () => undefined);
  }
  if (now >= nextCycle && !busy) {
    nextCycle = now + Math.max(5, store.settings().cycleMinutes) * 60_000;
    nextGuard = now + 5 * 60_000;
    void runCycle();
  } else if (now >= nextGuard) {
    nextGuard = now + 5 * 60_000;
    void guardPass();
  } else if (now >= nextHeld) {
    nextHeld = now + 60_000;
    void heldPass(now);
  }
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  onEngine<null>("engine-tick", beat);
  onEngine<string>("engine-log", (text) => say("info", text));
  onEngine<{ coin: string; price: number; z: number; atr5: number }>("breakout", (s) => void buyBreakout(s));
  for (const e of ["noshtock:kill", "noshtock:policy", "noshtock:settings"]) window.addEventListener(e, () => void syncEngine(timer != null).catch(() => undefined));
}

const approving = new Set<string>();
export const autopilot = {
  queue: () => queue,
  log: () => log,
  memo: () => lastMemo,
  cryptoNote: () => cryptoNote,
  busy: () => busy,
  running: () => timer != null,
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  start() {
    if (timer || closing) return;
    store.setAutopilotOn(true);
    const minutes = Math.max(5, store.settings().cycleMinutes);
    wire();
    nextCycle = 0;
    timer = setInterval(beat, 15_000);
    say("info", `Scheduler on: every ${minutes} min, with a news and crash check every 5 min`);
    beat();
  },
  stop() {
    store.setAutopilotOn(false);
    if (timer) clearInterval(timer);
    timer = null;
    void syncEngine(false).catch(() => undefined);
    say("info", "Scheduler off");
  },
  /** Nothing is being checked, sent or signed in, and the last order has had time to show in the account. */
  idle(): boolean {
    const settled = queue.every((q) => q.status !== "sent" || Date.now() - q.createdAt > 5 * 60_000);
    return settled && !busy && !testing && !exiting && !entering && !fast && !approving.size && !["connecting", "awaiting-browser"].includes(robinhood.state);
  },
  /** Stop starting anything, without forgetting that Autopilot was on. Returns how to carry on. */
  hold(): () => void {
    const was = timer != null;
    closing = true;
    if (timer) clearInterval(timer);
    timer = null;
    void syncEngine(false).catch(() => undefined);
    return () => {
      closing = false;
      if (was) autopilot.start();
    };
  },
  /** The owner changed something outside this window. The engine hears it now, not at the next check. */
  async ownerChanged(text: string) {
    say("info", text);
    await renew();
  },
  /** A trade written up in a Claude chat. It is judged and queued, and never sent from here, whatever the mode. */
  async suggest(t: { symbol: string; side: "buy" | "sell"; dollars: number; reason: string; keep: boolean }): Promise<QueueItem> {
    const crypto = t.symbol.endsWith("-USD");
    const q = await getQuote(t.symbol);
    const unit = crypto ? 1e8 : 1e6;
    let quantity = Math.floor((t.dollars / q.price) * unit) / unit;
    if (t.side === "sell") {
      const held = (await readAccount()).positions.find((p) => p.symbol === t.symbol)?.quantity ?? 0;
      if (!(held > 0)) throw new Error(`There is no ${t.symbol} in the account to sell.`);
      quantity = Math.min(quantity, held);
    }
    const prepared = await prepare({ ...intentBase(t.symbol), origin: "person", instrument: crypto ? "crypto" : "equity", side: t.side, quantity, orderType: "market", limitPrice: null, estPrice: q.price, thesis: `Asked for in a Claude chat: ${t.reason}` });
    const d = prepared.decision;
    const no = d.verdict === "NO-GO";
    const item: QueueItem = {
      id: d.intent.id, createdAt: Date.now(), proposal: null, prepared, status: no ? "rejected" : "pending", stop: null, target: null, chat: { keep: t.keep },
      note: no ? `NO-GO: ${d.rules.filter((x) => x.result === "NO-GO").map((x) => x.label).join(", ")}` : "Waiting for you to press Approve in NOSHTOCK.",
    };
    queue = [item, ...queue].slice(0, 200);
    emit();
    if (!no) {
      const what = `${t.side === "buy" ? "Buy" : "Sell"} $${(quantity * q.price).toFixed(2)} of ${t.symbol}`;
      await tellPhone(`${what}?`, `${t.reason}\nRisk rules: ${d.verdict}. It lapses in 24 hours.`, [{ label: "Approve", says: `approve ${item.id}` }, { label: "Reject", says: `reject ${item.id}` }]).catch((e) => say("warn", reason(e)));
    }
    return item;
  },
  async approve(id: string, override: boolean) {
    if (closing) return;
    const item = queue.find((q) => q.id === id);
    if (!item || item.status !== "pending") return;
    if (item.prepared.scope !== store.accountScope(store.settings())) {
      item.status = "rejected";
      item.note = "Account or venue changed. Create a new proposal.";
      emit();
      return;
    }
    if (item.chat && Date.now() - item.createdAt > 24 * 3_600_000) {
      item.status = "rejected";
      item.note = "Older than a day. Ask for it again.";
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
      if (r.ok && item.chat?.keep) store.keep(item.prepared.decision.intent.symbol, true);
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
