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
 *
 * With "early" on it also buys 3% above a rising 20-day average, and sells only
 * when Bitcoin is below both averages. Same fees, same prices, 2017 to 2026: about
 * the same total as the 100-day rule alone and more of each recovery (+109%, +49%
 * and +43% in the six months after the last three bottoms, against +106%, +14% and
 * +41%), but more false starts: +32% instead of +148% since 2022, worst fall 57%.
 */
import type { Bar } from "../market/types";

export const TREND_COIN = "BTC-USD";
export const TREND_DAYS = 100;
export const TREND_BAND = 0.03;
export const EARLY_DAYS = 20;
/** This close to a buy, the money waits in cash: SPY can only be sold while the stock market is open. */
const NEAR = 0.05;
const DAY = 86_400_000;

export interface Trend {
  /** Last finished daily close (midnight UTC), never today's moving price. */
  close: number;
  average: number;
  gap: number;
  buyAbove: number;
  sellBelow: number;
  /** 20-day average, and whether it is higher than five days ago. */
  fast: number;
  rising: boolean;
  at: number;
}

/** Null when there are too few finished days or the newest one is old. */
export function trendOf(bars: Bar[], now = Date.now()): Trend | null {
  const done = bars.filter((b) => b.t + DAY <= now && b.c > 0);
  const last = done.at(-1);
  if (!last || done.length < TREND_DAYS || now - last.t > 2.5 * DAY) return null;
  const mean = (days: number, back = 0) => done.slice(done.length - back - days, done.length - back).reduce((a, b) => a + b.c, 0) / days;
  const average = mean(TREND_DAYS);
  const fast = mean(EARLY_DAYS);
  return { close: last.c, average, gap: last.c / average - 1, buyAbove: average * (1 + TREND_BAND), sellBelow: average * (1 - TREND_BAND), fast, rising: fast > mean(EARLY_DAYS, 5), at: last.t };
}

/** The lowest daily close that would be a buy. */
export const buyLevel = (t: Trend, early: boolean): number => (early ? Math.min(t.buyAbove, t.fast * (1 + TREND_BAND)) : t.buyAbove);
/** A holding is sold below this: with early on, only when it is below both averages. */
export const sellLevel = (t: Trend, early: boolean): number => (early ? Math.min(t.sellBelow, t.fast * (1 - TREND_BAND)) : t.sellBelow);

export const trendBuys = (t: Trend | null, early: boolean): boolean => !!t && (t.close > t.buyAbove || (early && t.rising && t.close > t.fast * (1 + TREND_BAND)));
export const trendSells = (t: Trend | null, early: boolean): boolean => !!t && t.close < sellLevel(t, early);

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
/** The share of the account that belongs in SPY: Bitcoin's share waits there while Bitcoin is neither held, a buy, nor close to one. */
export function spyShare(p: { corePct: number; cryptoPct: number; parkIdle: boolean; earlyBitcoin: boolean }, t: Trend | null, holdsBitcoin: boolean): number {
  const waits = t && !holdsBitcoin && !trendBuys(t, p.earlyBitcoin) && !(p.earlyBitcoin && t.close > buyLevel(t, true) * (1 - NEAR));
  return p.corePct + (p.parkIdle && p.corePct > 0 && waits ? p.cryptoPct : 0);
}

export function trendWords(t: Trend, held: boolean, parked: boolean, early: boolean): string {
  const days = early ? EARLY_DAYS : TREND_DAYS;
  const line = early ? t.fast : t.average;
  const gap = t.close / line - 1;
  const where = `Bitcoin last closed at ${usd(t.close)}, ${Math.abs(gap * 100).toFixed(0)}% ${gap < 0 ? "below" : "above"} its ${days}-day average of ${usd(line)}.`;
  if (held) return `${where} Holding. It sells after a daily close below ${usd(sellLevel(t, early))}.`;
  if (trendBuys(t, early)) return `${where} That is a buy.`;
  const turn = early && !t.rising ? ", once that average is rising" : "";
  return `${where} Waiting in ${parked ? "SPY" : "cash"}. It buys after a daily close above ${usd(buyLevel(t, early))}${turn}.`;
}
