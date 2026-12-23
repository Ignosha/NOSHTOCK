import { computeSignal } from "../src/lib/quant/signals";
import { atr } from "../src/lib/quant/indicators";
import { exitReason, breakoutExit } from "../src/lib/quant/exits";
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
const sma = (x: number[], n: number, i: number) => { if (i + 1 < n) return null; let s = 0; for (let k = i - n + 1; k <= i; k++) s += x[k]; return s / n; };
const COINS = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "LINK-USD", "AVAX-USD", "ADA-USD", "LTC-USD", "BCH-USD"];
const now = Date.now(); const D = 86400_000;
const data: Record<string, B[]> = {};
for (const c of COINS) { data[c] = (await candles(c, 86400, Date.UTC(2016, 0, 1), now)).filter((b) => b.t + D <= now); console.log(c, data[c].length, data[c][0] && new Date(data[c][0].t).toISOString().slice(0, 10)); }
const days = data["BTC-USD"].map((b) => b.t);
const ix: Record<string, Map<number, number>> = Object.fromEntries(COINS.map((c) => [c, new Map(data[c].map((b, i) => [b.t, i]))]));
const cls: Record<string, number[]> = Object.fromEntries(COINS.map((c) => [c, data[c].map((b) => b.c)]));
// A strategy sees day t's close and names target weights; trades fill at the next open.
type W = Record<string, number>;
type S = (t: number, held: W, d: number) => W | null; // null = no change
function run(name: string, mk: () => S, from: number, to: number, fee = FEE) {
  const s = mk(); let cash = 1; const u: W = {}; let peak = 1, mdd = 0, trades = 0; const eq: number[] = []; let inv = 0;
  const px = (c: string, t: number, k: "o" | "c") => { const i = ix[c].get(t); return i == null ? null : data[c][i][k]; };
  const ds = days.filter((t) => t >= from && t < to);
  for (let d = 0; d < ds.length - 1; d++) {
    const t = ds[d], n = ds[d + 1];
    const val = (day: number, k: "o" | "c") => cash + Object.entries(u).reduce((a, [c, q]) => a + q * (px(c, day, k) ?? px(c, t, "c") ?? 0), 0);
    const total = val(t, "c"); const held: W = {}; for (const [c, q] of Object.entries(u)) if (q > 0) held[c] = q * (px(c, t, "c") ?? 0) / total;
    const want = s(t, held, d);
    if (want) {
      const E = val(n, "o");
      for (const c of Object.keys(u)) if (u[c] > 0 && !(want[c] > 0)) { const p = px(c, n, "o"); if (p) { cash += u[c] * p * (1 - fee); u[c] = 0; trades++; } }
      for (const [c, w] of Object.entries(want)) if (w > 0 && !(u[c] > 0)) { const p = px(c, n, "o"); if (p) { const sp = Math.min(cash, E * w); if (sp > 0) { u[c] = sp * (1 - fee) / p; cash -= sp; trades++; } } }
    }
    const e = val(n, "c"); eq.push(e); peak = Math.max(peak, e); mdd = Math.min(mdd, e / peak - 1); if (e - cash > 1e-9) inv++;
  }
  const r = eq.slice(1).map((e, i) => e / eq[i] - 1); const m = r.reduce((a, b) => a + b, 0) / r.length; const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length);
  const y = eq.length / 365;
  console.log(`${name.padEnd(34)} total ${(100 * (eq.at(-1)! - 1)).toFixed(0).padStart(7)}%  /yr ${(100 * (eq.at(-1)! ** (1 / y) - 1)).toFixed(1).padStart(6)}%  maxDD ${(100 * mdd).toFixed(0).padStart(4)}%  sharpe ${(sd ? m / sd * Math.sqrt(365) : 0).toFixed(2).padStart(5)}  trades/yr ${(trades / y).toFixed(1).padStart(5)}  in ${(100 * inv / eq.length).toFixed(0)}%`);
}
const at = (c: string, t: number) => ix[c].get(t);
const ret = (c: string, i: number, n: number) => (i >= n ? cls[c][i] / cls[c][i - n] - 1 : null);
const above = (c: string, i: number, n: number) => { const a = sma(cls[c], n, i); return a == null ? null : cls[c][i] > a; };
const hold = (w: W) => () => ((_t, held) => (Object.keys(held).length ? null : w)) as S;
const smaRule = (c: string, n: number, band = 0) => () => ((t, held) => { const i = at(c, t); if (i == null) return null; const a = sma(cls[c], n, i); if (a == null) return null; const x = cls[c][i] / a - 1; if (held[c]) return x < -band ? {} : null; return x > band ? { [c]: 1 } : null; }) as S;
const donch = (cs: string[], up: number, dn: number) => () => ((t, held) => { const w: W = {}; for (const c of cs) { const i = at(c, t); if (i == null || i <= up) continue; const p = cls[c][i]; if (held[c]) { if (p > Math.min(...cls[c].slice(i - dn, i))) w[c] = 1 / cs.length; } else if (p >= Math.max(...cls[c].slice(i - up, i))) w[c] = 1 / cs.length; } return w; }) as S;
// Rotation: own the strongest coins; leave only when a coin loses its own trend or falls out of the top `keep`.
const rot = (cs: string[], look: number, trend: number, top: number, keep: number, every: number, btcGate: boolean) => () => ((t, held, d) => {
  const b = at("BTC-USD", t)!; const risk = !btcGate || above("BTC-USD", b, trend) === true;
  const rows = cs.map((c) => ({ c, i: at(c, t) })).filter((x) => x.i != null).map((x) => ({ c: x.c, r: ret(x.c, x.i!, look), up: above(x.c, x.i!, trend) })).filter((x) => x.r != null && x.up != null).sort((a, z) => z.r! - a.r!);
  const ok = rows.filter((x) => x.up && x.r! > 0);
  const keepers = Object.keys(held).filter((c) => rows.find((x) => x.c === c)?.up && risk && (d % every !== 0 || ok.findIndex((x) => x.c === c) < keep && ok.some((x) => x.c === c)));
  const w: W = {}; for (const c of keepers) w[c] = 1 / top;
  if (risk && d % every === 0) for (const x of ok) if (Object.keys(w).length < top && !w[x.c]) w[x.c] = 1 / top;
  return w;
}) as S;
// What the app does today: the top coin by the seven-factor score, then ATR stop, trail, target or AVOID.
const app = (cs: string[]) => () => { let cost = 0, high = 0; const P = { stopAtr: 2, targetAtr: 4, trailAtr: 3, newsGuard: true }; const cache = new Map<string, any>();
  const sig = (c: string, i: number) => { const k = c + i; if (!cache.has(k)) cache.set(k, computeSignal(c, data[c].slice(Math.max(0, i - 730), i + 1) as any)); return cache.get(k); };
  return ((t, held) => { const h = Object.keys(held)[0];
    if (h) { const i = at(h, t); if (i == null) return null; const p = cls[h][i]; if (!cost) cost = data[h][i].o; high = Math.max(high, p, cost); const s = sig(h, i); const why = exitReason({ sleeve: "active", price: p, prevClose: cls[h][i - 1], avgCost: cost, atr: atr(data[h].slice(Math.max(0, i - 60), i + 1) as any, 14)!, high, stance: s.stance, composite: s.composite, policy: P }); if (why) { cost = 0; high = 0; return {}; } return null; }
    cost = 0; high = 0; const best = cs.map((c) => ({ c, i: at(c, t) })).filter((x) => x.i != null && x.i! > 60).map((x) => ({ c: x.c, s: sig(x.c, x.i!).composite ?? -999 })).filter((x) => x.s >= 25).sort((a, b) => b.s - a.s)[0]; return best ? { [best.c]: 1 } : null; }) as S; };
const four = COINS.slice(0, 4);
const list: [string, () => S][] = [
  ["Hold BTC", hold({ "BTC-USD": 1 })], ["Hold BTC+ETH", hold({ "BTC-USD": .5, "ETH-USD": .5 })],
  ["App today: score, 4 coins", app(four)], ["App today: score, 10 coins", app(COINS)],
  ["BTC over 50-day", smaRule("BTC-USD", 50)], ["BTC over 50-day, 3% band", smaRule("BTC-USD", 50, .03)], ["BTC over 100-day, 3% band", smaRule("BTC-USD", 100, .03)], ["BTC over 200-day, 3% band", smaRule("BTC-USD", 200, .03)],
  ["ETH over 50-day, 3% band", smaRule("ETH-USD", 50, .03)],
  ["Breakout 20/10 BTC", donch(["BTC-USD"], 20, 10)], ["Breakout 55/20 BTC", donch(["BTC-USD"], 55, 20)], ["Breakout 55/20 BTC+ETH", donch(["BTC-USD", "ETH-USD"], 55, 20)], ["Breakout 55/20 4 coins", donch(four, 55, 20)], ["Breakout 20/10 4 coins", donch(four, 20, 10)],
  ["Rotate 4: 28d top1 wk btc50", rot(four, 28, 50, 1, 2, 7, true)], ["Rotate 10: 28d top1 wk btc50", rot(COINS, 28, 50, 1, 3, 7, true)], ["Rotate 10: 28d top2 wk btc50", rot(COINS, 28, 50, 2, 4, 7, true)], ["Rotate 10: 28d top3 wk btc50", rot(COINS, 28, 50, 3, 5, 7, true)], ["Rotate 4: 28d top2 wk btc50", rot(four, 28, 50, 2, 3, 7, true)], ["Rotate 10: 90d top2 wk btc100", rot(COINS, 90, 100, 2, 4, 7, true)],
];
const P1 = Date.UTC(2018, 0, 1), P2 = Date.UTC(2022, 0, 1);
for (const [n, a, b] of [["EARLY 2018-2021", P1, P2], ["LATER 2022-now (unseen)", P2, now], ["LAST 12 MONTHS", now - 365 * D, now]] as const) { console.log("\n== " + n); for (const [k, s] of list) run(k, s, a, b); }
console.log("\n== NOW"); for (const c of COINS) { const i = data[c].length - 1; const s = computeSignal(c, data[c].slice(-731) as any); console.log(c, "close", cls[c][i], "score", s.composite, s.stance, "50d", above(c, i, 50), "100d", above(c, i, 100), "200d", above(c, i, 200), "28d", (100 * ret(c, i, 28)!).toFixed(1) + "%", "55-high", cls[c][i] >= Math.max(...cls[c].slice(i - 55, i)), "atr%", (100 * s.atr! / cls[c][i]).toFixed(1)); }
// The five-minute breakout, without the order-book part (no free history of it).
console.log("\n== FIVE-MINUTE BREAKOUT, last 12 months, net of fees");
const st = (x: number[]) => { const m = x.reduce((a, b) => a + b, 0) / x.length; return [m, Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / x.length)]; };
for (const c of ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "AVAX-USD"]) {
  const b = await candles(c, 300, now - 365 * D, now); const res: number[] = [];
  for (let i = 60; i < b.length - 2; i++) {
    const vol = b.slice(i - 36, i).map((x) => x.v); const [m, sd] = st(vol); if (!(sd > 0) || (b[i].v - m) / sd < 3) continue;
    const width = (k: number) => { const [a, s] = st(b.slice(k - 20, k).map((x) => x.c)); return [a + 2 * s, s / a]; };
    const [up, w0] = width(i); if (b[i].c <= up) continue; const ws = Array.from({ length: 29 }, (_, k) => width(i - k)[1]).sort((x, y) => x - y); if (w0 > ws[14] * 1.0001) continue;
    let a5 = 0; for (let k = i - 14; k < i; k++) a5 += Math.max(b[k].h - b[k].l, Math.abs(b[k].h - b[k - 1].c), Math.abs(b[k].l - b[k - 1].c)); a5 /= 14;
    const cost = b[i + 1].o; let high = cost, left = 1, got = 0, j = i + 1, took = false;
    for (; j < b.length - 1 && left > 0; j++) { high = Math.max(high, b[j].c); const x = breakoutExit({ price: b[j].c, avgCost: cost, high, atr5: a5, took }); if (x) { const q = x.sell === "half" ? left / 2 : left; got += q * b[j + 1].o * (1 - FEE); left -= q; took = true; } }
    got += left * b[j].c * (1 - FEE); res.push(got / (cost * (1 + FEE)) - 1); i = j;
  }
  const g = res.map((x) => (1 + x) * (1 + FEE) / (1 - FEE) - 1);
  console.log(c, b.length, "bars", res.length, "trades, average before fees", (100 * st(g)[0]).toFixed(2) + "%", "after", (100 * st(res)[0]).toFixed(2) + "%", "wins", res.filter((x) => x > 0).length);
}
