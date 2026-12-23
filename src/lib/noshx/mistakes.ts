/** Names what went wrong on losing trades, from daily prices, so the same mistake is easier to see coming. */
import type { Bar } from "../market/types";
import { atr, closes, rsi } from "../quant/indicators";

export type Mistake = "bought when overbought" | "bought far above the 50-day average" | "bought below the 200-day average" | "bought after a big jump" | "stopped out within two days";

export function mistakesOf(t: { at: number; ret: number | null; closedAt?: number | null }, bars: Bar[]): Mistake[] {
  if (t.ret == null || t.ret >= 0) return [];
  const then = bars.filter((b) => b.t < t.at);
  if (then.length < 60) return [];
  const c = closes(then), last = c.at(-1)!;
  const mean = (n: number) => (c.length >= n ? c.slice(-n).reduce((a, b) => a + b, 0) / n : null);
  const r = rsi(c, 14), a = atr(then, 14), m50 = mean(50), m200 = mean(200);
  const out: Mistake[] = [];
  if (r != null && r > 70) out.push("bought when overbought");
  if (m50 != null && last > m50 * 1.15) out.push("bought far above the 50-day average");
  if (m200 != null && last < m200) out.push("bought below the 200-day average");
  if (a != null && last - c.at(-2)! > 1.5 * a) out.push("bought after a big jump");
  if (t.closedAt && t.closedAt - t.at < 2 * 86_400_000) out.push("stopped out within two days");
  return out;
}

/** The most common causes among recent losses, only when they repeat. */
export function warnings(rows: { mistakes: Mistake[] }[]): string[] {
  const losses = rows.filter((r) => r.mistakes.length);
  const count = new Map<Mistake, number>();
  for (const r of losses) for (const m of r.mistakes) count.set(m, (count.get(m) ?? 0) + 1);
  return [...count].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([m, n]) => `${n} of your recent losses: ${m}.`);
}
