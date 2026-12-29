/** Bridge to the native crypto checks and the event-contract desk. */
import { BITCOIN_FUND } from "./quant/swing";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isDesktop, nativeLedger } from "./native";
import type { AccountView } from "./desk";
import { store } from "./settings";

export interface NativeCheck { id: string; label: string; value: string; limit: string; ok: boolean; reason: string }
export interface CryptoReport { checks: NativeCheck[]; imbalance: number | null; open_interest: number | null; fear_greed: number | null; mood: string | null; tvl_7d: number | null; regime: string | null; volatility: number | null; hurst: number | null; rsi: number | null }
export interface Bet {
  /** Dollars Kalshi charged. */
  fee: number;
  id: string; ticker: string; event: string; title: string; live: boolean; yes: boolean; price: number; contracts: number; p_raw: number; p_used: number;
  kind: string; source: string; placed_at: number; state: string; order_id: string | null; filled: number; won: boolean | null; pnl: number | null; resolved_at: number | null;
}
/** One strategy's record and what it may do with real money. See src-tauri/src/grades.rs. */
export interface Grade {
  kind: string; stage: "trial" | "proven" | "paper" | "stopped"; why: string; real_bets: number; real_won: number; real_pnl: number;
  paper_bets: number; paper_won: number; average: number; t: number; fraction: number; growth: number;
}
export interface EventState { bets: Bet[]; brier: number | null; trust: number; resolved: number; paper_cash: number; live_pnl: number; grades: Grade[] }
export interface KalshiWallet { cash: number; open: number; owed: number; total: number; bets: Bet[] }
export interface EventReport { log: string[]; changed: Bet[] }
export interface EventMarket { ticker: string; event: string; title: string; yes_bid: number | null; yes_ask: number | null; status: string }
export interface Macro { cpi_yoy: [string, number] | null; fed_funds: [string, number] | null; unemployment: [string, number] | null; vix: [string, number] | null; yield_curve: [string, number] | null; credit_spread: [string, number] | null; credit_spread_before: [string, number] | null }

/** What Robinhood charged on this account's crypto preview. */
export const CRYPTO_FEE = 0.0095;

const need = () => {
  if (!isDesktop()) throw new Error("Runs in the NOSHTOCK desktop app.");
};
export async function cryptoReport(coin: string, expectedMove: number | null, breakout = false, robinhood: number | null = null): Promise<CryptoReport> {
  need();
  return invoke<CryptoReport>("crypto_report", { coin, expectedMove, feeEachWay: CRYPTO_FEE, breakout, robinhood });
}

export interface Opportunity { at: number; kind: string; title: string; detail: string; status: string; audit: string[] }
export interface Farm { ticker: string; target: number; reward: number; side: string; price: number; contracts: number; share: number; status: string }
export interface Perp { ticker: string; title: string; bid: number; ask: number; leverage: number | null; open: boolean }
export interface FuturesPosition {
  id: string; ticker: string; live: boolean; long: boolean; contracts: number; entry: number; stop: number; target: number; fees: number; why: string;
  opened: number; state: string; exit: number | null; pnl: number | null; closed: number | null; note: string;
}
export interface Odds { event: string; question: string; yes: number; bid: number | null; ask: number | null; ends: string; volume: number | null }
export const polymarketOdds = async (text: string) => (need(), invoke<Odds[]>("polymarket_odds", { text }));
export interface Ownership { issuer: string; cusip: string; period: string; holders: number; shares: number; value: number; calls: number; puts: number; top: { manager: string; shares: number; value: number }[] }
export const institutions = async (company: string, contact: string) => (need(), invoke<Ownership>("institutions", { company, contact }));
export interface TrackRecord {
  live: boolean; ledger_records: number; ledger_ok: boolean; ledger_head: string; slippage_robinhood: number | null; slippage_kalshi: number | null;
  summary: { trades: number; days: number; net: number; win_rate: number | null; average: number | null; profit_factor: number | null; drawdown: number };
}
export const trackRecord = async (live: boolean) => (need(), invoke<TrackRecord>("track_record", { live }));
export const saveTrackRecord = async (live: boolean) => (need(), invoke<string>("track_record_save", { live }));
export const futuresOpen = (ticker: string, long: boolean, dollars: number, live: boolean) => (need(), invoke<string>("futures_open", { ticker, long, dollars, live }));
export const futuresClose = (id: string) => (need(), invoke<string>("futures_close", { id }));
/** The same bet bought on both sides, at Kalshi and at Polymarket US. Paper only. */
export interface Pair { id: string; ticker: string; twin: string; title: string; yes_here: boolean; here: number; there: number; contracts: number; fees: number; opened: number; closes: number; state: "both" | "one side" | "gone" | "settled"; pnl: number | null; note: string }
export interface PairRecord { seen: number; both: number; one_side: number; gone: number; settled: number; mismatched: number; pnl: number }
export interface EngineStatus {
  running: boolean; live: boolean; halted: string | null;
  feeds: { name: string; age_ms: number | null; latency_ms: number | null; note: string; primary: boolean }[];
  coins: { coin: string; price: number | null; regime: string | null; volatility: number | null; hurst: number | null; share: number | null; drift: number | null; lead: number | null }[];
  prices: Record<string, number>;
  slippage_robinhood: number | null; slippage_kalshi: number | null; speed_robinhood: number | null; speed_kalshi: number | null; brier: number | null; trust: number; resolved: number;
  perps: Perp[]; futures: FuturesPosition[]; futures_paper: number;
  pairs: Pair[]; pair_record: PairRecord;
  notes: Record<string, string>; opportunities: Opportunity[]; farms: Farm[]; shocks: string[];
}
export async function engineStatus(): Promise<EngineStatus> {
  need();
  return invoke<EngineStatus>("engine_status");
}
/** Why new orders are stopped; null when the live feeds are healthy; undefined outside the desktop app. */
export async function engineHalt(): Promise<string | null | undefined> {
  if (!isDesktop()) return undefined;
  return invoke<string | null>("engine_halt").then((x) => x ?? null, () => "The engine did not answer.");
}
/** Live price from the exchange stream, or null when the stream is not healthy. */
export async function streamPrice(symbol: string): Promise<number | null> {
  return engineStatus().then((s) => s.prices[symbol.replace(/-USD$/, "")] ?? null, () => null);
}
export async function recordFill(f: { symbol: string; side: string; decidedMs: number; mid: number; price: number; filledMs: number }): Promise<void> {
  if (isDesktop()) await invoke("record_fill", f);
}
export const openAtLogin = (on: boolean | null) => invoke<boolean>("open_at_login", { on });
export function onEngine<T>(name: "engine-tick" | "engine-log" | "spot-move" | "breakout", fn: (x: T) => void): void {
  if (isDesktop()) void listen<T>(name, (e) => fn(e.payload));
}
export const macroData = () => (need(), invoke<Macro>("macro_data"));
export const eventsState = () => (need(), invoke<EventState>("events_state"));
export const eventMarkets = (series: string) => (need(), invoke<EventMarket[]>("event_markets", { series }));
export const kalshiWallet = () => (need(), invoke<KalshiWallet>("kalshi_wallet"));
export const kalshiBalance = () => (need(), invoke<number>("kalshi_check"));

/** Real event orders need the live venue, Autopilot, the person's switch and no kill switch. */
export function eventsLive(): boolean {
  const s = store.settings();
  return s.venue === "robinhood" && s.autonomy === "autopilot" && store.policy().eventsLive && !store.killSwitch();
}

let lastAccount: AccountView | null = null;
let pairs: string[] = [];
/** Renew, change or end the engine's permission to trade. Without this it runs out in 15 minutes. */
export async function syncEngine(running: boolean, account?: AccountView | null, tradable?: string[]): Promise<void> {
  if (!isDesktop()) return;
  if (account?.equity != null) lastAccount = account;
  if (tradable?.length) pairs = tradable;
  const s = store.settings();
  const p = store.policy();
  // An account read on another venue says nothing about this one.
  const a = lastAccount?.venue === s.venue ? lastAccount : null;
  const active = running && s.autonomy === "autopilot" && !store.killSwitch() && a != null;
  const c = context(a);
  await invoke("engine_config", { config: { active, live: c.live, edges: p.events && p.edges && !store.buyingPaused(), futures: p.futures && !store.buyingPaused(), futuresLive: liveDesk() && p.futuresLive, early: p.earlyBitcoin, trials: p.unprovenLive, otherEquity: c.otherEquity, held: c.held, pairs } });
}

const liveDesk = () => { const s = store.settings(); return s.venue === "robinhood" && s.autonomy === "autopilot" && !store.killSwitch(); };
const context = (a: AccountView | null) => ({ live: eventsLive(), otherEquity: a?.equity ?? 5, held: (a?.positions ?? []).filter((p) => p.instrument === "crypto" || p.symbol === BITCOIN_FUND).map((p) => (p.symbol === BITCOIN_FUND ? "BTC-USD" : p.symbol)) });

async function recorded(r: EventReport): Promise<EventReport> {
  for (const bet of r.changed) await nativeLedger.append({ kind: "event-contract", bet });
  return r;
}

export async function runEvents(a: AccountView | null): Promise<EventReport> {
  need();
  // Correlation cannot be checked without the live account, so nothing real is sent.
  if (eventsLive() && a?.equity == null) throw new Error("The account could not be read.");
  return recorded(await invoke<EventReport>("events_cycle", context(a)));
}

export async function proposeEvent(a: AccountView | null, ticker: string, probability: number, reason: string): Promise<EventReport> {
  need();
  if (store.killSwitch()) throw new Error("Kill switch engaged: no predictions.");
  if (store.buyingPaused()) throw new Error("The owner paused buying.");
  if (eventsLive() && a?.equity == null) throw new Error("The account could not be read.");
  return recorded(await invoke<EventReport>("events_propose", { ...context(a), ticker, probability, reason }));
}
