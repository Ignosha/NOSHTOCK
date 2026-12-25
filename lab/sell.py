# Is a winning position worth more sold or held? Sold = the bid less the fee, held = what it paid in the end.
import asyncio, aiohttp, pickle, glob, time, math
from datetime import datetime, date
from zoneinfo import ZoneInfo
from common import *
def show(name, v):
    g = {}
    for w, x in v: g.setdefault(w, []).append(x)
    s = [sum(a) for a in g.values()]; n = len(s)
    if n < 20: print(f"  {name}: only {n} events"); return
    m = sum(s)/n; sd = math.sqrt(sum((a-m)**2 for a in s)/(n-1)); print(f"  {name}: {len(v)} chances, {n} events, selling is worth {100*sum(x for _, x in v)/len(v):+.2f} cents more a contract, t {m/sd*math.sqrt(n) if sd else 0:+.1f}")
BANDS = ((.5, .7), (.7, .8), (.8, .9), (.9, .95), (.95, .98), (.98, 1))
rows = [r for g in glob.glob("/tmp/rows/**/*.pkl", recursive=True) for r in pickle.load(open(g, "rb"))]
print("Crypto trades", len(rows))
for lo, hi in BANDS:
    # a taker who bought this side at c paid someone who sold the other side at 1-c
    seen = {}
    for r in rows:
        p = 1-r[5]
        if lo <= p < hi: seen.setdefault((r[1], r[4]), (round((r[2]+r[3])/900), p-fee(p, 10)-(not r[7])))
    show(f"crypto, bid {int(lo*100)}-{int(hi*100)}", list(seen.values()))
CITY = {"KXHIGHNY": "America/New_York", "KXHIGHMIA": "America/New_York", "KXHIGHCHI": "America/Chicago", "KXHIGHAUS": "America/Chicago", "KXHIGHLAX": "America/Los_Angeles", "KXHIGHDEN": "America/Denver", "KXHIGHPHIL": "America/New_York"}
MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
async def main():
    net = Net(9); out = []
    async with aiohttp.ClientSession() as x:
        for s, tz in CITY.items():
            z = ZoneInfo(tz); ms = await settled(net, x, s, int(time.time())-90*86400, int(time.time())-86400)
            async def one(m):
                e = m["event_ticker"].split("-")[1]; day = f"20{e[:2]}-{MON.index(e[2:5])+1:02d}-{e[5:7]}"
                if m["result"] not in ("yes", "no"): return
                mid = datetime.fromisoformat(day).replace(tzinfo=z); a0 = int(mid.timestamp())
                v = await net.get(x, f"{K}/series/{s}/markets/{m['ticker']}/candlesticks", {"start_ts": a0-12*3600, "end_ts": a0+24*3600, "period_interval": 60})
                for c in (v or {}).get("candlesticks") or []:
                    g = lambda k: f((c.get(k) or {}).get("close_dollars")) or f((c.get(k) or {}).get("close"))
                    b, a = g("yes_bid"), g("yes_ask")
                    if b is None or a is None: continue
                    if a > 1.001: a, b = a/100, b/100
                    if 0 < b < a < 1:
                        h = (c["end_period_ts"]-a0)/3600; won = m["result"] == "yes"
                        out.append((m["event_ticker"], m["ticker"], True, h, b, won)); out.append((m["event_ticker"], m["ticker"], False, h, 1-a, not won))
            await asyncio.gather(*[one(m) for m in ms]); print(s, len(ms), "markets", len(out), "failed", net.bad, flush=True)
    out.sort(key=lambda r: r[3])
    for a, b, w in ((-12, 0, "evening before"), (0, 12, "morning"), (12, 24, "afternoon and night")):
        for lo, hi in BANDS:
            seen = {}
            for ev, t, yes, h, p, won in out:
                if a <= h < b and lo <= p < hi: seen.setdefault((t, yes), (ev, p-fee(p, 10)-won))
            show(f"weather, {w}, bid {int(lo*100)}-{int(hi*100)}", list(seen.values()))
asyncio.run(main())
