/** Readers for Robinhood's own market data: price history and earnings dates. */
import type { Bar } from "../market/types";
import { listOf, rhData } from "./robinhood";

/** Yahoo writes BRK-B, Robinhood writes BRK.B. */
export const rhSymbol = (s: string) => s.toUpperCase().replace("-", ".");

export function rhBars(reply: any): Map<string, Bar[]> {
  const out = new Map<string, Bar[]>();
  for (const r of listOf(rhData(reply), ["results"])) {
    const bars = listOf(r, ["bars"])
      .filter((b: any) => !b?.interpolated)
      .map((b: any) => ({ t: Date.parse(b.begins_at), o: Number(b.open_price), h: Number(b.high_price), l: Number(b.low_price), c: Number(b.close_price), v: Number(b.volume) }))
      .filter((b) => Object.values(b).every(Number.isFinite) && b.c > 0);
    if (r?.symbol && bars.length) out.set(String(r.symbol).toUpperCase(), bars);
  }
  return out;
}

/** The next report that has not happened yet, as YYYY-MM-DD. */
export function nextEarnings(reply: any, today: string): string | null {
  const dates = listOf(rhData(reply), ["results"])
    .filter((r: any) => r?.eps?.actual == null && /^\d{4}-\d{2}-\d{2}$/.test(String(r?.report?.date)))
    .map((r: any) => String(r.report.date))
    .filter((d) => d >= today)
    .sort();
  return dates[0] ?? null;
}
