/**
 * Every listed crypto asset, from CoinGecko's free public API (no key):
 * the full coin list (~17,000 assets) and market pages ranked by market
 * cap with live price, volume, 24h change and a 7-day sparkline.
 * The keyless tier allows roughly 30 calls a minute; reads are cached.
 */
import { getJson } from "../http";

const SOURCE = "CoinGecko";
const BASE = "https://api.coingecko.com/api/v3";

export interface CoinListing {
  id: string;
  symbol: string;
  name: string;
}

export interface CoinMarket {
  id: string;
  symbol: string; // upper-case ticker, e.g. BTC
  name: string;
  rank: number | null;
  price: number | null;
  marketCap: number | null;
  volume24h: number | null;
  change24h: number | null; // fraction
  spark7d: number[];
  lastUpdated: number;
  readAt: number;
}

const LIST_KEY = "noshtock.coins";
let listMem: { coins: CoinListing[]; readAt: number } | null = null;

export async function allCoins(force = false): Promise<{ coins: CoinListing[]; readAt: number; source: string }> {
  if (!force && listMem && Date.now() - listMem.readAt < 12 * 3600_000) return { ...listMem, source: SOURCE };
  if (!force) {
    try {
      const c = JSON.parse(localStorage.getItem(LIST_KEY) ?? "null");
      if (c && Date.now() - c.readAt < 12 * 3600_000) {
        listMem = c;
        return { ...c, source: SOURCE };
      }
    } catch {
      /* reload */
    }
  }
  const coins = await getJson<CoinListing[]>(SOURCE, `${BASE}/coins/list`);
  listMem = { coins, readAt: Date.now() };
  try {
    localStorage.setItem(LIST_KEY, JSON.stringify(listMem));
  } catch {
    /* optional */
  }
  return { ...listMem, source: SOURCE };
}

interface MarketRow {
  id: string;
  symbol: string;
  name: string;
  market_cap_rank: number | null;
  current_price: number | null;
  market_cap: number | null;
  total_volume: number | null;
  price_change_percentage_24h: number | null;
  sparkline_in_7d?: { price: number[] };
  last_updated: string;
}

const toMarket = (r: MarketRow): CoinMarket => ({
  id: r.id,
  symbol: r.symbol.toUpperCase(),
  name: r.name,
  rank: r.market_cap_rank,
  price: r.current_price,
  marketCap: r.market_cap,
  volume24h: r.total_volume,
  change24h: r.price_change_percentage_24h == null ? null : r.price_change_percentage_24h / 100,
  spark7d: r.sparkline_in_7d?.price ?? [],
  lastUpdated: Date.parse(r.last_updated),
  readAt: Date.now(),
});

/** One page of coins ranked by market cap (250 per page). */
export async function marketsPage(page: number, perPage = 250): Promise<CoinMarket[]> {
  const rows = await getJson<MarketRow[]>(
    SOURCE,
    `${BASE}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${perPage}&page=${page}&sparkline=true&price_change_percentage=24h`,
  );
  return rows.map(toMarket);
}

/** Market rows for specific coin ids (max 250 per call). */
export async function marketsFor(ids: string[]): Promise<CoinMarket[]> {
  if (!ids.length) return [];
  const rows = await getJson<MarketRow[]>(SOURCE, `${BASE}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids.slice(0, 250).join(","))}&sparkline=true&price_change_percentage=24h`);
  return rows.map(toMarket);
}

/** Desk symbol for a coin (charts and orders use the PAIR-USD form). */
export const pairSymbol = (ticker: string) => `${ticker.toUpperCase()}-USD`;
export const isCryptoSymbol = (s: string) => /^[A-Z0-9]{2,12}-USD$/.test(s.toUpperCase());
