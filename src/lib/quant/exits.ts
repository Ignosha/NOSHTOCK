/** When to leave a position. Pure: the same readings always give the same answer. */
import type { Policy } from "../gate/policy";

export interface ExitInput {
  sleeve: "moonshot" | "active";
  price: number;
  prevClose: number;
  avgCost: number;
  atr: number;
  /** High since entry, not the chart's high. */
  high: number;
  stance: string;
  composite: number | null;
  stop?: number | null;
  target?: number | null;
  policy: Pick<Policy, "stopAtr" | "targetAtr" | "trailAtr" | "newsGuard">;
}

export function exitReason(i: ExitInput): string {
  const moon = i.sleeve === "moonshot";
  // A moonshot needs room to move and no ceiling, or it can never pay for the ones that fail.
  const stopAtr = moon ? 3 : i.policy.stopAtr;
  const trailAtr = moon ? 4 : i.policy.trailAtr;
  const hard = i.stop ?? i.avgCost - stopAtr * i.atr;
  const trail = i.high > i.avgCost + i.atr ? i.high - trailAtr * i.atr : -Infinity;
  const stop = Math.max(hard, trail);
  if (i.price <= stop) return `stop ${stop.toFixed(2)} hit`;
  const target = moon ? Infinity : i.target ?? i.avgCost + i.policy.targetAtr * i.atr;
  if (i.price >= target) return `target ${target.toFixed(2)} reached`;
  const drop = i.prevClose > 0 ? i.price / i.prevClose - 1 : 0;
  const crash = Math.max(0.03, ((moon ? 2.5 : 1.5) * i.atr) / Math.max(i.prevClose, 0.01));
  if (i.policy.newsGuard && drop <= -crash) return `crash guard: down ${(-drop * 100).toFixed(1)}% today, well beyond its normal range`;
  if (!moon && i.stance === "AVOID") return `model turned AVOID (${i.composite})`;
  return "";
}

/** Fast exits for a volume breakout: a tight trailing stop, and half off at +4%. */
export function breakoutExit(i: { price: number; avgCost: number; high: number; atr5: number; took: boolean }): { sell: "all" | "half"; why: string } | null {
  const stop = Math.max(i.high, i.avgCost) - 1.5 * i.atr5;
  if (i.price <= stop) return { sell: "all", why: `breakout stop ${stop.toPrecision(6)} hit` };
  if (!i.took && i.price >= i.avgCost * 1.04) return { sell: "half", why: "breakout is up 4%" };
  return null;
}
