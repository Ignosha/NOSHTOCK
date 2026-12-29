/** Answers Claude chats. The extension on this computer relays each request to this page. */
import { forecastNote, forecastRecord, forecasts } from "../agent/forecaster";
import { autopilot } from "../agent/autopilot";
import { readAccount } from "../desk";
import { engineStatus, eventsState } from "../events";
import { getDaily, getQuote } from "../market/yahoo";
import { chatNative, nativeLedger, notify } from "../native";
import { compact, runTool } from "../noshx/tools";
import { computeSignal } from "../quant/signals";
import { robinhood } from "../broker/robinhood";
import { store } from "../settings";
import { updater } from "../updater";
import { buildReport } from "../agent/report";
import { paperRecords } from "../agent/paperDesk";
import { readWallet } from "../wallet";
import { versus } from "../records";
import { CHAT_TOOLS, mcpList } from "./spec";

const MAX_REPLY = 40_000;
const failed = (e: unknown) => ({ unavailable: e instanceof Error ? e.message : String(e) });
const at = (t: number) => new Date(t).toISOString();

/** Account numbers never leave the app, wherever they turn up in a record. */
export function mask(text: string, secrets: string[]): string {
  return secrets.filter((x) => x.length >= 6).reduce((t, x) => t.replaceAll(x, `••••${x.slice(-4)}`), text);
}

async function account() {
  const a = await readAccount();
  return {
    total: a.equity,
    cash: a.cash,
    positions: await Promise.all(a.positions.map(async (p) => {
      const price = p.instrument === "option" ? null : await getQuote(p.symbol).then((q) => q.price, () => null);
      return { symbol: p.symbol, kind: p.instrument, quantity: p.quantity, averageCost: p.avgCost, price, value: price == null ? null : price * p.quantity, kept: store.owner().keep.includes(p.symbol) };
    })),
  };
}

const waiting = () =>
  autopilot.queue().filter((q) => q.status === "pending").map((q) => {
    const i = q.prepared.decision.intent;
    return { id: q.id, since: at(q.createdAt), side: i.side, symbol: i.symbol, quantity: i.quantity, about: i.quantity * i.estPrice, verdict: q.prepared.decision.verdict, note: q.note };
  });

async function changed(what: string, detail: Record<string, unknown>) {
  await nativeLedger.append({ kind: "chat", what, ...detail });
  await autopilot.ownerChanged(`From a Claude chat: ${what}`);
  await notify("NOSHTOCK · from a Claude chat", what).catch(() => undefined);
}

const run: Record<string, (a: any) => Promise<unknown>> = {
  async noshtock_status() {
    const s = store.settings();
    const o = store.owner();
    return {
      version: updater.view().current,
      money: s.venue === "robinhood" ? "real money at Robinhood" : "paper, no real money",
      autopilotOn: autopilot.running(),
      mode: s.autonomy,
      emergencyStop: store.killSwitch(),
      buyingPausedUntil: o.pausedUntil > Date.now() ? at(o.pausedUntil) : null,
      neverSellByItself: o.keep,
      robinhood: robinhood.state,
      wholeAccount: await readWallet().then((w) => ({ total: w.total, robinhood: w.robinhood.equity, kalshi: w.kalshi ? { cash: w.kalshi.cash, openBetsAtCost: w.kalshi.open, wonNotPaidYet: w.kalshi.owed } : w.why, startedToday: store.dayStart()?.total ?? null }), failed),
      againstHoldingSpy: await readWallet().then((w) => versus(w.total)).catch(failed),
      account: await account().catch(failed),
      plan: autopilot.cryptoNote() || null,
      waitingForApproval: waiting(),
      latest: autopilot.log().slice(-15).map((l) => ({ at: at(l.t), level: l.level, text: l.text })),
    };
  },
  noshtock_history: async ({ limit }) => JSON.parse((await runTool("read_ledger", { limit: limit ?? 20 })).content[0]!.text),
  async noshtock_kalshi() {
    const [bets, e] = await Promise.all([eventsState().catch(failed), engineStatus().catch(failed)]);
    const p = store.policy();
    return {
      settings: { contracts: p.events, contractsRealMoney: p.eventsLive, unprovenStrategiesBetReal: p.unprovenLive, futures: p.futures, futuresRealMoney: p.futuresLive },
      contracts: "bets" in bets ? { openReal: bets.bets.filter((b) => b.live && b.won == null && b.state !== "cancelled"), newestReal: bets.bets.filter((b) => b.live).slice(0, 25), newestPaper: bets.bets.filter((b) => !b.live).slice(0, 15), realResult: bets.live_pnl, strategies: bets.grades, robinhoodStrategiesOnPaper: paperRecords() } : bets,
      kalshiAgainstPolymarketUs: "pair_record" in e ? { paperOnly: true, ...e.pair_record, newest: e.pairs.slice(0, 8) } : null,
      forecastingContests: { now: forecastNote(), ...forecastRecord(), newest: forecasts().slice(-5).map((f) => ({ at: at(f.at), question: f.title, forecast: f.middle, posted: f.posted, answer: f.resolution, points: f.points })) },
      recentChances: "opportunities" in e ? e.opportunities.slice(0, 20) : null,
      futures: "futures" in e ? { positions: e.futures, stopped: e.halted, notes: e.notes } : e,
    };
  },
  noshtock_report: async () => buildReport(),
  async noshtock_view({ symbol }) {
    const sym = symbol.toUpperCase();
    const [d, spy, q] = await Promise.all([getDaily(sym, "2y"), getDaily("SPY", "2y").catch(() => null), getQuote(sym)]);
    const s = computeSignal(sym, d.bars, spy?.bars);
    return { symbol: sym, price: q.price, priceAt: at(q.asOf), changeToday: q.changePct, score: s.composite, stance: s.stance, factors: s.factors.map((f) => ({ factor: f.label, reading: f.display, score: f.score })) };
  },
  async noshtock_pause_buying({ hours }) {
    const pausedUntil = hours > 0 ? Date.now() + hours * 3_600_000 : 0;
    store.saveOwner({ ...store.owner(), pausedUntil });
    await changed(hours > 0 ? `Buying is paused for ${hours} hours. Selling still works.` : "The pause on buying is over.", { pausedUntil });
    return { buyingPausedUntil: pausedUntil ? at(pausedUntil) : null, autopilotOn: autopilot.running() };
  },
  async noshtock_keep({ symbol, keep }) {
    const sym = symbol.toUpperCase();
    store.keep(sym, keep);
    await changed(keep ? `${sym} is kept: NOSHTOCK will not sell it by itself, not even at its stop.` : `NOSHTOCK's rules manage ${sym} again and may sell it.`, { symbol: sym, keep });
    return { neverSellByItself: store.owner().keep };
  },
  async noshtock_stop() {
    store.setKillSwitch(true);
    await changed("All trading is stopped. Only a person can turn it back on, in the app.", {});
    return { emergencyStop: true };
  },
  async noshtock_suggest_trade({ symbol, side, dollars, reason, keep }) {
    const item = await autopilot.suggest({ symbol: symbol.toUpperCase(), side, dollars, reason, keep: side === "buy" && keep !== false });
    const d = item.prepared.decision;
    await changed(`${side === "buy" ? "Buy" : "Sell"} $${dollars.toFixed(2)} of ${d.intent.symbol}: ${item.note}`, { id: item.id });
    return {
      id: item.id, status: item.status, sent: false, note: item.note, verdict: d.verdict, quantity: d.intent.quantity, price: d.intent.estPrice,
      concerns: d.rules.filter((r) => r.result !== "GO").map((r) => ({ rule: r.label, result: r.result, why: r.reason })),
      where: "Autopilot page in NOSHTOCK on the Mac",
    };
  },
  async noshtock_withdraw_suggestion({ id }) {
    if (!waiting().some((q) => q.id === id)) throw new Error("Nothing with that id is waiting.");
    autopilot.reject(id);
    return { withdrawn: id };
  },
};

export async function answer(name: string, args: unknown) {
  const say = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });
  const s = store.settings();
  if (!s.chatLink) return say("The link to Claude chats is turned off in NOSHTOCK's settings.", true);
  const tool = CHAT_TOOLS.find((t) => t.name === name);
  if (!tool) return say(`Unknown tool ${name}`, true);
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) return say(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`, true);
  try {
    return say(mask(compact(await run[name]!(parsed.data)), [s.rhAccount, s.rhRhsAccount]).slice(0, MAX_REPLY));
  } catch (e) {
    return say(mask((e as Error).message, [s.rhAccount, s.rhRhsAccount]), true);
  }
}

/** Open the link while the setting is on. Returns how to stop listening. */
export function startChatLink(): () => void {
  const listening = chatNative.onCall(async (c) => chatNative.reply(c.id, await answer(c.name, c.arguments)));
  let open = false;
  const sync = () => {
    const want = store.settings().chatLink;
    if (want === open) return;
    open = want;
    void listening.then(() => (want ? chatNative.start(mcpList()) : chatNative.stop())).catch(() => (open = !want));
  };
  sync();
  window.addEventListener("noshtock:settings", sync);
  return () => {
    window.removeEventListener("noshtock:settings", sync);
    void listening.then((f) => f());
  };
}
