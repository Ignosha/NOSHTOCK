/**
 * Walk-forward check of the composite on the symbol's own history: on each
 * day, score with only the bars known that day, hold the next day when the
 * stance is LONG. It answers one question before anyone trusts the model on
 * this ticker: has this rule had an edge here, net of costs?
 */
import type { Bar } from "../market/types";
import { computeSignal } from "./signals";

export interface BacktestResult {
  days: number;
  from: number;
  to: number;
  strategyReturn: number;
  buyHoldReturn: number;
  cagr: number;
  buyHoldCagr: number;
  sharpe: number | null;
  maxDrawdown: number;
  exposure: number;
  trades: number;
  hitRate: number | null;
  costBps: number;
  equity: { t: number; strat: number; hold: number }[];
}

export function backtest(bars: Bar[], benchmark: Bar[] | undefined, opts: { warmup?: number; costBps?: number; step?: number } = {}): BacktestResult | null {
  const warmup = opts.warmup ?? 252;
  const cost = (opts.costBps ?? 5) / 10_000;
  const step = Math.max(1, opts.step ?? 1);
  if (bars.length < warmup + 40) return null;

  const benchByDay = benchmark ? new Map(benchmark.map((b, i) => [dayKey(b.t), i])) : null;
  let strat = 1;
  let hold = 1;
  let inPos = false;
  let trades = 0;
  let wins = 0;
  let entry = 0;
  let exposed = 0;
  let peak = 1;
  let mdd = 0;
  const rets: number[] = [];
  const equity: BacktestResult["equity"] = [];
  let want = false;

  for (let i = warmup; i < bars.length - 1; i++) {
    if ((i - warmup) % step === 0) {
      const hist = bars.slice(Math.max(0, i - 300), i + 1);
      let bench: Bar[] | undefined;
      if (benchmark && benchByDay) {
        const j = benchByDay.get(dayKey(bars[i].t));
        if (j != null) bench = benchmark.slice(Math.max(0, j - 300), j + 1);
      }
      want = computeSignal("", hist, bench).stance === "LONG";
    }
    if (want !== inPos) {
      strat *= 1 - cost;
      if (want) entry = bars[i].c;
      else {
        trades++;
        if (bars[i].c > entry) wins++;
      }
      inPos = want;
    }
    const r = bars[i + 1].c / bars[i].c - 1;
    const sr = inPos ? r : 0;
    strat *= 1 + sr;
    hold *= 1 + r;
    rets.push(sr);
    if (inPos) exposed++;
    peak = Math.max(peak, strat);
    mdd = Math.min(mdd, strat / peak - 1);
    equity.push({ t: bars[i + 1].t, strat, hold });
  }
  if (inPos) {
    trades++;
    if (bars.at(-1)!.c > entry) wins++;
  }
  const days = rets.length;
  const years = days / 252;
  const mean = rets.reduce((a, b) => a + b, 0) / days;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, days - 1));
  return {
    days,
    from: bars[warmup].t,
    to: bars.at(-1)!.t,
    strategyReturn: strat - 1,
    buyHoldReturn: hold - 1,
    cagr: Math.pow(strat, 1 / years) - 1,
    buyHoldCagr: Math.pow(hold, 1 / years) - 1,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(252) : null,
    maxDrawdown: mdd,
    exposure: exposed / days,
    trades,
    hitRate: trades ? wins / trades : null,
    costBps: cost * 10_000,
    equity,
  };
}

function dayKey(t: number) {
  return new Date(t).toISOString().slice(0, 10);
}
