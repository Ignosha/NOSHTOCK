# The weather bets against settled markets, with the forecast as it stood a day earlier.
import asyncio, aiohttp, time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from common import *
DAYS = 90
CITY = {"KXHIGHNY": (40.779, -73.9693, "America/New_York"), "KXHIGHMIA": (25.7906, -80.3164, "America/New_York"), "KXHIGHCHI": (41.7842, -87.7553, "America/Chicago"),
        "KXHIGHAUS": (30.1945, -97.6699, "America/Chicago"), "KXHIGHLAX": (33.938, -118.3866, "America/Los_Angeles"), "KXHIGHDEN": (39.8466, -104.6562, "America/Denver"), "KXHIGHPHIL": (39.8733, -75.2268, "America/New_York")}
MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
def prob(high, sd, m):
    b = lambda z: cdf((z-high)/sd); fl, cp = f(m.get("floor_strike")), f(m.get("cap_strike"))
    t = m["strike_type"]
    return 1-b(fl+.5) if t == "greater" else b(cp-.5) if t == "less" else b(cp+.5)-b(fl-.5) if t == "between" else None
async def main():
    net, om = Net(8), Net(3); today = date.today(); first = today - timedelta(days=DAYS)
    rows = []
    async with aiohttp.ClientSession() as x:
        for s, (la, lo, tz) in CITY.items():
            fc = {}
            for model in ["ncep_nbm_conus", "gfs_seamless", "best_match"]:
                v = await om.get(x, "https://previous-runs-api.open-meteo.com/v1/forecast", {"latitude": la, "longitude": lo, "hourly": "temperature_2m_previous_day1", "start_date": str(first), "end_date": str(today - timedelta(days=2)), "temperature_unit": "fahrenheit", "timezone": tz, "models": model})
                d = {}
                if v:
                    for t, y in zip(v["hourly"]["time"], v["hourly"]["temperature_2m_previous_day1"]):
                        if y is not None: d.setdefault(t[:10], []).append(y)
                fc[model] = {k: max(a) for k, a in d.items() if len(a) >= 20}
            ms = await settled(net, x, s, int(time.time()) - DAYS*86400, int(time.time()) - 86400)
            print(s, "markets", len(ms), {k: len(v) for k, v in fc.items()}, flush=True)
            async def one(m):
                e = m["event_ticker"].split("-")[1]
                day = f"20{e[:2]}-{MON.index(e[2:5])+1:02d}-{e[5:7]}"
                if m["result"] not in ("yes", "no"): return
                at = int((datetime.fromisoformat(day).replace(tzinfo=ZoneInfo(tz)) - timedelta(hours=4)).timestamp())   # 8 PM the evening before
                v = await net.get(x, f"{K}/series/{s}/markets/{m['ticker']}/candlesticks", {"start_ts": at-3600, "end_ts": at, "period_interval": 60})
                c = (v or {}).get("candlesticks") or []
                if not c: return
                c = c[-1]; g = lambda k: f((c.get(k) or {}).get("close_dollars")) or f((c.get(k) or {}).get("close"))
                b, a = g("yes_bid"), g("yes_ask")
                if b is None or a is None: return
                if a > 1.001: a, b = a/100, b/100
                if 0 < b < a < 1: rows.append((s, day, m, b, a, m["result"] == "yes", {k: v2.get(day) for k, v2 in fc.items()}, f(m.get("expiration_value"))))
            await asyncio.gather(*[one(m) for m in ms])
            print("  rows", len(rows), "failed", net.bad, flush=True)
    days = sorted({r[1] for r in rows}); half = days[len(days)//2]
    print("\nForecast error by city (forecast minus actual)")
    for model in ["ncep_nbm_conus", "gfs_seamless", "best_match"]:
        for s in CITY:
            e = list({r[1]: r[6][model]-r[7] for r in rows if r[0] == s and r[6][model] is not None and r[7] is not None}.values()); n, m, _ = stats(e)
            if n > 5: print(f"  {model} {s}: n={n} bias {m:+.1f} sd {math.sqrt(sum((q-m)**2 for q in e)/n):.1f}")
    def test(name, pf, edge, sides=("yes", "no")):
        best = {}
        for r in rows:
            p = pf(r)
            if p is None: continue
            for yes, q, c in ((True, p, r[4]), (False, 1-p, 1-r[3])):
                if ("yes" if yes else "no") not in sides: continue
                c2 = c + fee(c, max(1, int(1.5/c))); e = q - c2
                if e >= edge and c2 < 1 and (r[0], r[1]) not in best or e >= edge and c2 < 1 and best[(r[0], r[1])][0] < e: best[(r[0], r[1])] = (e, (r[5] == yes)/c2 - 1, r[1], r[5] == yes, c2)
        v = list(best.values())
        if len(v) < 10: return
        n, m, t = stats([q[1] for q in v]); h1, h2 = stats([q[1] for q in v if q[2] < half]), stats([q[1] for q in v if q[2] >= half])
        print(f"  {name} edge>={edge}: n={n} won {sum(q[3] for q in v)/n:.2f} cost {sum(q[4] for q in v)/n:.2f} ret {100*m:+.1f}% t={t:+.2f} | halves {100*h1[1]:+.1f}% / {100*h2[1]:+.1f}%")
    for model in ["ncep_nbm_conus", "gfs_seamless", "best_match"]:
        def app(r):
            h = r[6][model]
            if h is None: return None
            v = [prob(h+o, sd, r[2]) for sd in (1.5, 2, 2.5, 3, 3.5) for o in (-1, 0, 1)]
            return None if None in v else min(max((r[3]+r[4])/2, min(v)), max(v))
        for e in (.05, .10, .15): test(f"app rule, {model}", app, e)
        for sd in (2, 2.5, 3):
            for e in (.05, .10, .2): test(f"plain sd={sd}, {model}", lambda r: None if r[6][model] is None else prob(r[6][model], sd, r[2]), e)
    print("\nBlind buying at 8 PM the evening before, by price, return per $1")
    for lo, hi in [(0, .05), (.05, .15), (.15, .3), (.3, .5), (.5, .7), (.7, .85), (.85, 1)]:
        for yes in (True, False):
            q = [((r[5] == yes)/(c+fee(c, 3)) - 1) for r in rows for c in [r[4] if yes else 1-r[3]] if lo <= c < hi]
            n, m, t = stats(q)
            if n > 20: print(f"  {'YES' if yes else 'NO '} {lo:.2f}-{hi:.2f}: n={n} ret {100*m:+.1f}% t={t:+.2f}")
asyncio.run(main())
