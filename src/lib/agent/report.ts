/** One plain account of the day: money, real bets, and what each strategy earned. */
import { eventsState, type Bet, type Grade } from "../events";
import { nativeLedger, notify } from "../native";
import { tellPhone } from "../phone";
import { store } from "../settings";
import { readWallet, type Wallet } from "../wallet";
import { versus, type Versus } from "../records";
import { paperRecords, type PaperRecord } from "./paperDesk";

const usd = (x: number) => `${x < 0 ? "-" : ""}$${Math.abs(x).toFixed(2)}`;
export const NAMES: Record<string, string> = {
  lag: "Crypto, last 3 minutes", "lag-fav": "Crypto favorites, 7 to 14 minutes left", "lag-sure": "Crypto near-certain, 7 to 14 minutes left", forecast: "Weather", tail: "Weather long shots", maker: "Weather offers", poly: "Cheaper than Polymarket", post: "Posting offers on crypto", news: "Inflation and gas, evening before", arb: "Sure-thing pairs",
};
const STAGE: Record<Grade["stage"], string> = { trial: "small real bets", proven: "proven, real money", paper: "paper only", stopped: "stopped" };

export interface Report { title: string; text: string }

export function writeReport(w: Wallet, start: number | null, bets: Bet[], grades: Grade[], desk: PaperRecord[], against: Versus | null = null, now = Date.now()): Report {
  const today = bets.filter((b) => b.live && b.filled > 0 && b.resolved_at != null && now / 1000 - b.resolved_at < 86_400);
  const won = today.filter((b) => b.won).length;
  const made = today.reduce((a, b) => a + (b.pnl ?? 0), 0);
  const change = w.total != null && start != null ? w.total - start : null;
  const lines = [
    w.total == null ? `Robinhood ${w.robinhood.equity == null ? "unread" : usd(w.robinhood.equity)}. Kalshi could not be read: ${w.why}` : `Total ${usd(w.total)}${change == null ? "" : ` (${change >= 0 ? "+" : ""}${usd(change)} today)`}: Robinhood ${usd(w.robinhood.equity ?? 0)}, Kalshi ${usd(w.kalshi?.total ?? 0)}.`,
    against ? `The same money in SPY since ${new Date(against.since).toLocaleDateString("en-US", { month: "short", day: "numeric" })} would be ${usd(against.spy)}, so you are ${usd(Math.abs(against.you - against.spy))} ${against.you >= against.spy ? "ahead" : "behind"}.` : "",
    today.length ? `Real bets settled in 24 hours: ${today.length}, won ${won}, result ${made >= 0 ? "+" : ""}${usd(made)}.` : "No real bets settled in 24 hours.",
    ...today.slice(0, 8).map((b) => `${b.won ? "Won" : "Lost"} ${usd(Math.abs(b.pnl ?? 0))}: ${b.yes ? "Yes" : "No"}, ${b.title}`),
    w.kalshi?.bets.length ? `Still open: ${w.kalshi.bets.length}, cost ${usd(w.kalshi.open)}.` : "",
    ...grades.filter((g) => g.real_bets + g.paper_bets > 0).map((g) => `${NAMES[g.kind] ?? g.kind}: ${STAGE[g.stage]}. Real ${g.real_won}/${g.real_bets} (${usd(g.real_pnl)}), paper ${g.paper_won}/${g.paper_bets}, average ${(g.average * 100).toFixed(0)}% a bet.`),
    ...desk.filter((d) => d.open + d.closed > 0).map((d) => `${d.name}, paper only: ${usd(d.pnl)} at $1 a trade, ${d.won}/${d.closed} won, ${d.open} open.`),
  ].filter(Boolean);
  return { title: change == null ? "NOSHTOCK today" : `NOSHTOCK today: ${change >= 0 ? "+" : ""}${usd(change)}`, text: lines.join("\n") };
}

export async function buildReport(): Promise<Report> {
  const [w, s] = await Promise.all([readWallet(), eventsState()]);
  return writeReport(w, store.dayStart()?.total ?? null, s.bets, s.grades, paperRecords(), await versus(w.total).catch(() => null));
}

/** 4:20 PM New York time, once a day, or as soon as the app runs after that. */
export function reportDue(now: Date, last: string): string | null {
  const day = now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const [h, m] = now.toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }).split(":").map(Number);
  return day !== last && h! * 60 + m! >= 16 * 60 + 20 ? day : null;
}

export async function dailyReport(): Promise<void> {
  const day = reportDue(new Date(), store.lastReport());
  if (!day) return;
  const r = await buildReport();
  store.saveLastReport(day);
  await nativeLedger.append({ kind: "report", ...r });
  await notify(r.title, r.text.split("\n").slice(0, 2).join(" ")).catch(() => undefined);
  await tellPhone(r.title, r.text);
}
