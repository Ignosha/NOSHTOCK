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

const avg = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const now = Date.now(), Y = 365 * 86400_000, F = 0.0012, FUND = 1e-5;
const C = ["BTC-USD"];
// Slow trend on futures, both ways, no leverage, daily bars.
const D1: Record<string, B[]> = {}; for (const c of C.slice(0, 2)) D1[c] = (await candles(c, 86400, Date.UTC(2017, 6, 1), now)).filter((b) => b.t + 86400_000 <= now);
function slow(c: string, mode: "long" | "short" | "both", from: number, to: number, lev = 1, N = 100) { const b = D1[c]; let eq = 1, pos = 0, peak = 1, dd = 0, n = 0; for (let i = 201; i < b.length - 1; i++) { if (b[i].t < from || b[i].t >= to) continue; const a = avg(b.slice(i - N + 1, i + 1).map((x) => x.c)), x = b[i].c / a - 1; let w = pos; if (x > .03) w = 1; else if (x < -.03) w = -1; else if ((pos > 0 && x < -.03) || (pos < 0 && x > .03)) w = 0; if (mode === "long" && w < 0) w = 0; if (mode === "short" && w > 0) w = 0; if (w !== pos) { eq *= 1 - Math.abs(w - pos) * F * lev; n++; pos = w; } eq *= Math.max(0, 1 + lev * pos * (b[i + 1].c / b[i].c - 1) - lev * pos * FUND * 24); peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); } return `${(100 * (eq - 1)).toFixed(0)}% (fall ${(100 * dd).toFixed(0)}%, ${n} trades)`; }

for (const N of [50, 75, 100, 125, 150, 200]) for (const m of ["short", "both"] as const) console.log("SLOW", N, m.padEnd(5), "| 2018-21", slow("BTC-USD", m, Date.UTC(2018, 1, 1), Date.UTC(2022, 0, 1), 1, N), "| 2022-now", slow("BTC-USD", m, Date.UTC(2022, 0, 1), now, 1, N), "| 12 mo", slow("BTC-USD", m, now - Y, now, 1, N), "| HALF 2018-21", slow("BTC-USD", m, Date.UTC(2018, 1, 1), Date.UTC(2022, 0, 1), .5, N), "2022-now", slow("BTC-USD", m, Date.UTC(2022, 0, 1), now, .5, N), "12mo", slow("BTC-USD", m, now - Y, now, .5, N));
