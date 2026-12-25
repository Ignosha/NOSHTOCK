# Inflation reports: Cleveland Fed's free estimate the day before against Kalshi's prices the day before.
import asyncio, aiohttp, json, math, re, collections
from datetime import datetime, timedelta
from common import *
CF = "https://www.clevelandfed.org/-/media/files/webcharts/inflationnowcasting/nowcast_"
SER = {"KXCPI": ("month", "CPI Inflation"), "KXCPICORE": ("month", "Core CPI Inflation"), "KXCPIYOY": ("year", "CPI Inflation"), "KXCPICOREYOY": ("year", "Core CPI Inflation"), "CPI": ("month", "CPI Inflation"), "CPICORE": ("month", "Core CPI Inflation"), "CPIYOY": ("year", "CPI Inflation"), "CPICOREYOY": ("year", "Core CPI Inflation")}
GEN = ["KXFED", "KXFEDDECISION", "KXPAYROLLS", "KXU3", "KXJOBLESSCLAIMS", "KXGDP", "KXPCECORE", "KXAAAGASW", "KXAAAGASM", "KXRETAIL", "KXPPI", "KXADP"]
MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
async def main():
    net = Net(8)
    async with aiohttp.ClientSession(headers={"User-Agent": "Mozilla/5.0"}) as x:
        now = {}
        for k in ("month", "year"):
            async with x.get(CF+k+".json", timeout=aiohttp.ClientTimeout(total=60)) as r:
                print("nowcast", k, r.status, r.headers.get("content-type")); t = await r.text()
            try: v = json.loads(t)
            except Exception: print(t[:300]); continue
            print(type(v).__name__, len(v), str(v[0] if isinstance(v, list) else v)[:700]); now[k] = v
        async def markets(s):
            out = []
            for path in ("markets", "historical/markets"):
                cur = ""
                while True:
                    p = {"series_ticker": s, "limit": 1000}
                    if path == "markets": p["status"] = "settled"
                    if cur: p["cursor"] = cur
                    v = await net.get(x, f"{K}/{path}", p, tries=3)
                    if not v: break
                    out += [(path != "markets", m) for m in v.get("markets", [])]; cur = v.get("cursor") or ""
                    if not cur: break
            seen = {}
            for h, m in out: seen.setdefault(m["ticker"], (h, m))
            return list(seen.values())
        async def before(s, h, m, hours):
            c = int(ts(m["close_time"])); at = c - hours*3600
            u = f"{K}/historical/markets/{m['ticker']}/candlesticks" if h else f"{K}/series/{s}/markets/{m['ticker']}/candlesticks"
            v = await net.get(x, u, {"start_ts": at-86400, "end_ts": at, "period_interval": 60}, tries=3)
            best = None
            for q in (v or {}).get("candlesticks") or []:
                g = lambda k: f((q.get(k) or {}).get("close_dollars")) or f((q.get(k) or {}).get("close"))
                b, a = g("yes_bid"), g("yes_ask")
                if b is None or a is None: continue
                if a > 1.001: a, b = a/100, b/100
                if 0 <= b < a <= 1: best = (b, a)
            return best
        allrows = []
        for s in list(SER)+GEN:
            ms = [(h, m) for h, m in await markets(s) if m.get("result") in ("yes", "no")]
            qs = await asyncio.gather(*[before(s, h, m, 14) for h, m in ms])
            rows = [(s, m, q) for (h, m), q in zip(ms, qs) if q and q[1] < 1 and q[0] > 0]
            print(s, "markets", len(ms), "events", len({m["event_ticker"] for _, m in ms}), "priced", len(rows), "e.g.", [(m["ticker"], m.get("strike_type"), m.get("floor_strike"), m.get("cap_strike"), m.get("expiration_value"), m["close_time"]) for _, m in ms[:2]], flush=True)
            allrows += rows
        import pickle; pickle.dump((now, allrows), open("/tmp/econ.pkl", "wb"))
        for name, pick in (("all news, 14 hours before", lambda s: True), ("inflation only", lambda s: s in SER)):
            for lo, hi in ((.03, .1), (.1, .3), (.3, .5), (.5, .7), (.7, .85), (.85, .93), (.93, .98)):
                g = {}; n = 0
                for s, m, (b, a) in allrows:
                    if not pick(s): continue
                    for c, won in ((a, m["result"] == "yes"), (1-b, m["result"] == "no")):
                        if lo <= c < hi: g.setdefault(m["event_ticker"], []).append(won/(c+fee(c, 10))-1); n += 1
                r = [sum(v)/len(v) for v in g.values()]; z = stats(r); print(f"  {name}: buy at {int(lo*100)}-{int(hi*100)}: {n} bets, {z[0]} reports, {100*z[1]:+.1f}% t {z[2]:+.1f}")
asyncio.run(main())
