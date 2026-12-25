/** Robinhood and Kalshi as one account. Money cannot move between them, but risk is judged on the total. */
import { readAccount, type AccountView } from "./desk";
import { kalshiWallet, type KalshiWallet } from "./events";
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

export interface Funds { cash: number; equity: number; held: string }
export const fundsOf = (a: AccountView): Funds | null =>
  a.cash == null || a.equity == null ? null : { cash: a.cash, equity: a.equity, held: a.positions.map((p) => `${p.symbol}:${p.quantity}`).sort().join("|") };

/** Money added (or taken out, below zero) since the last reading: cash and total moved together while nothing was bought or sold. */
export function moneyMoved(before: Funds | null, account: AccountView): number {
  const now = fundsOf(account);
  if (!before || !now || before.held !== now.held) return 0;
  const cash = now.cash - before.cash;
  // An order on its way takes cash but leaves the total alone.
  return Math.abs(cash) >= 1 && Math.abs(now.equity - before.equity - cash) <= Math.max(0.25, Math.abs(cash) * 0.1) ? cash : 0;
}

export interface DayStart { day: string; total: number; stopped: boolean }

/** Today's opening total, kept from the first reading of the day. */
export function dayStart(total: number, now = new Date()): DayStart {
  const day = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const was = store.dayStart();
  if (was?.day === day) return was;
  const start = { day, total, stopped: false };
  store.saveDayStart(start);
  return start;
}

export const lostTooMuch = (start: number, total: number): boolean => start > 0 && total <= start * (1 - DAY_LOSS);
