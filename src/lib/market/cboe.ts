/**
 * Cboe's free delayed options quotes (15-minute delay, published by the
 * exchange): full chains with bid/ask, IV, greeks, volume and open interest.
 * Index underlyings use a leading underscore (SPX → _SPX).
 */
import { getJson, SourceError } from "../http";

const SOURCE = "Cboe delayed quotes";
const INDEXES = new Set(["SPX", "XSP", "NDX", "RUT", "VIX", "DJX", "OEX", "XEO", "MRUT"]);

export interface OptionContract {
  occ: string; // OCC symbol, e.g. AAPL261218C00150000
  root: string;
  expiration: string; // YYYY-MM-DD
  type: "call" | "put";
  strike: number;
  bid: number;
  ask: number;
  last: number;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  volume: number;
  openInterest: number;
}

export interface OptionChain {
  underlying: string;
  underlyingPrice: number;
  asOf: number;
  readAt: number;
  source: string;
  delayedMinutes: number;
  expirations: string[];
  contracts: OptionContract[];
}

interface CboeReply {
  timestamp: string;
  data: {
    symbol: string;
    current_price: number;
    options: Array<{
      option: string;
      bid: number;
      ask: number;
      last_trade_price: number;
      iv: number;
      delta: number;
      gamma: number;
      theta: number;
      vega: number;
      volume: number;
      open_interest: number;
    }>;
  };
}

export function parseOcc(occ: string): { root: string; expiration: string; type: "call" | "put"; strike: number } | null {
  const m = /^([A-Z0-9.]{1,6})\s*(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(occ.trim());
  if (!m) return null;
  return {
    root: m[1],
    expiration: `20${m[2]}-${m[3]}-${m[4]}`,
    type: m[5] === "C" ? "call" : "put",
    strike: Number(m[6]) / 1000,
  };
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

export async function getChain(underlying: string): Promise<OptionChain> {
  const sym = underlying.toUpperCase().replace(/^\^/, "");
  const key = INDEXES.has(sym) ? `_${sym}` : sym;
  const r = await getJson<CboeReply>(SOURCE, `https://cdn.cboe.com/api/global/delayed_quotes/options/${encodeURIComponent(key)}.json`);
  if (!r?.data?.options) throw new SourceError(SOURCE, `no chain for ${sym}`);
  const contracts: OptionContract[] = [];
  for (const o of r.data.options) {
    const p = parseOcc(o.option);
    if (!p) continue;
    contracts.push({
      occ: o.option,
      ...p,
      bid: num(o.bid) ?? 0,
      ask: num(o.ask) ?? 0,
      last: num(o.last_trade_price) ?? 0,
      iv: num(o.iv),
      delta: num(o.delta),
      gamma: num(o.gamma),
      theta: num(o.theta),
      vega: num(o.vega),
      volume: num(o.volume) ?? 0,
      openInterest: num(o.open_interest) ?? 0,
    });
  }
  const expirations = [...new Set(contracts.map((c) => c.expiration))].sort();
  const asOf = Date.parse(r.timestamp.replace(" ", "T") + (r.timestamp.includes("Z") ? "" : "-05:00"));
  return {
    underlying: sym,
    underlyingPrice: r.data.current_price,
    asOf: Number.isFinite(asOf) ? asOf : Date.now(),
    readAt: Date.now(),
    source: SOURCE,
    delayedMinutes: 15,
    expirations,
    contracts,
  };
}

export function daysToExpiry(expiration: string, now = Date.now()): number {
  // Options expire at the 4:00pm ET close; 21:00 UTC is close enough for DTE.
  const t = Date.parse(`${expiration}T21:00:00Z`);
  return Math.max(0, (t - now) / 86_400_000);
}

/** Expected move to expiry from the at-the-money straddle (mid prices). */
export function expectedMove(chain: OptionChain, expiration: string): { strike: number; move: number; pct: number } | null {
  const legs = chain.contracts.filter((c) => c.expiration === expiration);
  if (!legs.length) return null;
  const strikes = [...new Set(legs.map((c) => c.strike))];
  const atm = strikes.reduce((a, b) => (Math.abs(b - chain.underlyingPrice) < Math.abs(a - chain.underlyingPrice) ? b : a));
  const call = legs.find((c) => c.strike === atm && c.type === "call");
  const put = legs.find((c) => c.strike === atm && c.type === "put");
  if (!call || !put || call.ask <= 0 || put.ask <= 0) return null;
  const move = (call.bid + call.ask) / 2 + (put.bid + put.ask) / 2;
  return { strike: atm, move, pct: move / chain.underlyingPrice };
}

/** Premium-weighted ATM implied volatility for an expiration. */
export function atmIv(chain: OptionChain, expiration: string): number | null {
  const legs = chain.contracts.filter((c) => c.expiration === expiration && c.iv != null && c.iv > 0);
  if (!legs.length) return null;
  legs.sort((a, b) => Math.abs(a.strike - chain.underlyingPrice) - Math.abs(b.strike - chain.underlyingPrice));
  const near = legs.slice(0, 4);
  return near.reduce((s, c) => s + (c.iv as number), 0) / near.length;
}
