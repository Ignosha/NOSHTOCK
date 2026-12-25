/** Every real trade, what trading has cost, and how the account compares with just holding SPY. */
import { invoke } from "@tauri-apps/api/core";
import { eventsState, type Bet } from "./events";
import { nativeLedger, type LedgerRecord } from "./native";
import { getQuote } from "./market/yahoo";
import { store } from "./settings";

export interface Trade { at: number; venue: "Robinhood" | "Kalshi"; what: string; side: string; quantity: number; price: number | null; cost: number | null; result: number | null }

const CRYPTO_FEE = 0.0095;

/** Real Robinhood orders from the app's own record. A price that was never confirmed stays empty. */
export function robinhoodTrades(rows: { at: number; body: any }[]): Trade[] {
  const decisions = new Map<string, any>();
  const out: Trade[] = [];
  for (const { at, body } of rows) {
    if (body?.kind === "decision" && body.receipt) decisions.set(body.receipt, body);
    if (body?.kind !== "execution" || body.venue !== "robinhood" || !body.result?.ok) continue;
    const d = body.symbol ? body : decisions.get(body.receipt);
    if (!d?.symbol) continue;
    const price = typeof body.result.price === "number" ? body.result.price : Number(/filled [\d.]+ at \$([\d.]+)/.exec(body.result.message ?? "")?.[1]) || null;
    const quantity = Number(d.quantity);
    const sign = d.side === "buy" ? 1 : -1;
    const gap = price != null && body.mid > 0 ? sign * (price - body.mid) * quantity : null;
    // Robinhood's crypto price already holds its fee, so the gap is the whole cost when it is known.
    const cost = gap ?? (String(d.symbol).endsWith("-USD") && price != null ? price * quantity * CRYPTO_FEE : null);
    out.push({ at, venue: "Robinhood", what: d.symbol, side: d.side, quantity, price, cost, result: null });
  }
  return out;
}
export const kalshiTrades = (bets: Bet[]): Trade[] =>
  bets.filter((b) => b.live && b.filled > 0).map((b) => ({ at: b.placed_at * 1000, venue: "Kalshi" as const, what: `${b.title} (${b.ticker})`, side: b.yes ? "buy yes" : "buy no", quantity: b.filled, price: b.price, cost: b.fee, result: b.pnl }));

export async function realTrades(): Promise<Trade[]> {
  const [rows, s] = await Promise.all([nativeLedger.read(), eventsState()]);
  return [...robinhoodTrades(rows.map(readRow)), ...kalshiTrades(s.bets)].sort((a, b) => a.at - b.at);
}
const readRow = (r: LedgerRecord): { at: number; body: any } => {
  let body: any = null;
  try { body = JSON.parse(r.payload); } catch { /* An unreadable row is skipped. */ }
  return { at: r.ts > 1e12 ? r.ts : r.ts * 1000, body };
};

const cell = (x: unknown) => { const s = x == null ? "" : String(x); return /[",\n]/.test(s) || /^[=+@-]/.test(s) && Number.isNaN(Number(s)) ? `"${s.replace(/^([=+@-])/, "'$1").replace(/"/g, '""')}"` : s; };
export function toCsv(trades: Trade[]): string {
  const head = ["Date (New York)", "Account", "What", "Side", "Quantity", "Price", "Amount", "Fee or price gap", "Result when settled"];
  const rows = trades.map((t) => [new Date(t.at).toLocaleString("sv-SE", { timeZone: "America/New_York" }), t.venue, t.what, t.side, t.quantity, t.price, t.price == null ? null : (t.price * t.quantity).toFixed(2), t.cost?.toFixed(4), t.result?.toFixed(2)]);
  return [head, ...rows].map((r) => r.map(cell).join(",")).join("\n") + "\n";
}
export async function saveTrades(): Promise<string> {
  return invoke<string>("save_to_downloads", { name: "NOSHTOCK real trades.csv", text: toCsv(await realTrades()) });
}

export interface Bench { since: number; units: number; put: number }
/** What the same money, added on the same days, would be in SPY. */
export function benchAfter(old: Bench | null, total: number, spy: number, moved: number, now = Date.now()): Bench {
  if (!old) return { since: now, units: total / spy, put: total };
  return moved ? { ...old, units: old.units + moved / spy, put: old.put + moved } : old;
}
export async function trackBench(total: number, moved: number): Promise<void> {
  const old = store.bench();
  if (old && !moved) return;
  store.saveBench(benchAfter(old, total, (await getQuote("SPY")).price, moved));
}
export interface Versus { since: number; you: number; spy: number; put: number }
export async function versus(total: number | null): Promise<Versus | null> {
  const b = store.bench();
  if (!b || total == null) return null;
  return { since: b.since, you: total, spy: b.units * (await getQuote("SPY")).price, put: b.put };
}
