/**
 * What happens to a buy the gate put on HOLD while Autopilot is on.
 *
 * Without this it waits for a person for ever. With it, the order is judged
 * again from live inputs and sent only if every gate rule now says GO and it is
 * also small, fresh, calm and close to its first price. Nothing here overrides
 * a HOLD: an order that never turns GO expires.
 */
import type { OrderIntent, Verdict } from "../gate/gate";

export type HeldMode = "off" | "watch" | "on";

export interface HeldLimits {
  /** off: wait for a person. watch: only write down what it would do. on: send or expire. */
  mode: HeldMode;
  maxDollars: number;
  maxPct: number; // of the account
  maxVol: number; // yearly, 1 = 100%
  maxMinutes: number;
  maxDrift: number; // from the price when it was held
  maxDayLoss: number; // dollars
}

export const DEFAULT_HELD: HeldLimits = { mode: "off", maxDollars: 3, maxPct: 0.07, maxVol: 1, maxMinutes: 15, maxDrift: 0.005, maxDayLoss: 1 };

/** Stored limits, with anything missing or impossible put back to its default. An unknown mode is off. */
export function heldLimits(raw: Partial<HeldLimits> | null | undefined): HeldLimits {
  const n = (k: Exclude<keyof HeldLimits, "mode">) => { const x = raw?.[k]; return typeof x === "number" && Number.isFinite(x) && x > 0 ? x : DEFAULT_HELD[k]; };
  return {
    mode: raw?.mode === "on" || raw?.mode === "watch" ? raw.mode : "off",
    maxDollars: n("maxDollars"), maxPct: n("maxPct"), maxVol: n("maxVol"), maxMinutes: n("maxMinutes"), maxDrift: n("maxDrift"), maxDayLoss: n("maxDayLoss"),
  };
}

/** Only the app's own stock and coin buys. Sells, options, and anything a person or a chat asked for stay with the person. */
export const recheckable = (i: Pick<OrderIntent, "origin" | "side" | "instrument">, chat: boolean): boolean =>
  !chat && i.side === "buy" && i.instrument !== "option" && i.origin !== "person" && i.origin !== "test";

export const expired = (heldAt: number, l: HeldLimits, now: number): boolean => !(now >= heldAt && now - heldAt <= l.maxMinutes * 60_000);

export interface HeldReading {
  verdict: Verdict;
  failing: string[]; // labels of gate rules that are not GO
  notional: number;
  firstPrice: number;
  price: number | null;
  equity: number | null;
  dayStartEquity: number | null;
  vol: number | null;
}

/** Reasons not to send, empty when it may go. A missing reading is a reason. */
export function whyNot(r: HeldReading, l: HeldLimits): string[] {
  const no: string[] = [];
  const known = (x: number | null): x is number => x != null && Number.isFinite(x);
  if (r.verdict !== "GO") no.push(`${r.verdict}: ${r.failing.join(", ") || "rules not passed"}`);
  if (!(r.notional > 0 && r.notional <= l.maxDollars)) no.push(`$${r.notional.toFixed(2)} is over the $${l.maxDollars.toFixed(2)} limit`);
  if (!known(r.equity) || r.equity <= 0) no.push("account value unknown");
  else if (r.notional > r.equity * l.maxPct) no.push(`${((r.notional / r.equity) * 100).toFixed(1)}% of the account, limit ${(l.maxPct * 100).toFixed(0)}%`);
  if (!known(r.vol)) no.push("volatility unknown");
  else if (r.vol > l.maxVol) no.push(`volatility ${(r.vol * 100).toFixed(0)}%, limit ${(l.maxVol * 100).toFixed(0)}%`);
  if (!known(r.price) || !(r.price > 0) || !(r.firstPrice > 0)) no.push("price unknown");
  else if (Math.abs(r.price / r.firstPrice - 1) > l.maxDrift) no.push(`price moved ${((r.price / r.firstPrice - 1) * 100).toFixed(2)}%, limit ${(l.maxDrift * 100).toFixed(1)}%`);
  if (!known(r.equity) || !known(r.dayStartEquity)) no.push("today's result unknown");
  else if (r.dayStartEquity - r.equity >= l.maxDayLoss) no.push(`down $${(r.dayStartEquity - r.equity).toFixed(2)} today, limit $${l.maxDayLoss.toFixed(2)}`);
  return no;
}
