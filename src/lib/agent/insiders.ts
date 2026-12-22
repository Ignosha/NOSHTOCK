/** Company insiders buying with their own money, from SEC Form 4. A reason to look first, never a reason to skip a rule. */
import { clusters, research } from "../market/whales";

const cache = new Map<string, { at: number; buyers: number }>();

export async function insiderBuyers(symbol: string, contact: string): Promise<number> {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.buyers;
  const r = await research(symbol, contact);
  const buyers = clusters(r.trades).find((c) => c.side === "Buy")?.count ?? 0;
  cache.set(symbol, { at: Date.now(), buyers });
  return buyers;
}

/** Moves names with three or more recent insider buyers to the front, keeping the order otherwise. */
export async function insidersFirst(symbols: string[], contact: string, found: (symbol: string, buyers: number) => void): Promise<string[]> {
  if (!contact) return symbols;
  const strong: string[] = [];
  for (const s of symbols) {
    if (/-USD$/.test(s)) continue;
    const n = await insiderBuyers(s, contact).catch(() => 0);
    if (n >= 3) {
      strong.push(s);
      found(s, n);
    }
  }
  return [...strong, ...symbols.filter((s) => !strong.includes(s))];
}
