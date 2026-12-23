/**
 * The crypto rule: own Bitcoin while it is above its 100-day average, hold cash
 * while it is not. A 3% band on each side stops it flipping back and forth.
 *
 * Chosen by test, on Coinbase daily prices with Robinhood's 0.95% fee paid both
 * ways (branch claude/crypto-lab). 2022 to 2026: +147% against 0% for holding
 * Bitcoin, with a worst fall of 38% against 67%. Averages of 100 to 200 days all
 * beat holding in that period; the seven-factor score lost 87% and coin rotation lost
 * money. The test favours the rule a little, because the rule was picked after
 * seeing it. In the last 12 months it lost 10% while Bitcoin lost 46%.
 */
import type { Bar } from "../market/types";

export const TREND_COIN = "BTC-USD";
export const TREND_DAYS = 100;
export const TREND_BAND = 0.03;
const DAY = 86_400_000;

export interface Trend {
  /** Last finished daily close (midnight UTC), never today's moving price. */
  close: number;
  average: number;
  gap: number;
  buyAbove: number;
  sellBelow: number;
  at: number;
}

/** Null when there are too few finished days or the newest one is old. */
export function trendOf(bars: Bar[], now = Date.now()): Trend | null {
  const done = bars.filter((b) => b.t + DAY <= now && b.c > 0);
  const last = done.at(-1);
  if (!last || done.length < TREND_DAYS || now - last.t > 2.5 * DAY) return null;
  const average = done.slice(-TREND_DAYS).reduce((a, b) => a + b.c, 0) / TREND_DAYS;
  return { close: last.c, average, gap: last.c / average - 1, buyAbove: average * (1 + TREND_BAND), sellBelow: average * (1 - TREND_BAND), at: last.t };
}

export const trendBuys = (t: Trend | null): boolean => !!t && t.close > t.buyAbove;
export const trendSells = (t: Trend | null): boolean => !!t && t.close < t.sellBelow;

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
/** The share of the account that belongs in SPY: Bitcoin's share waits there while Bitcoin is neither held nor a buy. */
export function spyShare(p: { corePct: number; cryptoPct: number; parkIdle: boolean }, t: Trend | null, holdsBitcoin: boolean): number {
  return p.corePct + (p.parkIdle && p.corePct > 0 && t && !holdsBitcoin && !trendBuys(t) ? p.cryptoPct : 0);
}

export function trendWords(t: Trend, held: boolean, parked = false): string {
  const where = `Bitcoin last closed at ${usd(t.close)}, ${Math.abs(t.gap * 100).toFixed(0)}% ${t.gap < 0 ? "below" : "above"} its ${TREND_DAYS}-day average of ${usd(t.average)}.`;
  if (held) return `${where} Holding. It sells after a daily close below ${usd(t.sellBelow)}.`;
  return trendBuys(t) ? `${where} That is a buy.` : `${where} Waiting in ${parked ? "SPY" : "cash"}. It buys after a daily close above ${usd(t.buyAbove)}.`;
}
