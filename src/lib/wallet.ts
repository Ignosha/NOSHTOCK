/** Robinhood and Kalshi as one account. Money cannot move between them, but risk is judged on the total. */
import { readAccount, type AccountView } from "./desk";
import { eventsLive, kalshiWallet, type KalshiWallet } from "./events";
import { store } from "./settings";

export interface Wallet {
  robinhood: AccountView;
  /** null on paper, or while Kalshi cannot be read; `why` says which. */
  kalshi: KalshiWallet | null;
  why: string;
  /** Only when both parts are known, so a missing one never looks like a loss. */
  total: number | null;
}

/** The whole account may fall this much in a day before buying stops until tomorrow. */
export const DAY_LOSS = 0.15;

export async function readWallet(account?: AccountView): Promise<Wallet> {
  const robinhood = account ?? (await readAccount());
  if (store.settings().venue !== "robinhood") return { robinhood, kalshi: null, why: "Paper account", total: robinhood.equity };
  try {
    const kalshi = await kalshiWallet();
    return { robinhood, kalshi, why: "", total: robinhood.equity == null ? null : robinhood.equity + kalshi.total };
  } catch (e) {
    return { robinhood, kalshi: null, why: e instanceof Error ? e.message : String(e), total: null };
  }
}

export interface DayStart { day: string; total: number }

/** Today's opening total, kept from the first reading of the day. */
export function dayStart(total: number, now = new Date()): DayStart {
  const day = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const was = store.dayStart();
  if (was?.day === day) return was;
  const start = { day, total };
  store.saveDayStart(start);
  return start;
}

export const lostTooMuch = (start: number, total: number): boolean => start > 0 && total <= start * (1 - DAY_LOSS);

export { eventsLive };
