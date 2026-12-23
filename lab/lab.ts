type B = { t: number; o: number; h: number; l: number; c: number; v: number };
const FEE = 0.0097; // Robinhood 0.95% + a little slippage, each way
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function candles(p: string, gran: number, from: number, to: number): Promise<B[]> {
  const out = new Map<number, B>();
  const span = 300 * gran * 1000;
  const jobs: number[] = [];
  for (let s = from; s < to; s += span) jobs.push(s);
  let next = 0;
  await Promise.all([0, 1, 2, 3].map(async () => {
    while (next < jobs.length) {
      const s = jobs[next++];
      for (let k = 0; k < 6; k++) {
        const r = await fetch(`https://api.exchange.coinbase.com/products/${p}/candles?granularity=${gran}&start=${new Date(s).toISOString()}&end=${new Date(Math.min(to, s + span - gran * 1000)).toISOString()}`, { headers: { "user-agent": "noshtock-lab" } }).catch(() => null);
        if (r?.ok) { for (const [t, l, h, o, c, v] of await r.json()) out.set(t, { t: t * 1000, o, h, l, c, v }); break; }
        if (r && r.status === 404) return;
        await sleep(600 * (k + 1));
      }
      await sleep(120);
    }
  }));
  return [...out.values()].sort((a, b) => a.t - b.t);
}

type R = [number, number, number, number, number, number]; // time, open, high, low, close, volume
const gk = (b: R) => Math.max(0, 0.5 * Math.log(b[2] / b[3]) ** 2 - (2 * Math.log(2) - 1) * Math.log(b[4] / b[1]) ** 2);
const avg = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
function hurst(b: R[]) { const p = b.map((x) => Math.log(x[4])); const m = (p.at(-1)! - p[0]) / (p.length - 1); const v = (q: number) => { let s = 0; for (let i = 0; i + q < p.length; i++) s += (p[i + q] - p[i] - q * m) ** 2; return s / (p.length - q); }; const one = v(1), r = v(6) / (6 * one); return one > 0 && r > 0 ? Math.min(1, Math.max(0, 0.5 + Math.log(r) / (2 * Math.log(6)))) : null; }
function rsi(b: R[]) { let u = 0, d = 0; for (let i = 0; i < b.length - 1; i++) { const x = b[i + 1][4] - b[i][4], k = i < 14 ? 1 / (i + 1) : 1 / 14; u += k * (Math.max(x, 0) - u); d += k * (Math.max(-x, 0) - d); } return u + d === 0 ? 50 : 100 * u / (u + d); }
function gapOf(b: R[]) { const day = b.slice(-24), v = day.reduce((a, x) => a + x[5], 0), l = b.at(-1)![4]; return v > 0 ? day.reduce((a, x) => a + (x[2] + x[3] + x[4]) / 3 * x[5], 0) / v / l - 1 : null; }
type Idea = { long: boolean; stop: number; target: number; why: string };
function idea(b: R[], cost: number): Idea | null {
  const past = avg(b.slice(0, -3).map(gk)), rec = avg(b.slice(-3).map(gk)); const h = hurst(b); if (h == null) return null; if (rec > past * 6.25) return null;
  const q = rsi(b), gap = gapOf(b); if (gap == null) return null; const last = b.at(-1)![4]; const r = b.slice(-15); let a = 0; for (let i = 1; i < 15; i++) a += Math.max(r[i][2] - r[i][3], Math.abs(r[i][2] - r[i - 1][4]), Math.abs(r[i][3] - r[i - 1][4])); a = a / 14 / last;
  const away = last / avg(b.slice(-80).map((x) => x[4])) - 1; let x: Idea | null = null;
  if (h >= 0.5) { if (away > a && q < 75) x = { long: true, stop: 2 * a, target: 4 * a, why: "up" }; else if (away < -a && q > 25) x = { long: false, stop: 2 * a, target: 4 * a, why: "down" }; }
  else if (q < 30 && gap > 0) x = { long: true, stop: 1.5 * a, target: gap, why: "oversold" }; else if (q > 70 && gap < 0) x = { long: false, stop: 1.5 * a, target: -gap, why: "overbought" };
  return x && x.target >= 3 * cost && x.target > x.stop && x.stop > cost ? x : null;
}
const now = Date.now(), Y = 365 * 86400_000, F = 0.0012, SPREAD = 0.0001, FUND = 1e-5;
const C = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD"]; const H: Record<string, R[]> = {}, I: Record<string, Map<number, number>> = {};
for (const c of C) { H[c] = (await candles(c, 3600, now - 5 * Y, now)).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v] as R); I[c] = new Map(H[c].map((b, i) => [b[0], i])); console.log(c, H[c].length, new Date(H[c][0][0]).toISOString()); }
function sim(name: string, from: number, to: number, fee: number, fund: number) {
  let eq = 1, peak = 1, dd = 0; const tr: { r: number; why: string; g: number }[] = []; let p: any = null; let day = 0, n = 0, lost = 0;
  for (let t = from - (from % 3600_000); t < to; t += 3600_000) {
    if (p) { const i = I[p.c].get(t); if (i == null) continue; const b = H[p.c][i], up = p.long ? 1 : -1; let out: number | null = null;
      if (p.long ? b[3] <= p.stop : b[2] >= p.stop) out = p.long ? Math.min(p.stop, b[1]) : Math.max(p.stop, b[1]); else if (p.long ? b[2] >= p.target : b[3] <= p.target) out = p.target;
      p.h++;
      if (out != null) { const g = up * (out / p.e - 1), r = g - 2 * fee - SPREAD - up * fund * p.h; const before = eq; eq += p.d * r; if (eq < before) lost += (before - eq) / before; tr.push({ r, why: p.why, g }); p = null; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
      continue; }
    const D = Math.floor(t / 86400_000); if (D !== day) { day = D; n = 0; lost = 0; } if (n >= 6 || lost >= 0.05) continue;
    let best: any = null;
    for (const c of C) { const i = I[c].get(t); if (i == null || i < 300 || H[c][i][0] - H[c][i - 300][0] > 330 * 3600_000) continue; const x = idea(H[c].slice(i - 300, i), 2 * F + SPREAD); if (x && (!best || x.target / x.stop > best.target / best.stop)) best = { ...x, c, i }; }
    if (best) { const e = H[best.c][best.i][1], up = best.long ? 1 : -1; p = { ...best, e, stop: e * (1 - up * best.stop), target: e * (1 + up * best.target), d: Math.min(eq * 0.02 / best.stop, eq * 0.5), h: 0 }; n++; t -= 3600_000; }
  }
  const win = tr.filter((x) => x.r > 0).length;
  console.log(name.padEnd(26), "result", (100 * (eq - 1)).toFixed(1) + "%", "worst fall", (100 * dd).toFixed(0) + "%", "trades", tr.length, "won", (100 * win / Math.max(1, tr.length)).toFixed(0) + "%", "avg before costs", (100 * avg(tr.map((x) => x.g))).toFixed(3) + "%", "after", (100 * avg(tr.map((x) => x.r))).toFixed(3) + "%", [...new Set(tr.map((x) => x.why))].map((w) => `${w}:${tr.filter((x) => x.why === w).length}@${(100 * avg(tr.filter((x) => x.why === w).map((x) => x.r))).toFixed(2)}%`).join(" "));
}
for (const [k, a, b] of [["2022", 5, 4], ["2023", 4, 3], ["2024", 3, 2], ["2025", 2, 1], ["last 12 months", 1, 0], ["all five years", 5, 0]] as const) sim(k, now - a * Y + 13 * 86400_000, now - b * Y, F, FUND);
sim("all, no costs at all", now - 5 * Y + 13 * 86400_000, now, 0, 0);
// Slow trend on futures, both ways, no leverage, daily bars.
const D1: Record<string, B[]> = {}; for (const c of C.slice(0, 2)) D1[c] = (await candles(c, 86400, Date.UTC(2017, 6, 1), now)).filter((b) => b.t + 86400_000 <= now);
function slow(c: string, mode: "long" | "short" | "both", from: number, to: number, lev = 1) { const b = D1[c]; let eq = 1, pos = 0, peak = 1, dd = 0, n = 0; for (let i = 101; i < b.length - 1; i++) { if (b[i].t < from || b[i].t >= to) continue; const a = avg(b.slice(i - 99, i + 1).map((x) => x.c)), x = b[i].c / a - 1; let w = pos; if (x > .03) w = 1; else if (x < -.03) w = -1; else if ((pos > 0 && x < -.03) || (pos < 0 && x > .03)) w = 0; if (mode === "long" && w < 0) w = 0; if (mode === "short" && w > 0) w = 0; if (w !== pos) { eq *= 1 - Math.abs(w - pos) * F * lev; n++; pos = w; } eq *= Math.max(0, 1 + lev * pos * (b[i + 1].c / b[i].c - 1) - lev * pos * FUND * 24); peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); } return `${(100 * (eq - 1)).toFixed(0)}% (fall ${(100 * dd).toFixed(0)}%, ${n} trades)`; }
for (const c of C.slice(0, 2)) for (const m of ["long", "short", "both"] as const) console.log("SLOW", c, m.padEnd(5), "2018-21", slow(c, m, Date.UTC(2018, 0, 1), Date.UTC(2022, 0, 1)), "| 2022-now", slow(c, m, Date.UTC(2022, 0, 1), now), "| 12 mo", slow(c, m, now - Y, now), "| 2x 2022-now", slow(c, m, Date.UTC(2022, 0, 1), now, 2));
