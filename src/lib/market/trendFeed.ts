/** Bitcoin's daily closes for the crypto plan: Coinbase first, as in the test, then Yahoo. */
import { getJson } from "../http";
import { TREND_COIN, trendOf, type Trend } from "../quant/trend";
import type { Bar } from "./types";
import { getDaily } from "./yahoo";

const URL = `https://api.exchange.coinbase.com/products/${TREND_COIN}/candles?granularity=86400`;

/** Coinbase sends [time, low, high, open, close, volume], newest first. */
export function readCandles(rows: unknown): Bar[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is number[] => Array.isArray(r) && r.length >= 6 && r.every(Number.isFinite))
    .map(([t, l, h, o, c, v]) => ({ t: t * 1000, o, h, l, c, v }))
    .sort((a, b) => a.t - b.t);
}

export async function readTrend(): Promise<Trend | null> {
  const first = await getJson<unknown>("Coinbase", URL).then((r) => trendOf(readCandles(r)), () => null);
  return first ?? trendOf((await getDaily(TREND_COIN, "1y")).bars);
}
