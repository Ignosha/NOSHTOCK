/**
 * Pure, deterministic indicator math over closing prices. No randomness,
 * no I/O: the same bars always give the same numbers, which is what lets a
 * receipt be re-verified later.
 */
import type { Bar } from "../market/types";

export const closes = (bars: Bar[]) => bars.map((b) => b.c);

export function sma(xs: number[], n: number): number | null {
  if (xs.length < n || n <= 0) return null;
  let s = 0;
  for (let i = xs.length - n; i < xs.length; i++) s += xs[i];
  return s / n;
}

export function smaSeries(xs: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  let s = 0;
  for (let i = 0; i < xs.length; i++) {
    s += xs[i];
    if (i >= n) s -= xs[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

export function emaSeries(xs: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  if (xs.length < n) return out;
  const k = 2 / (n + 1);
  let e = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = e;
  for (let i = n; i < xs.length; i++) {
    e = xs[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(xs: number[], n = 14): number | null {
  if (xs.length < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = xs[i] - xs[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export function macd(xs: number[], fast = 12, slow = 26, signal = 9): { macd: number; signal: number; hist: number } | null {
  const f = emaSeries(xs, fast);
  const s = emaSeries(xs, slow);
  const line: number[] = [];
  for (let i = 0; i < xs.length; i++) if (f[i] != null && s[i] != null) line.push((f[i] as number) - (s[i] as number));
  if (line.length < signal) return null;
  const sig = emaSeries(line, signal);
  const m = line.at(-1)!;
  const g = sig.at(-1)!;
  if (g == null) return null;
  return { macd: m, signal: g, hist: m - g };
}

export function atr(bars: Bar[], n = 14): number | null {
  if (bars.length < n + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].c;
    trs.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  let a = trs.slice(0, n).reduce((x, y) => x + y, 0) / n;
  for (let i = n; i < trs.length; i++) a = (a * (n - 1) + trs[i]) / n;
  return a;
}

export function logReturns(xs: number[]): number[] {
  const r: number[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i - 1] > 0 && xs[i] > 0) r.push(Math.log(xs[i] / xs[i - 1]));
  return r;
}

export function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

/** Annualised realised volatility over the last n daily returns. */
export function realizedVol(xs: number[], n = 20): number | null {
  const r = logReturns(xs).slice(-n);
  const s = stdev(r);
  return s == null || r.length < n ? null : s * Math.sqrt(252);
}

export function maxDrawdown(xs: number[]): number {
  let peak = -Infinity;
  let mdd = 0;
  for (const x of xs) {
    peak = Math.max(peak, x);
    if (peak > 0) mdd = Math.min(mdd, x / peak - 1);
  }
  return mdd;
}

export function pctChange(xs: number[], lookback: number, skip = 0): number | null {
  const end = xs.length - 1 - skip;
  const start = end - lookback;
  if (start < 0 || end < 0 || xs[start] <= 0) return null;
  return xs[end] / xs[start] - 1;
}

export function zscore(xs: number[], n = 20): number | null {
  if (xs.length < n) return null;
  const w = xs.slice(-n);
  const m = w.reduce((a, b) => a + b, 0) / n;
  const s = stdev(w);
  return s ? (xs.at(-1)! - m) / s : null;
}

/** Beta and correlation of a against b over aligned daily log returns. */
export function betaCorr(a: Bar[], b: Bar[], n = 252): { beta: number; corr: number } | null {
  const bm = new Map(b.map((x) => [new Date(x.t).toISOString().slice(0, 10), x.c]));
  const pa: number[] = [];
  const pb: number[] = [];
  for (const x of a) {
    const k = new Date(x.t).toISOString().slice(0, 10);
    const y = bm.get(k);
    if (y != null) {
      pa.push(x.c);
      pb.push(y);
    }
  }
  const ra = logReturns(pa).slice(-n);
  const rb = logReturns(pb).slice(-n);
  if (ra.length < 60) return null;
  const ma = ra.reduce((s, v) => s + v, 0) / ra.length;
  const mb = rb.reduce((s, v) => s + v, 0) / rb.length;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < ra.length; i++) {
    cov += (ra[i] - ma) * (rb[i] - mb);
    va += (ra[i] - ma) ** 2;
    vb += (rb[i] - mb) ** 2;
  }
  if (!vb || !va) return null;
  return { beta: cov / vb, corr: cov / Math.sqrt(va * vb) };
}

/** Average daily dollar volume over the last n sessions. */
export function advDollars(bars: Bar[], n = 20): number | null {
  const w = bars.slice(-n);
  if (w.length < Math.min(n, 5)) return null;
  return w.reduce((s, b) => s + b.c * b.v, 0) / w.length;
}
