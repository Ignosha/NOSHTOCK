# Does Polymarket's price for the same 15 minutes know something Kalshi's does not?
import asyncio, aiohttp, pickle, glob, json, math, collections
from common import *
rows = [r for g in glob.glob("/tmp/rows/**/*.pkl", recursive=True) for r in pickle.load(open(g, "rb"))]
end = max(r[2] for r in rows); rows = [r for r in rows if r[2] > end - 14*86400]; print("Kalshi trades", len(rows))
win = {}
for r in rows: win.setdefault((r[0], int(round((r[2]+r[3])/900)*900)), []).append(r)
print("windows", len(win))
hist = {}; why = collections.Counter()
async def main():
    sem = asyncio.Semaphore(5)
    async with aiohttp.ClientSession(headers={"User-Agent": "Mozilla/5.0"}) as x:
        async def get(u, p):
            for k in range(5):
                try:
                    async with x.get(u, params=p, timeout=aiohttp.ClientTimeout(total=20)) as r:
                        if r.status == 200: return await r.json()
                        why[r.status] += 1
                        if why[r.status] == 1: print(u, r.status, (await r.text())[:300], flush=True)
                        if r.status not in (429, 500, 502, 503): return None
                except Exception as e: why[type(e).__name__] += 1
                await asyncio.sleep(1.5*2**k)
        async def one(k):
            async with sem:
                c, close = k; e = await get("https://gamma-api.polymarket.com/events", {"slug": f"{c.lower()}-updown-15m-{close-900}"})
                if not e: why["no event"] += 1; return
                m = e[0]["markets"][0]; ids = json.loads(m["clobTokenIds"]); names = json.loads(m["outcomes"])
                up = ids[names.index("Up")] if "Up" in names else ids[0]
                h = await get("https://data-api.polymarket.com/v2/prices-history", {"token_id": up, "start": close-960, "end": close, "bucket_seconds": 60})
                if len(hist) == 0 and h: print(str(h)[:500], flush=True)
                if h and h.get("data"): hist[k] = [(int(a["timestamp"]), float(a["price"])) for a in h["data"]]
                else: why["no prices"] += 1
        ks = list(win)
        for i in range(0, len(ks), 400): await asyncio.gather(*[one(k) for k in ks[i:i+400]]); print(i, len(hist), dict(why), flush=True)
asyncio.run(main())
def show(name, v):
    if len(v) < 40: print(f"  {name}: only {len(v)}"); return
    g = {}
    for w, x, ok, c in v: g.setdefault(w, []).append(x)
    s = [sum(a) for a in g.values()]; n = len(s); m = sum(s)/n; sd = math.sqrt(sum((a-m)**2 for a in s)/(n-1)); r = [a[1] for a in v]; mid = sorted(a[0] for a in v)[len(v)//2]
    h1, h2 = [a[1] for a in v if a[0] < mid], [a[1] for a in v if a[0] >= mid]
    print(f"  {name}: n={len(v)} won {sum(a[2] for a in v)/len(v):.2f} cost {sum(a[3] for a in v)/len(v):.2f} ret {100*sum(r)/len(r):+.1f}% t {m/sd*math.sqrt(n):+.1f} | halves {100*sum(h1)/max(1,len(h1)):+.1f}% {100*sum(h2)/max(1,len(h2)):+.1f}%")
SN = (790, 700, 600, 500, 420, 150, 70); err = {}
for a in SN:
    first = {}
    for k, rs in win.items():
        if k not in hist: continue
        for r in sorted(rs, key=lambda r: r[2]):
            if not a <= r[3] < a+21: continue
            old = [p for t, p in hist[k] if t <= r[2]-3 and t > r[2]-75]
            if not old: continue
            q = old[-1] if r[4] else 1-old[-1]
            first.setdefault((k, r[4]), (k[1]//900, q, r[5], r[7]))
    if not first: print(a, "nothing"); continue
    v = list(first.values()); print(f"{a}s left: {len(v)} pairs | Polymarket's miss {sum((q-w)**2 for _, q, c, w in v)/len(v):.4f} | Kalshi's miss {sum((c-w)**2 for _, q, c, w in v)/len(v):.4f} | typical gap {sorted(abs(q-c) for _, q, c, w in v)[len(v)//2]:.3f}")
    for e in (.02, .05, .10): show(f"buy Kalshi when Polymarket says {int(100*e)}+ cents more", [(k, w/(c+fee(c, 1))-1, w, c+fee(c, 1)) for k, q, c, w in v if .03 < c < .97 and q-c-fee(c, 1) >= e])
