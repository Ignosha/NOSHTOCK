/**
 * The whole US-listed market. Nasdaq Trader publishes the official symbol
 * directories free every day: nasdaqlisted.txt (NASDAQ) and otherlisted.txt
 * (NYSE, NYSE American, NYSE Arca, Cboe BZX, IEX). Test issues are dropped.
 * If those files cannot be read, the SEC's registrant ticker list is used
 * (stocks only, no ETFs).
 */
import { getJson, netFetch, SourceError } from "../http";

export interface Listing {
  symbol: string; // Yahoo/Robinhood form (BRK.B → BRK-B for Yahoo is handled by yahooSymbol)
  name: string;
  exchange: string;
  etf: boolean;
}

const EXCHANGES: Record<string, string> = { A: "NYSE American", N: "NYSE", P: "NYSE Arca", Z: "Cboe BZX", V: "IEX", Q: "NASDAQ" };
const CACHE_KEY = "noshtock.universe";
const MAX_AGE = 20 * 3600_000;

async function text(url: string): Promise<string> {
  const res = await netFetch(url);
  if (!res.ok) throw new SourceError("Nasdaq Trader", `HTTP ${res.status}`, res.status);
  return res.text();
}

function parsePipe(raw: string): string[][] {
  return raw
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("File Creation Time"))
    .map((l) => l.split("|"));
}

async function fromNasdaqTrader(): Promise<Listing[]> {
  const [nas, oth] = await Promise.all([
    text("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"),
    text("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"),
  ]);
  const out: Listing[] = [];
  const [nh, ...nrows] = parsePipe(nas);
  const ni = (k: string) => nh.indexOf(k);
  for (const r of nrows) {
    if (r[ni("Test Issue")] === "Y" || !r[ni("Symbol")]) continue;
    out.push({ symbol: r[ni("Symbol")], name: r[ni("Security Name")], exchange: "NASDAQ", etf: r[ni("ETF")] === "Y" });
  }
  const [oh, ...orows] = parsePipe(oth);
  const oi = (k: string) => oh.indexOf(k);
  for (const r of orows) {
    if (r[oi("Test Issue")] === "Y" || !r[oi("ACT Symbol")]) continue;
    out.push({
      symbol: r[oi("ACT Symbol")].replace(/\./g, "."),
      name: r[oi("Security Name")],
      exchange: EXCHANGES[r[oi("Exchange")]] ?? r[oi("Exchange")],
      etf: r[oi("ETF")] === "Y",
    });
  }
  if (out.length < 1000) throw new SourceError("Nasdaq Trader", "directory looked incomplete");
  return out;
}

async function fromSec(contact: string): Promise<Listing[]> {
  const r = await getJson<Record<string, { ticker: string; title: string }>>("SEC EDGAR", "https://www.sec.gov/files/company_tickers.json", {
    "User-Agent": `NOSHTOCK desktop research ${contact}`,
  });
  return Object.values(r).map((x) => ({ symbol: x.ticker, name: x.title, exchange: "SEC registrant", etf: false }));
}

/** Skip warrants, rights, units and preferred lines: they are not what "a stock" means here. */
export function isCommonLike(l: Listing): boolean {
  if (/\$|\^|\+|=/.test(l.symbol)) return false;
  return !/\b(warrants?|rights?|units?|preferred|depositary shares? representing|notes due|debentures)\b/i.test(l.name);
}

export async function loadUniverse(contact = "", force = false): Promise<{ listings: Listing[]; source: string; readAt: number }> {
  if (!force) {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null");
      if (c && Date.now() - c.readAt < MAX_AGE && c.listings?.length) return c;
    } catch {
      /* reload */
    }
  }
  let listings: Listing[];
  let source: string;
  try {
    listings = await fromNasdaqTrader();
    source = "Nasdaq Trader symbol directory";
  } catch (e) {
    if (!contact.includes("@")) throw e;
    listings = await fromSec(contact);
    source = "SEC company tickers";
  }
  const seen = new Set<string>();
  listings = listings.filter((l) => !seen.has(l.symbol) && seen.add(l.symbol)).sort((a, b) => a.symbol.localeCompare(b.symbol));
  const out = { listings, source, readAt: Date.now() };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(out));
  } catch {
    /* cache is optional */
  }
  return out;
}

/** Yahoo spells share classes with a dash (BRK.B → BRK-B). */
export const yahooSymbol = (s: string) => s.replace(/\./g, "-");
