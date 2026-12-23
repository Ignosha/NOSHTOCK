/** Two questions asked before any automatic buy: is now a good time of day, and is the market healthy? */
import { getDaily, getQuote } from "../market/yahoo";
import type { Quote } from "../market/types";
import { closes, sma } from "../quant/indicators";
import { macroData } from "../events";

/** 45 minutes after the open to 15 minutes before the close: spreads are widest at both ends. */
export function inBuyWindow(q: Pick<Quote, "regularOpen" | "regularClose">, now = Date.now()): boolean {
  if (q.regularOpen == null || q.regularClose == null) return false;
  return now >= q.regularOpen + 45 * 60_000 && now < q.regularClose - 15 * 60_000;
}

export interface Regime {
  cautious: boolean;
  why: string;
}

export function judgeRegime(spy: number, spy50: number | null, vix: number | null, credit: { now: number; before: number | null } | null = null): Regime {
  const why = [spy50 != null && spy < spy50 ? "SPY is below its 50-day average" : "", vix != null && vix > 25 ? `VIX is ${vix.toFixed(0)}` : "",
    // Junk-bond investors asking for much more yield is an early sign of stress.
    credit && (credit.now >= 5 || (credit.before != null && credit.now - credit.before >= 1)) ? `junk-bond spreads are ${credit.now.toFixed(1)} points` : ""].filter(Boolean);
  return { cautious: why.length > 0, why: why.join(" and ") };
}

let cached: { at: number; value: Regime } | null = null;
/** Unreadable market data counts as cautious: smaller is the safe direction to be wrong in. */
export async function regime(): Promise<Regime> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
  try {
    const [spy, vix, macro] = await Promise.all([getDaily("SPY", "1y"), getQuote("^VIX").catch(() => null), macroData().catch(() => null)]);
    const spread = macro?.credit_spread;
    cached = { at: Date.now(), value: judgeRegime(spy.quote.price, sma(closes(spy.bars), 50), vix?.price ?? macro?.vix?.[1] ?? null, spread ? { now: spread[1], before: macro?.credit_spread_before?.[1] ?? null } : null) };
    return cached.value;
  } catch {
    return { cautious: true, why: "the market's condition could not be read" };
  }
}
