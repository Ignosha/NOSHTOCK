import { computeSignal } from "../src/lib/quant/signals";
const UA = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36", accept: "application/json, text/html" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)); const DAY = 86400_000;
async function pool<T>(xs: T[], n: number, f: (x: T) => Promise<void>) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < xs.length) await f(xs[i++]).catch(() => undefined); })); }
async function text(u: string, tries = 4) { for (let k = 0; k < tries; k++) { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) }).catch(() => null); if (r?.ok) return r.text(); if (r?.status === 404) return null; await sleep(1500 * (k + 1)); } return null; }
const wiki = async (page: string) => { const h = (await text("https://en.wikipedia.org/wiki/" + page)) ?? ""; const t = h.slice(h.indexOf('id="constituents"')); return [...new Set([...t.matchAll(/(?:nasdaq\.com\/market-activity\/stocks\/|nyse\.com\/quote\/XNYS:|nasdaq\.com\/symbol\/)([A-Za-z.\-]+)"/g)].map((m) => m[1].toUpperCase().replace(".", "-")))]; };
const big = await wiki("List_of_S%26P_500_companies"), mid = await wiki("List_of_S%26P_400_companies"), small = await wiki("List_of_S%26P_600_companies");
console.log("lists", big.length, mid.length, small.length);
type S = { o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; v: Float64Array };
const raw = new Map<string, any>();
async function load(s: string) { const t = await text(`https://query1.finance.yahoo.com/v8/finance/chart/${s}?range=10y&interval=1d`); if (!t) return; const r = JSON.parse(t).chart.result?.[0]; if (r?.timestamp) raw.set(s, r); }
await load("SPY"); await pool([...new Set([...big, ...mid, ...small])], 6, load); console.log("loaded", raw.size);
const cal: number[] = raw.get("SPY").timestamp.map((t: number) => Math.floor(t * 1000 / DAY)); const at = new Map(cal.map((d, i) => [d, i])); const N = cal.length;
const D = new Map<string, S>();
for (const [s, r] of raw) { const q = r.indicators.quote[0], a = r.indicators.adjclose?.[0]?.adjclose ?? q.close; const x: S = { o: new Float64Array(N).fill(NaN), h: new Float64Array(N).fill(NaN), l: new Float64Array(N).fill(NaN), c: new Float64Array(N).fill(NaN), v: new Float64Array(N).fill(NaN) }; r.timestamp.forEach((t: number, k: number) => { const i = at.get(Math.floor(t * 1000 / DAY)); if (i == null || !(q.close[k] > 0)) return; const f = a[k] / q.close[k]; x.o[i] = q.open[k] * f; x.h[i] = q.high[k] * f; x.l[i] = q.low[k] * f; x.c[i] = a[k]; x.v[i] = q.volume[k] * q.close[k]; }); D.set(s, x); }
raw.clear();
const day = (i: number) => new Date(cal[i] * DAY).toISOString().slice(0, 10); console.log("days", N, day(0), day(N - 1));
const sma = (x: Float64Array, n: number, i: number) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += x[k]; return s / n; };
const adv = (s: S, i: number) => sma(s.v, 20, i); const spy = D.get("SPY")!;
const risk = (i: number) => i >= 200 && spy.c[i] > sma(spy.c, 200, i) && sma(spy.c, 50, i) > sma(spy.c, 200, i);
const rsi = (x: Float64Array, n: number, i: number) => { let u = 0, d = 0; for (let k = i - n + 1; k <= i; k++) { const z = x[k] - x[k - 1]; if (z > 0) u += z; else d -= z; } return u + d === 0 ? 50 : 100 * u / (u + d); };
const atr = (s: S, i: number) => { let a = 0; for (let k = i - 13; k <= i; k++) a += Math.max(s.h[k] - s.l[k], Math.abs(s.h[k] - s.c[k - 1]), Math.abs(s.l[k] - s.c[k - 1])); return a / 14; };
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length); const sd = (x: number[]) => { const m = mean(x); return Math.sqrt(mean(x.map((y) => (y - m) ** 2))); };
const cut = cal.findIndex((d) => d * DAY >= Date.UTC(2021, 6, 1)); const pct = (x: number, k = 2) => (100 * x).toFixed(k) + "%";
const G: Record<string, string[]> = { large: big.filter((s) => D.has(s)), "mid+small": [...mid, ...small].filter((s) => D.has(s)) };
// Portfolios: pick at a close, trade at the next open.
function port(name: string, names: string[], pick: (i: number) => string[], every: number, cost: number, filter = false) {
  const out: string[] = []; for (const [a, b] of [[260, cut], [cut, N - 1], [N - 253, N - 1]]) { let eq = 1, peak = 1, dd = 0, held: string[] = [], turn = 0; const rs: number[] = [];
    for (let i = a; i < b; i++) { let c = 0; if ((i - a) % every === 0) { const w = filter && !risk(i) ? [] : pick(i); const kept = w.filter((s) => held.includes(s)).length; const t = (w.length ? (w.length - kept) / w.length : 0) + (held.length ? (held.length - kept) / held.length : 0); c = t * cost; turn += t; held = w; }
      // next open to the open after it
      const g = held.map((s) => { const x = D.get(s)!; const r = i + 2 < N ? x.o[i + 2] / x.o[i + 1] - 1 : x.c[i + 1] / x.o[i + 1] - 1; return Number.isFinite(r) ? r : 0; }); const r = (g.length ? mean(g) : 0) - c; rs.push(r); eq *= 1 + r; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
    const y = rs.length / 252; out.push(`${pct(eq ** (1 / y) - 1, 1)}/yr fall ${pct(dd, 0)} sharpe ${(mean(rs) / (sd(rs) || 1) * Math.sqrt(252)).toFixed(2)}`); }
  console.log(name.padEnd(44), "| to Jun21:", out[0], "| since:", out[1], "| 12mo:", out[2]); }
port("Hold SPY", [], () => ["SPY"], 9999, 0);
for (const [g, names] of Object.entries(G)) { const cost = g === "large" ? .0005 : .0015; const ok = (s: string, i: number) => { const x = D.get(s)!; return Number.isFinite(x.c[i]) && Number.isFinite(x.c[i - 252]) && x.c[i] > 0 && adv(x, i) > 1e7; };
  port(g + ": hold them all", names, (i) => names.filter((s) => ok(s, i)), 21, cost);
  const mom = (i: number, n: number, look: number) => names.filter((s) => ok(s, i)).map((s) => ({ s, m: D.get(s)!.c[i] / D.get(s)!.c[i - look] - 1 })).sort((a, b) => b.m - a.m).slice(0, n).map((x) => x.s);
  for (const n of [10, 50]) port(`${g}: top ${n} by 6-month strength, monthly`, names, (i) => mom(i, n, 126), 21, cost);
  port(`${g}: same top 50 + SPY filter`, names, (i) => mom(i, 50, 126), 21, cost, true);
  port(`${g}: strong stocks on a dip, weekly`, names, (i) => mom(i, 100, 126).filter((s) => rsi(D.get(s)!.c, 3, i) < 20 && D.get(s)!.c[i] > sma(D.get(s)!.c, 50, i)).slice(0, 20), 5, cost);
  port(`${g}: dips + SPY filter`, names, (i) => mom(i, 100, 126).filter((s) => rsi(D.get(s)!.c, 3, i) < 20 && D.get(s)!.c[i] > sma(D.get(s)!.c, 50, i)).slice(0, 20), 5, cost, true); }
port("Hold SPY only while its trend is up", [], () => ["SPY"], 5, .0002, true);
// The app's own seven-factor score, large stocks, weekly.
{ const B = new Map(G.large.concat("SPY").map((s) => { const x = D.get(s)!; const b: any[] = []; for (let i = 0; i < N; i++) if (Number.isFinite(x.c[i])) b.push({ i, t: cal[i] * DAY, o: x.o[i], h: x.h[i], l: x.l[i], c: x.c[i], v: x.v[i] / x.c[i] }); return [s, b]; })); const memo = new Map<number, string[]>();
  const pick = (i: number) => { if (memo.has(i)) return memo.get(i)!; const slice = (s: string) => { const b = B.get(s)!; let e = b.length; while (e && b[e - 1].i > i) e--; return b.slice(Math.max(0, e - 300), e); }; const sp = slice("SPY"); const r = G.large.filter((s) => Number.isFinite(D.get(s)!.c[i])).map((s) => { const b = slice(s); return { s, c: b.length > 260 ? computeSignal(s, b, sp).composite ?? -999 : -999 }; }).filter((x) => x.c >= 25).sort((a, b) => b.c - a.c).slice(0, 10).map((x) => x.s); memo.set(i, r); return r; };
  port("large: top 10 by the app's 7-factor score", [], pick, 5, .0005); }
// Trades with and without a 1.5 ATR stop and a trailing stop after +1R.
for (const [g, names] of Object.entries(G)) { const cost = g === "large" ? .0005 : .0015; const res: Record<string, number[]> = { none: [], stop: [], bracket: [] };
  for (const s of names) { const x = D.get(s)!; for (let i = 260; i < N - 22; i += 5) { if (!Number.isFinite(x.c[i - 252]) || !(x.c[i] > sma(x.c, 200, i)) || x.c[i] / x.c[i - 126] < 1.2 || adv(x, i) < 1e7) continue; const e = x.o[i + 1], a = atr(x, i); if (!(a > 0) || !(e > 0)) continue; const R = 1.5 * a; const go = (m: string) => { let hi = e; for (let k = i + 1; k <= i + 21; k++) { const st = m === "none" ? -1 : m === "bracket" && hi >= e + R ? Math.max(e - R, hi - R) : e - R; if (x.l[k] <= st) return Math.min(st, x.o[k]) / e - 1 - 2 * cost; hi = Math.max(hi, x.h[k]); } return x.c[i + 21] / e - 1 - 2 * cost; }; for (const m of Object.keys(res)) { const r = go(m); if (Number.isFinite(r)) res[m].push(r); } } }
  for (const [m, r] of Object.entries(res)) console.log(`STOPS ${g} ${m.padEnd(8)} trades ${r.length} avg ${pct(mean(r))} won ${pct(r.filter((z) => z > 0).length / r.length, 0)} worst 1% ${pct([...r].sort((a, b) => a - b)[Math.floor(r.length / 100)], 1)} spread ${pct(sd(r), 1)}`); }
// Earnings drift, from Nasdaq's dated calendar.
const ev: { s: string; i: number; sur: number }[] = []; let okDays = 0;
await pool(cal.map((_, i) => i).filter((i) => i >= 260), 8, async (i) => { const t = await text(`https://api.nasdaq.com/api/calendar/earnings?date=${day(i)}`, 3); if (!t) return; const rows = JSON.parse(t).data?.rows ?? []; okDays++; for (const r of rows) { const s = String(r.symbol).replace(".", "-"); const sur = parseFloat(r.surprise); if (!D.has(s) || !Number.isFinite(sur)) continue; ev.push({ s, sur, i: r.time === "time-pre-market" ? i : i + 1 }); } });
console.log("earnings days", okDays, "events", ev.length, ev.slice(0, 2));
const isBig = new Set(G.large); const base = new Map<string, Float64Array>(); for (const [g, names] of Object.entries(G)) { const cum = new Float64Array(N).fill(1); for (let i = 1; i < N; i++) { const r = names.map((s) => D.get(s)!).map((x) => x.o[i] / x.o[i - 1] - 1).filter(Number.isFinite); cum[i] = cum[i - 1] * (1 + mean(r)); } base.set(g, cum); }
for (const g of Object.keys(G)) for (const [label, f] of [["beat 5%+, jumped 3%+", (e: any, r: number) => e.sur > 5 && r > .03], ["beat 5%+, jumped 8%+", (e: any, r: number) => e.sur > 5 && r > .08], ["beat 5%+, any reaction", (e: any, _r: number) => e.sur > 5], ["missed, fell 3%+", (e: any, r: number) => e.sur < 0 && r < -.03]] as const) { const line: string[] = []; for (const [n, a, b] of [["to Jun21", 260, cut], ["since", cut, N]] as const) for (const H of [5, 20, 60]) { const byMonth = new Map<number, number[]>(); const xs: number[] = []; for (const e of ev) { if (isBig.has(e.s) !== (g === "large") || e.i < a || e.i >= b || e.i + 1 + H >= N) continue; const x = D.get(e.s)!; const re = x.c[e.i] / x.c[e.i - 1] - 1; if (!Number.isFinite(re) || !f(e, re) || !(adv(x, e.i - 1) > 1e7)) continue; const r = x.o[e.i + 1 + H] / x.o[e.i + 1] - 1, m = base.get(g)![e.i + 1 + H] / base.get(g)![e.i + 1] - 1; if (!Number.isFinite(r)) continue; const z = r - m - 2 * (g === "large" ? .0005 : .0015); xs.push(z); const k = Math.floor(e.i / 21); byMonth.set(k, [...(byMonth.get(k) ?? []), z]); } const ms = [...byMonth.values()].map(mean); line.push(`${n} ${H}d ${pct(mean(xs))} (n${xs.length}, t${(mean(ms) / (sd(ms) / Math.sqrt(ms.length))).toFixed(1)})`); } console.log("DRIFT", g, label, "|", line.join(" | ")); }
