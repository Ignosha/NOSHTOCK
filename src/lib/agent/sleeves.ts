/**
 * What each live position is for, and its high since the desk first saw it.
 * Robinhood stores neither, and both change when the desk should sell.
 */
import type { Policy } from "../gate/policy";

export const CORE_SYMBOL = "SPY";
export type Sleeve = "core" | "moonshot" | "breakout" | "trend" | "swing" | "active";
interface Mark {
  sleeve: Sleeve;
  high: number;
  at: number;
  /** Breakouts: average five-minute range at entry, and whether half was already sold. */
  atr5?: number;
  entry?: number;
  took?: boolean;
}
const KEY = "noshtock.positionMarks";
const id = (scope: string, symbol: string) => `${scope}|${symbol.toUpperCase()}`;

function all(): Record<string, Mark> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
}
const save = (m: Record<string, Mark>) => localStorage.setItem(KEY, JSON.stringify(m));

export const marks = {
  bought(scope: string, symbol: string, sleeve: Sleeve, price: number) {
    const m = all();
    const old = m[id(scope, symbol)];
    save({ ...m, [id(scope, symbol)]: { sleeve, high: Math.max(price, old?.high ?? 0), at: Date.now() } });
  },
  /** Highest price seen while held. Highs from before the purchase never count. */
  high(scope: string, symbol: string, price: number, avgCost: number): number {
    const m = all();
    const old = m[id(scope, symbol)];
    const high = Math.max(price, avgCost, old?.high ?? 0);
    if (!old || high > old.high) save({ ...m, [id(scope, symbol)]: { ...old, sleeve: old?.sleeve ?? "active", at: old?.at ?? Date.now(), high } });
    return high;
  },
  sleeve(scope: string, symbol: string, policy: Policy): Sleeve {
    if (symbol.toUpperCase() === CORE_SYMBOL && (policy.corePct > 0 || policy.shortTerm)) return "core";
    const s = all()[id(scope, symbol)]?.sleeve;
    return s === "moonshot" || s === "breakout" || s === "trend" || s === "swing" ? s : "active";
  },
  get: (scope: string, symbol: string): Mark | null => all()[id(scope, symbol)] ?? null,
  patch(scope: string, symbol: string, p: Partial<Mark>) {
    const m = all();
    const old = m[id(scope, symbol)];
    if (old) save({ ...m, [id(scope, symbol)]: { ...old, ...p } });
  },
  breakouts(scope: string): string[] {
    return Object.entries(all()).filter(([k, v]) => k.startsWith(`${scope}|`) && v.sleeve === "breakout").map(([k]) => k.slice(scope.length + 1));
  },
  /** Forget positions that are gone. A fresh buy gets time to show up first. */
  keep(scope: string, held: string[], now = Date.now()) {
    const live = new Set(held.map((s) => id(scope, s)));
    save(Object.fromEntries(Object.entries(all()).filter(([k, v]) => !k.startsWith(`${scope}|`) || live.has(k) || now - v.at < 15 * 60_000)));
  },
  moonshots(scope: string): string[] {
    return Object.entries(all()).filter(([k, v]) => k.startsWith(`${scope}|`) && v.sleeve === "moonshot").map(([k]) => k.slice(scope.length + 1));
  },
};
