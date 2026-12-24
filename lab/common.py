import asyncio, aiohttp, math, time, random
K = "https://external-api.kalshi.com/trade-api/v2"
class Net:
    def __init__(s, rate): s.gap, s.next, s.bad, s.least = 1/rate, 0, 0, 1/rate
    async def get(s, x, url, params=None, raw=False, tries=7):
        for i in range(tries):
            now = time.time(); s.next = max(s.next, now) + s.gap
            await asyncio.sleep(max(0, s.next - now))
            try:
                async with x.get(url, params=params, timeout=aiohttp.ClientTimeout(total=90)) as r:
                    if r.status == 200:
                        s.gap = max(s.gap*.985, s.least); return await (r.read() if raw else r.json())
                    if r.status == 404: return None
                    if r.status == 429: s.gap = min(s.gap*1.15, 1)
            except Exception: pass
            await asyncio.sleep(1.5**i + random.random())
        s.bad += 1; return None
async def settled(net, x, series, lo, hi):
    out, cur = [], ""
    while True:
        p = {"series_ticker": series, "status": "settled", "min_close_ts": lo, "max_close_ts": hi, "limit": 1000}
        if cur: p["cursor"] = cur
        v = await net.get(x, f"{K}/markets", p)
        if not v: return out
        out += v["markets"]; cur = v.get("cursor") or ""
        if not cur: return out
def ts(s):
    import calendar, time as T
    a, _, b = s.rstrip("Z").partition(".")
    return calendar.timegm(T.strptime(a[:19], "%Y-%m-%dT%H:%M:%S")) + (float("0."+b) if b.isdigit() else 0)
def cdf(z): return .5*(1+math.erf(z/math.sqrt(2)))
def f(v):
    try: return float(v)
    except Exception: return None
def fee(p, n=1): return math.ceil(7*n*p*(1-p) - 1e-9)/100/n
def stats(r):
    n = len(r)
    if n < 2: return (n, 0, 0)
    m = sum(r)/n; sd = math.sqrt(sum((a-m)**2 for a in r)/(n-1))
    return n, m, (m/sd*math.sqrt(n) if sd else 0)
