/** Bridge to the native crypto checks and the event-contract desk. */
import { invoke } from "@tauri-apps/api/core";
import { isDesktop, nativeLedger } from "./native";
import type { AccountView } from "./desk";
import { store } from "./settings";

export interface NativeCheck { id: string; label: string; value: string; limit: string; ok: boolean; reason: string }
export interface CryptoReport { checks: NativeCheck[]; imbalance: number | null; open_interest: number | null; fear_greed: number | null; mood: string | null; tvl_7d: number | null }
export interface Bet {
  id: string; ticker: string; event: string; title: string; live: boolean; yes: boolean; price: number; contracts: number; p_raw: number; p_used: number;
  source: string; placed_at: number; state: string; order_id: string | null; filled: number; won: boolean | null; pnl: number | null; resolved_at: number | null;
}
export interface EventState { bets: Bet[]; brier: number | null; trust: number; resolved: number; paper_cash: number; live_pnl: number }
export interface EventReport { log: string[]; changed: Bet[] }
export interface EventMarket { ticker: string; event: string; title: string; yes_bid: number | null; yes_ask: number | null; status: string }
export interface Macro { cpi_yoy: [string, number] | null; fed_funds: [string, number] | null; unemployment: [string, number] | null }

/** What Robinhood charged on this account's crypto preview. */
export const CRYPTO_FEE = 0.0095;

const need = () => {
  if (!isDesktop()) throw new Error("Runs in the NOSHTOCK desktop app.");
};
export const cryptoReport = (coin: string, expectedMove: number | null) => (need(), invoke<CryptoReport>("crypto_report", { coin, expectedMove, feeEachWay: CRYPTO_FEE }));
export const macroData = () => (need(), invoke<Macro>("macro_data"));
export const eventsState = () => (need(), invoke<EventState>("events_state"));
export const eventMarkets = (series: string) => (need(), invoke<EventMarket[]>("event_markets", { series }));
export const kalshiBalance = () => (need(), invoke<number>("kalshi_check"));

/** Real event orders need the live venue, Autopilot, the person's switch and no kill switch. */
export function eventsLive(): boolean {
  const s = store.settings();
  return s.venue === "robinhood" && s.autonomy === "autopilot" && store.policy().eventsLive && !store.killSwitch();
}

const context = (a: AccountView | null) => ({ live: eventsLive(), otherEquity: a?.equity ?? 5, held: (a?.positions ?? []).filter((p) => p.instrument === "crypto").map((p) => p.symbol) });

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
  if (eventsLive() && a?.equity == null) throw new Error("The account could not be read.");
  return recorded(await invoke<EventReport>("events_propose", { ...context(a), ticker, probability, reason }));
}
