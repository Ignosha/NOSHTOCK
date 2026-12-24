# Were the crypto contracts really mispriced? Uses the exchange's own trade tape.
import asyncio, aiohttp, io, zipfile, sys, time, math, pickle, glob
from datetime import datetime, timedelta, timezone
import numpy as np
from common import *
DAYS = 14
end = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=1+int(__import__("os").environ.get("BACK","0")))
start = end - timedelta(days=DAYS)
S0 = int(start.timestamp()); N = DAYS*86400
async def klines(x, net, coin):
    px = np.full((N, 4), np.nan)
    async def day(i):
        d = (start + timedelta(days=i)).strftime("%Y-%m-%d"); sy = coin + "USDT"
        b = await net.get(x, f"https://data.binance.vision/data/spot/daily/klines/{sy}/1s/{sy}-1s-{d}.zip", raw=True)
        if not b: print("no prices", coin, d); return
        z = zipfile.ZipFile(io.BytesIO(b)); a = np.genfromtxt(z.open(z.namelist()[0]), delimiter=",", usecols=(0, 1, 2, 3, 4))
        t = a[:, 0]; t = (t/1e6 if t[0] > 1e14 else t/1e3).astype(int) - S0; ok = (t >= 0) & (t < N)
        px[t[ok]] = a[ok, 1:]
    await asyncio.gather(*[day(i) for i in range(DAYS)])
    c = px[:, 3]; idx = np.where(np.isnan(c), 0, np.arange(N)); np.maximum.accumulate(idx, out=idx)
    return px[idx]
async def main():
    pub, net = Net(6), Net(9)
    async with aiohttp.ClientSession() as x:
        rows = []
        coin, part, parts = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
        for coin in [coin]:
            px = await klines(x, pub, coin); C = px[:, 3]
            ms = await settled(net, x, f"KX{coin}15M", S0, S0 + N)
            ms = sorted(ms, key=lambda m: m["close_time"]); ms = ms[len(ms)*part//parts:len(ms)*(part+1)//parts]
            print(coin, part, "markets", len(ms), "prices", int(np.isfinite(C).sum()), flush=True)
            full = []
            async def one(m):
                close = int(ts(m["close_time"])); op = close - 900; i = op - S0
                k = f(m.get("floor_strike"))
                if m["result"] not in ("yes", "no") or not k or i < 1900 or close - S0 >= N: return
                won = m["result"] == "yes"
                base = np.nanmean(C[i-60:i])
                if not np.isfinite(base): return
                # Fixed moments, chosen before looking: reading backwards from the end would
                # reach the early minutes only in contracts nobody was still trading.
                tr = []
                for left in (790, 700, 600, 500, 420, 150, 70):
                    v = await net.get(x, f"{K}/markets/trades", {"ticker": m["ticker"], "min_ts": close-left-20, "max_ts": close-left, "limit": 1000})
                    if v: full.append(len(v["trades"]) >= 1000); tr += v["trades"]
                best, seen = {}, {}
                for t in tr:
                    at = ts(t["created_time"]); left = close - at
                    side = t.get("taker_side") or t.get("taker_outcome_side"); yp = f(t.get("yes_price_dollars"))
                    if yp is None and f(t.get("yes_price")) is not None: yp = f(t["yes_price"])/100
                    n = f(t.get("count_fp")) or f(t.get("count")) or 0
                    if side not in ("yes", "no") or yp is None or n < 1: continue
                    if not 45 <= left < 840: continue
                    pr = yp if side == "yes" else 1-yp; q = (int(at), side)
                    if q not in best or pr > best[q][0]: best[q] = (pr, at, n)     # the worst price paid that second
                for (sec, side), (pr, at, n) in best.items():
                    if sec not in seen:
                        j = sec - S0 - 2          # what we knew two seconds earlier
                        bars = px[j-1800:j].reshape(30, 60, 4)
                        o, h, l, c = bars[:, 0, 0], bars[:, :, 1].max(1), bars[:, :, 2].min(1), bars[:, -1, 3]
                        var = max(np.mean(.5*np.log(h/l)**2 - (2*math.log(2)-1)*np.log(c/o)**2)/60, 1e-9)
                        secs = close - sec + 2
                        seen[sec] = cdf(math.log(C[j]/base)/math.sqrt(var*max(secs-40, 5) + 3e-4**2))
                    yes = side == "yes"; py = seen[sec]
                    rows.append((coin, m["ticker"], at, close-at, yes, pr, py if yes else 1-py, won == yes, n))
            for b in range(0, len(ms), 60):
                await asyncio.gather(*[one(m) for m in ms[b:b+60]])
                print("  ", coin, b, len(rows), "failed", net.bad, "cut short", sum(full), "of", len(full), "gap", round(net.gap, 3), flush=True)
                pickle.dump(rows, open(f"/tmp/rows-{coin}-{part}.pkl", "wb"))
def report():
    rows = [r for g in glob.glob("/tmp/rows/**/*.pkl", recursive=True) for r in pickle.load(open(g, "rb"))]
    rows.sort(key=lambda r: r[2]); mid = S0 + N/2
    print("\ntrades", len(rows), "markets", len({r[1] for r in rows}))
    print("\nWhat takers earned per $1, one vote per market, by price paid (after fee); makers earn about the opposite")
    for lo, hi in [(0, .05), (.05, .15), (.15, .3), (.3, .5), (.5, .7), (.7, .85), (.85, .95), (.95, 1)]:
        for a, b in [(45, 60), (60, 180), (180, 420), (420, 840)]:
            g = {}
            for r in rows:
                if lo <= r[5] < hi and a <= r[3] < b: g.setdefault((r[1], r[4]), []).append(r[7]-r[5]-fee(r[5], 3))
            q = [sum(v)/len(v) for v in g.values()]; n, m, t = stats(q)
            if n > 30: print(f"  {lo:.2f}-{hi:.2f} {a}-{b}s n={n} avg {100*m:+.1f}c t={t:+.1f}")
    print("\nResting orders: post the other side of what takers bought. return per $1, no fee")
    for lo, hi in [(.02, .15), (.15, .3), (.3, .5), (.5, .7), (.7, .85), (.85, .95), (.95, .985)]:
        for a, b in [(60, 180), (180, 420), (420, 840)]:
            for mn in (None, 0, .05, .1):
                g = {}
                for r in rows:
                    c = 1 - r[5]
                    if lo <= c < hi and a <= r[3] < b and (mn is None or (1-r[6]) - c >= mn): g.setdefault(r[1], (r[2], (0 if r[7] else 1)/c - 1))
                n, m, t = stats([v[1] for v in g.values()])
                if n > 60: print(f"  cost {lo:.2f}-{hi:.2f} {a}-{b}s {'any' if mn is None else f'model edge>={mn}'}: n={n} ret {100*m:+.1f}% t={t:+.1f} | halves {100*stats([v[1] for v in g.values() if v[0] < mid])[1]:+.1f}% / {100*stats([v[1] for v in g.values() if v[0] >= mid])[1]:+.1f}%")
    print("\nIs the model's chance right? (60-180s)")
    for lo in [.5, .6, .7, .8, .88, .95]:
        hi = {.5: .6, .6: .7, .7: .8, .8: .88, .88: .95, .95: 1.01}[lo]
        g = {}
        for r in rows:
            if 60 <= r[3] < 180 and lo <= r[6] < hi: g.setdefault((r[1], r[4]), (r[7], r[6], r[5]))
        if g: print(f"  says {lo:.2f}-{hi:.2f}: n={len(g)} won {sum(v[0] for v in g.values())/len(g):.3f}, model {sum(v[1] for v in g.values())/len(g):.3f}, price {sum(v[2] for v in g.values())/len(g):.3f}")
    print("\nThe rule, first qualifying trade per market. return per $1 staked")
    res = []
    for a, b in [(60, 180), (180, 420), (420, 840)]:
        for mp in [.55, .7, .8, .88, .95]:
            for cap in [.75, .9, .97]:
                for e in [.02, .05, .10, .15, .25]:
                    seen, out = set(), []
                    for r in rows:
                        if a <= r[3] < b and r[1] not in seen and r[6] >= mp and .02 <= r[5] <= cap:
                            c = r[5] + fee(r[5], max(1, int(1.5/r[5])))
                            if r[6] - c >= e: seen.add(r[1]); out.append((r[2], r[7]/c - 1, r[7], c))
                    if len(out) >= 25:
                        n, m, t = stats([o[1] for o in out]); h1 = stats([o[1] for o in out if o[0] < mid]); h2 = stats([o[1] for o in out if o[0] >= mid])
                        res.append((t, f"{a}-{b}s p>={mp} ask<={cap} edge>={e}: n={n} ({n/DAYS:.1f}/day) won {sum(o[2] for o in out)/n:.2f} cost {sum(o[3] for o in out)/n:.2f} ret {100*m:+.1f}% t={t:+.2f} | first half {100*h1[1]:+.1f}% (n={h1[0]}) second {100*h2[1]:+.1f}% (n={h2[0]})"))
    print("LIVE RULE:", [s for _, s in res if s.startswith("60-180s p>=0.88 ask<=0.75 edge>=0.1:")])
    res.sort(key=lambda r: -r[0])
    print("tried", len(res)); print("best:"); [print("  ", s) for _, s in res[:18]]; print("worst:"); [print("  ", s) for _, s in res[-6:]]
report() if sys.argv[1] == "report" else asyncio.run(main())
