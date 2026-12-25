/** Shared market-data shapes. Every reading carries its source and time. */

export interface Bar {
  t: number; // epoch ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Quote {
  symbol: string;
  name: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  currency: string;
  exchange: string;
  instrumentType: string;
  /** When the source says the price was set (epoch ms). */
  asOf: number;
  /** When we read it (epoch ms). */
  readAt: number;
  source: string;
  dayVolume: number | null;
  dayHigh?: number | null;
  dayLow?: number | null;
  fiftyTwoWeekHigh: number | null;
  fiftyTwoWeekLow: number | null;
  regularOpen: number | null; // epoch ms, current regular session
  regularClose: number | null;
}

export interface Series {
  quote: Quote;
  bars: Bar[];
  range: RangeKey;
}

export type RangeKey = "1D" | "1W" | "1M" | "3M" | "YTD" | "1Y" | "5Y";

export interface NewsItem {
  related?: string[];
  title: string;
  publisher: string;
  url: string;
  publishedAt: number;
}

export interface SearchHit {
  symbol: string;
  name: string;
  type: string;
  exchange: string;
}
