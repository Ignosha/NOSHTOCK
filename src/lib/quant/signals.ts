/**
 * The desk's factor model. Each factor reads one question off the price
 * history and maps it to a score in [-1, 1]. The composite is a fixed,
 * documented weighting — deterministic, so the analyst can argue with it
 * but cannot change it.
 */
import type { Bar } from "../market/types";
import {
  atr,
  betaCorr,
  closes,
  macd,
  maxDrawdown,
  pctChange,
  realizedVol,
  rsi,
  sma,
  smaSeries,
  zscore,
} from "./indicators";

export interface Factor {
  id: string;
  label: string;
  question: string;
  value: number | null;
  display: string;
  score: number | null; // -1 … 1, null = unfilled
  weight: number;
}

export interface Signal {
  symbol: string;
  asOfBar: number; // epoch ms of the last bar used
  price: number;
  factors: Factor[];
  composite: number | null; // -100 … 100
  stance: "LONG" | "NEUTRAL" | "AVOID" | "UNFILLED";
  atr: number | null;
  vol20: number | null;
  rsi14: number | null;
  sma50: number | null;
  sma200: number | null;
  drawdown1y: number;
  beta: number | null;
  corr: number | null;
}

const clamp = (x: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x));
const pct = (x: number | null, d = 1) => (x == null ? "—" : `${(x * 100).toFixed(d)}%`);

export const WEIGHTS = {
  momentum12_1: 0.25,
  trend: 0.25,
  relStrength: 0.15,
  macd: 0.1,
  rsi: 0.1,
  meanRev: 0.05,
  volRegime: 0.1,
} as const;

export function computeSignal(symbol: string, bars: Bar[], benchmark?: Bar[]): Signal {
  const xs = closes(bars);
  const price = xs.at(-1) ?? NaN;
  const s50 = sma(xs, 50);
  const s200 = sma(xs, 200);
  const s50series = smaSeries(xs, 50);
  const s50prev = s50series.at(-21) ?? null;
  const mom = pctChange(xs, 231, 21); // 12-1 month momentum
  const r14 = rsi(xs, 14);
  const m = macd(xs);
  const v20 = realizedVol(xs, 20);
  const v120 = realizedVol(xs, 120);
  const z = zscore(xs, 20);
  const a = atr(bars, 14);
  const dd = maxDrawdown(xs.slice(-252));
  const bc = benchmark ? betaCorr(bars, benchmark) : null;
  const rel =
    benchmark && benchmark.length > 64
      ? (() => {
          const own = pctChange(xs, 63);
          const bench = pctChange(closes(benchmark), 63);
          return own == null || bench == null ? null : own - bench;
        })()
      : null;

  const trendScore =
    s50 == null || s200 == null
      ? null
      : clamp(
          (price > s200 ? 0.4 : -0.4) +
            (s50 > s200 ? 0.3 : -0.3) +
            (s50prev != null ? (s50 > s50prev ? 0.3 : -0.3) : 0),
        );

  const factors: Factor[] = [
    {
      id: "momentum12_1",
      label: "Momentum 12–1",
      question: "Has it been going up for a year, excluding last month?",
      value: mom,
      display: pct(mom),
      score: mom == null ? null : clamp(mom / 0.4),
      weight: WEIGHTS.momentum12_1,
    },
    {
      id: "trend",
      label: "Trend",
      question: "Is price above its 200-day, with a rising 50-day?",
      value: s50 != null && s200 != null ? s50 / s200 - 1 : null,
      display: s50 != null && s200 != null ? `50d ${s50.toFixed(2)} · 200d ${s200.toFixed(2)}` : "—",
      score: trendScore,
      weight: WEIGHTS.trend,
    },
    {
      id: "relStrength",
      label: "Relative strength",
      question: "Did it beat the S&P 500 over the last quarter?",
      value: rel,
      display: rel == null ? "—" : `${rel >= 0 ? "+" : ""}${(rel * 100).toFixed(1)} pts vs SPY`,
      score: rel == null ? null : clamp(rel / 0.15),
      weight: WEIGHTS.relStrength,
    },
    {
      id: "macd",
      label: "MACD histogram",
      question: "Is short-term momentum accelerating?",
      value: m?.hist ?? null,
      display: m ? m.hist.toFixed(3) : "—",
      score: m && price > 0 ? clamp((m.hist / price) * 200) : null,
      weight: WEIGHTS.macd,
    },
    {
      id: "rsi",
      label: "RSI 14",
      question: "Is it stretched? (penalise >75 and <25)",
      value: r14,
      display: r14 == null ? "—" : r14.toFixed(1),
      score: r14 == null ? null : r14 > 75 ? -clamp((r14 - 75) / 15, 0, 1) : r14 < 25 ? -0.3 : clamp((r14 - 50) / 40),
      weight: WEIGHTS.rsi,
    },
    {
      id: "meanRev",
      label: "20-day z-score",
      question: "How far is price from its 20-day mean?",
      value: z,
      display: z == null ? "—" : `${z.toFixed(2)}σ`,
      score: z == null ? null : clamp(-z / 3),
      weight: WEIGHTS.meanRev,
    },
    {
      id: "volRegime",
      label: "Volatility regime",
      question: "Is near-term volatility calmer than its 6-month norm?",
      value: v20 != null && v120 != null ? v20 / v120 : null,
      display: v20 == null ? "—" : `${pct(v20, 0)} (6m ${pct(v120, 0)})`,
      score: v20 != null && v120 ? clamp((1 - v20 / v120) * 2) : null,
      weight: WEIGHTS.volRegime,
    },
  ];

  const filled = factors.filter((f) => f.score != null);
  const wsum = filled.reduce((s, f) => s + f.weight, 0);
  // A composite built on less than 60% of the model is not a reading.
  const composite = wsum >= 0.6 ? Math.round((100 * filled.reduce((s, f) => s + f.weight * (f.score as number), 0)) / wsum) : null;
  const stance = composite == null ? "UNFILLED" : composite >= 25 ? "LONG" : composite <= -15 ? "AVOID" : "NEUTRAL";

  return {
    symbol,
    asOfBar: bars.at(-1)?.t ?? 0,
    price,
    factors,
    composite,
    stance,
    atr: a,
    vol20: v20,
    rsi14: r14,
    sma50: s50,
    sma200: s200,
    drawdown1y: dd,
    beta: bc?.beta ?? null,
    corr: bc?.corr ?? null,
  };
}

export interface Sizing {
  shares: number;
  notional: number;
  stop: number;
  target: number;
  riskDollars: number;
  method: string;
}

/**
 * Volatility-scaled sizing: risk a fixed fraction of equity between entry
 * and an ATR stop, capped by the maximum position weight.
 */
export function sizePosition(opts: {
  equity: number;
  price: number;
  atr: number;
  riskPerTradePct: number;
  maxPositionPct: number;
  stopAtr: number;
  targetAtr: number;
  fractional: boolean;
  /** Smallest tradable step; defaults to a millionth of a share. */
  unit?: number;
}): Sizing | null {
  const { equity, price, atr: a, riskPerTradePct, maxPositionPct, stopAtr, targetAtr, fractional } = opts;
  if (!(equity > 0 && price > 0 && a > 0)) return null;
  const riskDollars = equity * riskPerTradePct;
  const perShare = a * stopAtr;
  let shares = riskDollars / perShare;
  shares = Math.min(shares, (equity * maxPositionPct) / price);
  shares = fractional ? Math.floor(shares * (opts.unit ?? 1e6)) / (opts.unit ?? 1e6) : Math.floor(shares);
  if (shares <= 0) return null;
  return {
    shares,
    notional: shares * price,
    stop: Math.max(0.01, price - perShare),
    target: price + a * targetAtr,
    riskDollars: shares * perShare,
    method: `${(riskPerTradePct * 100).toFixed(2)}% equity at risk to a ${stopAtr}×ATR stop, capped at ${(maxPositionPct * 100).toFixed(0)}% weight`,
  };
}
