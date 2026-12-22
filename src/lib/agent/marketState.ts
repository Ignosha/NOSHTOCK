/** Two questions asked before any automatic buy: is now a good time of day, and is the market healthy? */
import { getDaily, getQuote } from "../market/yahoo";
import type { Quote } from "../market/types";
import { closes, sma } from "../quant/indicators";

/** 45 minutes after the open to 15 minutes before the close: spreads are widest at both ends. */
export function inBuyWindow(q: Pick<Quote, "regularOpen" | "regularClose">, now = Date.now()): boolean {
  if (q.regularOpen == null || q.regularClose == null) return false;
  return now >= q.regularOpen + 45 * 60_000 && now < q.regularClose - 15 * 60_000;
}

export interface Regime {
  cautious: boolean;
  why: string;
}

export function judgeRegime(spy: number, spy50: number | null, vix: number | null): Regime {
  const why = [spy50 != null && spy < spy50 ? "SPY is below its 50-day average" : "", vix != null && vix > 25 ? `VIX is ${vix.toFixed(0)}` : ""].filter(Boolean);
  return { cautious: why.length > 0, why: why.join(" and ") };
}

let cached: { at: number; value: Regime } | null = null;
/** Unreadable market data counts as cautious: smaller is the safe direction to be wrong in. */
export async function regime(): Promise<Regime> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
  try {
    const [spy, vix] = await Promise.all([getDaily("SPY", "1y"), getQuote("^VIX").catch(() => null)]);
    cached = { at: Date.now(), value: judgeRegime(spy.quote.price, sma(closes(spy.bars), 50), vix?.price ?? null) };
    return cached.value;
  } catch {
    return { cautious: true, why: "the market's condition could not be read" };
  }
}
