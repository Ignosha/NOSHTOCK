/** Fits a desk-sized buy to the live price and the account, rounding down only. */
import type { Policy } from "../gate/policy";

/** Robinhood's minimum for a fractional share order. */
export const MIN_FRACTIONAL_ORDER_USD = 1;

export interface FitInput {
  quantity: number;
  price: number;
  equity: number | null;
  /** Broker buying power; null on paper, where cash is used. */
  buyingPower: number | null;
  policy: Pick<Policy, "maxPositionPct" | "maxOrderNotional" | "allowFractional">;
  crypto: boolean;
  /** Dollars the whole account may still put at risk, and the loss per unit if the stop is hit. */
  risk?: { room: number; perUnit: number };
}

/** 1% headroom, so a tick between sizing and the gate does not break a cap. */
const ROOM = 0.99;
/** Robinhood collars market buys up to 5% above the last trade. */
const CASH_ROOM = 0.95;

export function largestOrder(equity: number, buyingPower: number | null, policy: FitInput["policy"]): number {
  return Math.max(0, Math.min(equity * policy.maxPositionPct * ROOM, policy.maxOrderNotional * ROOM, buyingPower == null ? Infinity : buyingPower * CASH_ROOM));
}

export function fitQuantity(i: FitInput): number {
  if (!(i.quantity > 0 && i.price > 0) || i.equity == null) return 0;
  const byRisk = i.risk && i.risk.perUnit > 0 ? Math.max(0, i.risk.room) / i.risk.perUnit : Infinity;
  const raw = Math.min(i.quantity, byRisk, largestOrder(i.equity, i.buyingPower, i.policy) / i.price);
  const unit = i.crypto ? 1e8 : i.policy.allowFractional ? 1e6 : 1;
  return Math.floor(raw * unit) / unit;
}
