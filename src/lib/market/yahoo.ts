/**
 * Yahoo Finance public chart and search endpoints: free, keyless, live
 * (exchange-delayed where the exchange requires it). Used for stocks, ETFs,
 * indexes (^GSPC, ^VIX), futures (ES=F, CL=F …) and crypto (BTC-USD).
 *
 * Nothing here substitutes a value. A missing field stays null and the
 * caller shows it as unfilled.
 */
import { getJson, SourceError } from "../http";
import type { Bar, NewsItem, Quote, RangeKey, SearchHit, Series } from "./types";
import { yahooSymbol } from "./universe";

const SOURCE = "Yahoo Finance";
const HOSTS = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"];

const RANGE_PARAMS: Record<RangeKey, { range: string; interval: string }> = {
  "1D": { range: "1d", interval: "1m" },
  "1W": { range: "5d", interval: "30m" },
  "1M": { range: "1mo", interval: "1d" },
  "3M": { range: "3mo", interval: "1d" },
  YTD: { range: "ytd", interval: "1d" },
  "1Y": { range: "1y", interval: "1d" },
  "5Y": { range: "5y", interval: "1wk" },
};

interface ChartReply {
  chart: {
    result: Array<{
      meta: Record<string, any>;
      timestamp?: number[];
      indicators: { quote: Array<{ open: (number | null)[]; high: (number | null)[]; low: (number | null)[]; close: (number | null)[]; volume: (number | null)[] }> };
    }> | null;
    error: { code: string; description: string } | null;
  };
}

async function chartRaw(symbol: string, range: string, interval: string): Promise<ChartReply> {
  const path = `/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?range=${range}&interval=${interval}&includePrePost=false&events=div%2Csplits`;
  let last: unknown;
  for (const host of HOSTS) {
    try {
      return await getJson<ChartReply>(SOURCE, host + path);
    } catch (e) {
      last = e;
      if (e instanceof SourceError && e.status === 404) break;
    }
  }
  throw last instanceof Error ? last : new SourceError(SOURCE, String(last));
}

function toQuote(symbol: string, meta: Record<string, any>, readAt: number): Quote {
  const price = Number(meta.regularMarketPrice);
  const prevClose = Number(meta.chartPreviousClose ?? meta.previousClose);
  if (meta.regularMarketPrice == null || !Number.isFinite(price) || !Number.isFinite(prevClose) || prevClose === 0) {
    throw new SourceError(SOURCE, `no price for ${symbol}`);
  }
  const reg = meta.currentTradingPeriod?.regular;
  return {
    symbol: String(meta.symbol ?? symbol),
    name: String(meta.longName ?? meta.shortName ?? symbol),
    price,
    prevClose,
    change: price - prevClose,
    changePct: prevClose ? (price - prevClose) / prevClose : 0,
    currency: String(meta.currency ?? "USD"),
    exchange: String(meta.fullExchangeName ?? meta.exchangeName ?? ""),
    instrumentType: String(meta.instrumentType ?? ""),
    asOf: Number(meta.regularMarketTime ?? 0) * 1000,
    readAt,
    source: SOURCE,
    dayVolume: Number.isFinite(meta.regularMarketVolume) ? meta.regularMarketVolume : null,
    dayHigh: Number.isFinite(meta.regularMarketDayHigh) ? meta.regularMarketDayHigh : null,
    dayLow: Number.isFinite(meta.regularMarketDayLow) ? meta.regularMarketDayLow : null,
    fiftyTwoWeekHigh: Number.isFinite(meta.fiftyTwoWeekHigh) ? meta.fiftyTwoWeekHigh : null,
    fiftyTwoWeekLow: Number.isFinite(meta.fiftyTwoWeekLow) ? meta.fiftyTwoWeekLow : null,
    regularOpen: reg?.start ? reg.start * 1000 : null,
    regularClose: reg?.end ? reg.end * 1000 : null,
  };
}

function toBars(r: NonNullable<ChartReply["chart"]["result"]>[number]): Bar[] {
  const ts = r.timestamp ?? [];
  const q = r.indicators.quote[0];
  const bars: Bar[] = [];
  for (let i = 0; i < ts.length; i++) {
    const c = q?.close?.[i];
    if (c == null || !Number.isFinite(c)) continue; // gaps stay gaps
    bars.push({
      t: ts[i] * 1000,
      o: q.open[i] ?? c,
      h: q.high[i] ?? c,
      l: q.low[i] ?? c,
      c,
      v: q.volume[i] ?? 0,
    });
  }
  return bars;
}

// Only share overlapping reads. Never reuse a completed response.
const pendingSeries = new Map<string, Promise<Series>>();
export function getSeries(symbol: string, range: RangeKey): Promise<Series> {
  const key = JSON.stringify([symbol, range]);
  const active = pendingSeries.get(key);
  if (active) return active;
  const request = loadSeries(symbol, range).finally(() => pendingSeries.delete(key));
  pendingSeries.set(key, request);
  return request;
}

async function loadSeries(symbol: string, range: RangeKey): Promise<Series> {
  const { range: r, interval } = RANGE_PARAMS[range];
  const readAt = Date.now();
  const raw = await chartRaw(symbol, r, interval);
  const res = raw.chart.result?.[0];
  if (!res) throw new SourceError(SOURCE, raw.chart.error?.description ?? `no data for ${symbol}`);
  const quote = toQuote(symbol, res.meta, readAt);
  // For the intraday view the baseline is yesterday's close, not the first bar.
  if (range === "1D" && Number.isFinite(res.meta.previousClose)) {
    quote.prevClose = res.meta.previousClose;
    quote.change = quote.price - quote.prevClose;
    quote.changePct = quote.change / quote.prevClose;
  }
  return { quote, bars: toBars(res), range };
}

/** Daily bars for analysis (default ~2y; 5y for backtests). */
export async function getDaily(symbol: string, range: "1y" | "2y" | "5y" | "10y" = "2y"): Promise<{ quote: Quote; bars: Bar[] }> {
  const raw = await chartRaw(symbol, range, "1d");
  const res = raw.chart.result?.[0];
  if (!res) throw new SourceError(SOURCE, raw.chart.error?.description ?? `no data for ${symbol}`);
  return { quote: toQuote(symbol, res.meta, Date.now()), bars: toBars(res) };
}

/** A live quote with today's day-over-day change. */
export async function getQuote(symbol: string): Promise<Quote> {
  const s = await getSeries(symbol, "1D");
  return s.quote;
}

export async function getQuotes(symbols: string[]): Promise<Record<string, Quote | Error>> {
  const out: Record<string, Quote | Error> = {};
  await Promise.all(
    symbols.map(async (s) => {
      try {
        out[s] = await getQuote(s);
      } catch (e) {
        out[s] = e as Error;
      }
    }),
  );
  return out;
}

interface SearchReply {
  quotes?: Array<{ symbol: string; shortname?: string; longname?: string; quoteType?: string; exchDisp?: string }>;
  news?: Array<{ title: string; publisher: string; link: string; providerPublishTime: number; relatedTickers?: string[] }>;
}

export async function search(query: string): Promise<SearchHit[]> {
  if (!query.trim()) return [];
  const url = `${HOSTS[1]}/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=8&newsCount=0`;
  const r = await getJson<SearchReply>(SOURCE, url);
  return (r.quotes ?? [])
    .filter((q) => q.symbol)
    .map((q) => ({
      symbol: q.symbol,
      name: q.longname ?? q.shortname ?? q.symbol,
      type: q.quoteType ?? "",
      exchange: q.exchDisp ?? "",
    }));
}

export async function news(symbol: string, count = 8): Promise<NewsItem[]> {
  const url = `${HOSTS[1]}/v1/finance/search?q=${encodeURIComponent(symbol)}&quotesCount=0&newsCount=${count}`;
  const r = await getJson<SearchReply>(SOURCE, url);
  return (r.news ?? []).map((n) => ({
    title: n.title,
    publisher: n.publisher,
    url: n.link,
    publishedAt: n.providerPublishTime * 1000,
    related: Array.isArray(n.relatedTickers) ? n.relatedTickers : [],
  }));
}

/** Is the regular session open right now, according to the quote's own session window? */
export function sessionOpen(q: Quote, now = Date.now()): boolean | null {
  if (q.regularOpen == null || q.regularClose == null) return null;
  return now >= q.regularOpen && now < q.regularClose;
}
