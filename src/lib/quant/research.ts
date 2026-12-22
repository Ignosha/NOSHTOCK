/**
 * Research engine v2. It answers "would this rule have beaten simply holding
 * the stock, and what did the falls look like?" with fewer favours than
 * backtest.ts: decisions use the close, fills happen at the NEXT open, both
 * sides pay costs, and buy-and-hold gets the same risk statistics.
 *
 * Research only. Nothing here feeds the gate, sizing or autopilot.
 */
import type { Bar } from "../market/types";
import { closes, pctChange, realizedVol, sma } from "./indicators";
import { computeSignal } from "./signals";

/** Target weight in the stock, 0…1, from bars known at the close; null = no reading. */
export type Rule = (hist: Bar[], bench: Bar[]) => number | null;

const LOOKBACK = 300;
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

/** v1: the desk's seven-factor composite, all in when LONG, otherwise cash. */
export const compositeRule: Rule = (hist, bench) => {
  const s = computeSignal("", hist, bench).stance;
  return s === "UNFILLED" ? null : s === "LONG" ? 1 : 0;
};

/**
 * v2: a third of the position for each trend vote, cut back when the stock is
 * more volatile than its own one-year norm. Never above 100%, so no leverage.
 * The constants are conventional round numbers fixed before any test. Do not
 * tune them to a ticker: that is how a backtest starts lying.
 */
export const adaptiveTrendRule: Rule = (hist) => {
  const xs = closes(hist);
  const price = xs.at(-1);
  const s50 = sma(xs, 50);
  const s200 = sma(xs, 200);
  const mom = pctChange(xs, 231, 21);
  const fast = realizedVol(xs, 20);
  const slow = realizedVol(xs, 252);
  if (price == null || s50 == null || s200 == null || mom == null || fast == null || slow == null) return null;
  const votes = Number(price > s200) + Number(s50 > s200) + Number(mom > 0);
  const calm = fast > 0 ? Math.min(1, slow / fast) : 1;
  return (votes / 3) * calm;
};

export interface Stats {
  totalReturn: number;
  cagr: number;
  volatility: number;
  sharpe: number | null;
  maxDrawdown: number;
  calmar: number | null;
  currentDrawdown: number;
}

export interface Fall {
  peak: string;
  trough: string;
  recovered: string | null;
  hold: number;
  strategy: number;
}

export interface Research {
  from: string;
  to: string;
  days: number;
  costBps: number;
  strategy: Stats;
  hold: Stats;
  averageExposure: number;
  rebalances: number;
  annualTurnover: number;
  /** Annualised log-return gap to holding in each half of the test. */
  excessByHalf: [number, number];
  /** Newey-West t-statistic of the daily log-return gap; below 2 is weak evidence. */
  excessTStat: number | null;
  worstFalls: Fall[];
  byYear: { year: string; strategy: number; hold: number }[];
  verdict: "BEAT_HOLD" | "BETTER_RISK_ADJUSTED" | "NO_EDGE";
}

export interface ResearchOptions {
  warmup?: number;
  step?: number;
  costBps?: number;
  /** Ignore weight changes smaller than this, except a full exit. */
  band?: number;
}

export function runResearch(bars: Bar[], benchmark: Bar[], rule: Rule, opts: ResearchOptions = {}): Research | null {
  const warmup = opts.warmup ?? 252;
  const step = Math.max(1, opts.step ?? 5);
  const costBps = opts.costBps ?? 5;
  const cost = costBps / 10_000;
  const band = opts.band ?? 0.1;
  if (bars.length < warmup + 253) return null;

  const benchAt = new Map(benchmark.map((b, i) => [dayKey(b.t), i]));
  let cash = 1;
  let shares = 0;
  let rebalances = 0;
  let turnover = 0;
  let exposure = 0;
  const holdShares = 1 / (bars[warmup + 1].o * (1 + cost));
  const strat = [1];
  const hold = [1];
  const times = [bars[warmup].t];

  for (let i = warmup; i < bars.length - 1; i++) {
    const next = bars[i + 1];
    if ((i - warmup) % step === 0) {
      const j = benchAt.get(dayKey(bars[i].t));
      const target = rule(
        bars.slice(Math.max(0, i - LOOKBACK), i + 1),
        j == null ? [] : benchmark.slice(Math.max(0, j - LOOKBACK), j + 1),
      );
      if (target != null) {
        const equity = cash + shares * next.o;
        const weight = (shares * next.o) / equity;
        const want = Math.max(0, Math.min(1, target));
        if ((want === 0 && shares > 0) || Math.abs(want - weight) > band) {
          // A buy leaves room for its own cost, so cash never goes negative.
          const trade = want > weight ? (want * equity - shares * next.o) / (1 + want * cost) : want * equity - shares * next.o;
          cash -= trade + Math.abs(trade) * cost;
          shares = want === 0 ? 0 : shares + trade / next.o;
          rebalances++;
          turnover += Math.abs(trade) / equity;
        }
      }
    }
    const equity = cash + shares * next.c;
    exposure += (shares * next.c) / equity;
    strat.push(equity);
    hold.push(holdShares * next.c);
    times.push(next.t);
  }

  const days = strat.length - 1;
  const gap = strat.slice(1).map((v, i) => Math.log(v / strat[i]) - Math.log(hold[i + 1] / hold[i]));
  const mid = Math.floor(days / 2);
  const annual = (xs: number[]) => mean(xs) * 252;
  const s = stats(strat);
  const h = stats(hold);
  const excessByHalf: [number, number] = [annual(gap.slice(0, mid)), annual(gap.slice(mid))];
  const excessTStat = neweyWestT(gap, 10);
  const steady = excessByHalf[0] > 0 && excessByHalf[1] > 0;
  const riskBetter = (s.sharpe ?? -Infinity) > (h.sharpe ?? Infinity) && (s.calmar ?? -Infinity) > (h.calmar ?? Infinity);

  return {
    from: dayKey(times[0]),
    to: dayKey(times.at(-1)!),
    days,
    costBps,
    strategy: s,
    hold: h,
    averageExposure: exposure / days,
    rebalances,
    annualTurnover: turnover / (days / 252),
    excessByHalf,
    excessTStat,
    worstFalls: worstFalls(times, hold, strat, 3),
    byYear: byYear(times, strat, hold),
    verdict: s.totalReturn > h.totalReturn && steady && (excessTStat ?? 0) >= 2 ? "BEAT_HOLD" : riskBetter ? "BETTER_RISK_ADJUSTED" : "NO_EDGE",
  };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function stats(equity: number[]): Stats {
  const rets = equity.slice(1).map((v, i) => v / equity[i] - 1);
  const m = mean(rets);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - m) ** 2, 0) / Math.max(1, rets.length - 1));
  let peak = 0;
  let maxDrawdown = 0;
  for (const v of equity) {
    peak = Math.max(peak, v);
    maxDrawdown = Math.min(maxDrawdown, v / peak - 1);
  }
  const last = equity.at(-1)!;
  const cagr = Math.pow(last / equity[0], 252 / rets.length) - 1;
  return {
    totalReturn: last / equity[0] - 1,
    cagr,
    volatility: sd * Math.sqrt(252),
    sharpe: sd > 0 ? (m / sd) * Math.sqrt(252) : null,
    maxDrawdown,
    calmar: maxDrawdown < 0 ? cagr / -maxDrawdown : null,
    currentDrawdown: last / peak - 1,
  };
}

function neweyWestT(xs: number[], lags: number): number | null {
  const n = xs.length;
  const m = mean(xs);
  const cov = (k: number) => {
    let s = 0;
    for (let i = k; i < n; i++) s += (xs[i] - m) * (xs[i - k] - m);
    return s / n;
  };
  let v = cov(0);
  for (let k = 1; k <= lags; k++) v += 2 * (1 - k / (lags + 1)) * cov(k);
  return v > 1e-18 ? m / Math.sqrt(v / n) : null;
}

/** The deepest falls from a record in buy-and-hold, and what the rule did over the same days. */
function worstFalls(times: number[], hold: number[], strat: number[], count: number): Fall[] {
  const falls: Fall[] = [];
  let peak = 0;
  let trough = 0;
  const record = (recovered: number | null) => {
    if (trough > peak)
      falls.push({
        peak: dayKey(times[peak]),
        trough: dayKey(times[trough]),
        recovered: recovered == null ? null : dayKey(times[recovered]),
        hold: hold[trough] / hold[peak] - 1,
        strategy: strat[trough] / strat[peak] - 1,
      });
  };
  for (let i = 1; i < hold.length; i++) {
    if (hold[i] >= hold[peak]) {
      record(i);
      peak = i;
      trough = i;
    } else if (hold[i] < hold[trough]) trough = i;
  }
  record(null);
  return falls.sort((a, b) => a.hold - b.hold).slice(0, count);
}

function byYear(times: number[], strat: number[], hold: number[]) {
  const out: Research["byYear"] = [];
  let start = 0;
  for (let i = 1; i < times.length; i++) {
    const year = dayKey(times[i]).slice(0, 4);
    if (i === times.length - 1 || dayKey(times[i + 1]).slice(0, 4) !== year) {
      out.push({ year, strategy: strat[i] / strat[start] - 1, hold: hold[i] / hold[start] - 1 });
      start = i;
    }
  }
  return out;
}

/** Own the stock whenever it is above its 50-day average. */
export const trend50Rule: Rule = (hist) => {
  const xs = closes(hist);
  const avg = sma(xs, 50);
  return avg == null ? null : xs.at(-1)! > avg ? 1 : 0;
};

export const CONTESTANTS: { name: string; rule: Rule }[] = [
  { name: "Desk model (7 factors)", rule: compositeRule },
  { name: "Adaptive trend", rule: adaptiveTrendRule },
  { name: "50-day trend", rule: trend50Rule },
  { name: "Buy and hold", rule: () => 1 },
];

export interface Contest {
  split: string;
  rows: { name: string; early: number | null; later: Stats }[];
  /** Best Sharpe in the early period, chosen without looking at the later one. */
  winner: string;
  /** Did the early winner also beat holding later? */
  heldUp: boolean;
}

/** Pick on the first 60%, then judge on the last 40% the pick never saw. */
export function compete(bars: Bar[], bench: Bar[]): Contest | null {
  const split = Math.floor(bars.length * 0.6);
  const rows: Contest["rows"] = [];
  for (const c of CONTESTANTS) {
    const early = runResearch(bars.slice(0, split), bench, c.rule);
    const later = runResearch(bars.slice(split - 252), bench, c.rule);
    if (!early || !later) return null;
    rows.push({ name: c.name, early: early.strategy.sharpe, later: later.strategy });
  }
  const winner = [...rows].sort((a, b) => (b.early ?? -9) - (a.early ?? -9))[0];
  const hold = rows.at(-1)!;
  return { split: dayKey(bars[split].t), rows, winner: winner.name, heldUp: winner !== hold && winner.later.totalReturn > hold.later.totalReturn };
}
