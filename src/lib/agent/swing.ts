/** Carries out the short-term plan in the last minutes of each stock market day. */
import { getDaily, getQuote, sessionOpen } from "../market/yahoo";
import type { Quote } from "../market/types";
import type { Policy } from "../gate/policy";
import { BITCOIN_FUND, closesWithToday, DIP, DIP3X, dipWanted, fundTrend, fundWanted, placeInDay, steps, swingWindow, weights, type Holding, type Step } from "../quant/swing";
import { paperSignal } from "./paperDesk";

const KEY = "noshtock.swing.bought";
const today = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const bought = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; } };
export const swingBought = (symbol: string) => localStorage.setItem(KEY, JSON.stringify({ ...bought(), [symbol]: today() }));

export const swingSymbols = (p: Policy): string[] => [p.swingLeverage ? DIP3X : DIP, BITCOIN_FUND];

export interface SwingView { words: string; steps: Step[]; quotes: Record<string, Quote> }

/** `held` are live positions; nothing is ordered here. */
export async function swingRead(p: Policy, acct: { equity: number; cash: number; positions: { symbol: string; quantity: number }[] }, keep: string[], spare: string): Promise<SwingView> {
  const vehicle = p.swingLeverage ? DIP3X : DIP;
  const names = [...new Set([DIP, vehicle, BITCOIN_FUND, spare, DIP3X, DIP])];
  const quotes = Object.fromEntries(await Promise.all(names.map(async (s) => [s, await getQuote(s)] as const)));
  const holds = (s: string) => acct.positions.some((x) => x.symbol === s && x.quantity > 0);
  const place = placeInDay(quotes[DIP]!);
  const closes = closesWithToday((await getDaily(BITCOIN_FUND, "1y")).bars, quotes[BITCOIN_FUND]!);
  if (place == null || !closes) return { words: "Short-term plan: today's prices are incomplete, so nothing is bought or sold.", steps: [], quotes };
  const f = fundTrend(closes);
  const dip = dipWanted(place, holds(vehicle));
  const coin = fundWanted(f, holds(BITCOIN_FUND));
  const w = weights(dip, coin);
  const words = `Short-term plan: ${DIP} is ${Math.round(place * 100)}% of the way up its day (buys under 20%, sells over 80%). Bitcoin fund $${f.price.toFixed(2)}, 10-day average $${f.average.toFixed(2)} and ${f.rising ? "rising" : "falling"}. ${dip || coin ? `Wants ${[dip && `${Math.round(w.dip * 100)}% ${vehicle}`, coin && `${Math.round(w.bitcoin * 100)}% ${BITCOIN_FUND}`].filter(Boolean).join(" and ")}` : "Wants cash"}.`;
  const open = sessionOpen(quotes[DIP]!) === true;
  if (!open || !swingWindow(quotes[DIP]!)) return { words: `${words} ${open ? "It decides in the last 45 minutes of the day." : "The stock market is closed."}`, steps: [], quotes };
  // The paper twins run the same signals: the three-times fund, and SPY instead of QQQ.
  const spyPlace = placeInDay(quotes[spare]!);
  if (vehicle !== DIP3X) paperSignal("dip3x", DIP3X, (h) => dipWanted(place, h), quotes[DIP3X]!.price, quotes[spare]!.price);
  if (spyPlace != null) paperSignal("dipspy", spare, (h) => dipWanted(spyPlace, h), quotes[spare]!.price, quotes[spare]!.price);
  const day = today();
  const old = bought();
  const held: Holding[] = acct.positions.filter((x) => x.quantity > 0 && quotes[x.symbol]).map((x) => ({ symbol: x.symbol, dollars: x.quantity * quotes[x.symbol]!.price, today: old[x.symbol] === day, keep: keep.includes(x.symbol) }));
  return { words, steps: steps(acct.equity, acct.cash, { [vehicle]: w.dip, [BITCOIN_FUND]: w.bitcoin }, held, spare), quotes };
}
