/**
 * Full-market sweep. Scores every listed stock and ETF with the desk's
 * factor model, at a polite request rate, and keeps the latest reading per
 * symbol. The sweep resumes where it stopped; one full pass over ~11,000
 * symbols takes roughly an hour on the free endpoint.
 *
 * The analyst then researches only the best-ranked, liquid names: Claude's
 * time is spent where the measured evidence already points.
 */
import { getDaily } from "../market/yahoo";
import { isCommonLike, loadUniverse, type Listing } from "../market/universe";
import { advDollars } from "../quant/indicators";
import { computeSignal } from "../quant/signals";
import type { Bar } from "../market/types";

export interface SweepRow {
  symbol: string;
  name: string;
  exchange: string;
  etf: boolean;
  price: number;
  changePct: number; // last bar vs prior close
  composite: number | null;
  stance: string;
  advDollars: number | null;
  vol20: number | null;
  rsi14: number | null;
  t: number; // when read
}

export interface SweepState {
  running: boolean;
  cursor: number;
  total: number;
  passStartedAt: number | null;
  lastPassCompletedAt: number | null;
  errors: number;
  source: string;
  message: string;
}

const ROWS_KEY = "noshtock.sweep.rows";
const STATE_KEY = "noshtock.sweep.state";
const CONCURRENCY = 4;
const PAUSE_MS = 250;

let rows: Record<string, SweepRow> = (() => {
  try {
    return JSON.parse(localStorage.getItem(ROWS_KEY) ?? "{}");
  } catch {
    return {};
  }
})();
let state: SweepState = (() => {
  const base: SweepState = { running: false, cursor: 0, total: 0, passStartedAt: null, lastPassCompletedAt: null, errors: 0, source: "", message: "" };
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}"), running: false };
  } catch {
    return base;
  }
})();
let stopRequested = false;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((f) => f());
}
function persist() {
  try {
    localStorage.setItem(ROWS_KEY, JSON.stringify(rows));
  } catch {
    /* storage full: keep in memory */
  }
  localStorage.setItem(STATE_KEY, JSON.stringify(state));
}

export const sweep = {
  state: () => state,
  rows: () => Object.values(rows),
  row: (s: string) => rows[s] ?? null,
  onChange(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  stop() {
    stopRequested = true;
  },
  async start(contact: string, opts: { etfs: boolean } = { etfs: true }) {
    if (state.running) return;
    stopRequested = false;
    state = { ...state, running: true, message: "Loading the symbol directory…" };
    emit();
    let listings: Listing[];
    try {
      const u = await loadUniverse(contact);
      listings = u.listings.filter((l) => isCommonLike(l) && (opts.etfs || !l.etf));
      state.source = u.source;
    } catch (e) {
      state = { ...state, running: false, message: `Directory unavailable: ${(e as Error).message}` };
      emit();
      return;
    }
    let bench: Bar[] | undefined;
    try {
      bench = (await getDaily("SPY", "1y")).bars;
    } catch {
      bench = undefined; // relative strength stays unfilled
    }
    state.total = listings.length;
    if (state.cursor >= listings.length || state.cursor === 0) {
      state.cursor = 0;
      state.passStartedAt = Date.now();
      state.errors = 0;
    }
    state.message = `Sweeping ${listings.length.toLocaleString()} symbols`;
    emit();

    while (state.cursor < listings.length && !stopRequested) {
      const batch = listings.slice(state.cursor, state.cursor + CONCURRENCY);
      await Promise.all(
        batch.map(async (l) => {
          try {
            const d = await getDaily(l.symbol, "1y");
            const bars = d.bars;
            if (bars.length < 30) return;
            const sig = computeSignal(l.symbol, bars, bench);
            const prev = bars.at(-2)?.c ?? d.quote.prevClose;
            rows[l.symbol] = {
              symbol: l.symbol,
              name: l.name,
              exchange: l.exchange,
              etf: l.etf,
              price: d.quote.price,
              changePct: prev ? d.quote.price / prev - 1 : 0,
              composite: sig.composite,
              stance: sig.stance,
              advDollars: advDollars(bars, 20),
              vol20: sig.vol20,
              rsi14: sig.rsi14,
              t: Date.now(),
            };
          } catch {
            state.errors++;
          }
        }),
      );
      state.cursor += batch.length;
      if (state.cursor % 40 === 0) {
        persist();
        emit();
      }
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
    if (state.cursor >= listings.length) {
      state.lastPassCompletedAt = Date.now();
      state.cursor = 0;
      state.message = `Pass complete: ${Object.keys(rows).length.toLocaleString()} symbols scored`;
    } else state.message = "Paused";
    state.running = false;
    persist();
    emit();
  },
  /** Volatile, liquid single stocks that are already rising strongly, strongest first. */
  moonshots(n: number): SweepRow[] {
    return Object.values(rows)
      .filter((r) => !r.etf && (r.composite ?? -1) >= 40 && (r.vol20 ?? 0) >= 0.6 && (r.vol20 ?? 9) <= 2.5 && r.price >= 1 && (r.advDollars ?? 0) >= 10_000_000 && r.changePct > 0 && Date.now() - r.t < 36 * 3600_000)
      .sort((a, b) => (b.composite as number) * (b.vol20 as number) - (a.composite as number) * (a.vol20 as number))
      .slice(0, n);
  },
  /** Best liquid candidates from the latest readings. */
  candidates(opts: { n: number; minAdv: number; minPrice: number; minScore: number; maxAgeHours?: number }): SweepRow[] {
    const maxAge = (opts.maxAgeHours ?? 36) * 3600_000;
    return Object.values(rows)
      .filter((r) => r.composite != null && r.composite >= opts.minScore && (r.advDollars ?? 0) >= opts.minAdv && r.price >= opts.minPrice && Date.now() - r.t < maxAge)
      .sort((a, b) => (b.composite as number) - (a.composite as number))
      .slice(0, opts.n);
  },
};
