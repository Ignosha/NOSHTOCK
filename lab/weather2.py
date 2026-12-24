# Two better weather ideas, each judged only with what was known at the time:
#  A. the evening before, with the forecast's own past error in that city removed
#  B. on the day, from the highest temperature the airport has already reported
import asyncio, aiohttp, time, csv, io, pickle
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from common import *
DAYS = 100
CITY = {"KXHIGHNY": ("NYC", 40.779, -73.9693, "America/New_York"), "KXHIGHMIA": ("MIA", 25.7906, -80.3164, "America/New_York"), "KXHIGHCHI": ("MDW", 41.7842, -87.7553, "America/Chicago"),
        "KXHIGHAUS": ("AUS", 30.1945, -97.6699, "America/Chicago"), "KXHIGHLAX": ("LAX", 33.938, -118.3866, "America/Los_Angeles"), "KXHIGHDEN": ("DEN", 39.8466, -104.6562, "America/Denver"), "KXHIGHPHIL": ("PHL", 39.8733, -75.2268, "America/New_York")}
MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
HOURS = [-4, 9, 11, 13, 15, 17]
def inside(high, m):
    fl, cp, t = f(m.get("floor_strike")), f(m.get("cap_strike")), m["strike_type"]
    return high > fl if t == "greater" else high < cp if t == "less" else fl <= high <= cp
async def main():
    net, om = Net(8), Net(2); today = date.today(); first = today - timedelta(days=DAYS); rows = []; highs = {}; fc = {}; obs = {}
    async with aiohttp.ClientSession() as x:
        for s, (st, la, lo, tz) in CITY.items():
            z = ZoneInfo(tz)
            v = await om.get(x, "https://previous-runs-api.open-meteo.com/v1/forecast", {"latitude": la, "longitude": lo, "hourly": "temperature_2m_previous_day1", "start_date": str(first), "end_date": str(today - timedelta(days=2)), "temperature_unit": "fahrenheit", "timezone": tz, "models": "ncep_nbm_conus"})
            d = {}
            if v:
                for t, y in zip(v["hourly"]["time"], v["hourly"]["temperature_2m_previous_day1"]):
                    if y is not None: d.setdefault(t[:10], []).append(y)
            for k, a in d.items():
                if len(a) >= 20: fc[(s, k)] = max(a)
            async with x.get("https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py", params={"station": st, "data": "tmpf", "sts": f"{first}T00:00Z", "ets": f"{today}T00:00Z", "tz": "UTC", "format": "onlycomma", "missing": "empty", "report_type": "3,4"}, timeout=aiohttp.ClientTimeout(total=180)) as r: text = await r.text()
            for q in csv.DictReader(io.StringIO(text)):
                try: at = datetime.strptime(q["valid"], "%Y-%m-%d %H:%M").replace(tzinfo=ZoneInfo("UTC")).astimezone(z); y = float(q["tmpf"])
                except Exception: continue
                obs.setdefault((s, str(at.date())), []).append((at.hour + at.minute/60, y))
            ms = await settled(net, x, s, int(time.time()) - DAYS*86400, int(time.time()) - 86400)
            print(s, "markets", len(ms), "forecast days", len(d), "observed days", sum(k[0] == s for k in obs), flush=True)
            async def one(m):
                e = m["event_ticker"].split("-")[1]; day = f"20{e[:2]}-{MON.index(e[2:5])+1:02d}-{e[5:7]}"
                if m["result"] not in ("yes", "no"): return
                h = f(m.get("expiration_value"))
                if h is not None: highs[(s, day)] = h
                mid = datetime.fromisoformat(day).replace(tzinfo=z)
                v = await net.get(x, f"{K}/series/{s}/markets/{m['ticker']}/candlesticks", {"start_ts": int(mid.timestamp())-5*3600, "end_ts": int(mid.timestamp())+18*3600, "period_interval": 60})
                for c in (v or {}).get("candlesticks") or []:
                    at = round((c["end_period_ts"] - mid.timestamp())/3600)
                    if at not in HOURS: continue
                    g = lambda k: f((c.get(k) or {}).get("close_dollars")) or f((c.get(k) or {}).get("close"))
                    b, a = g("yes_bid"), g("yes_ask")
                    if b is None or a is None: continue
                    if a > 1.001: a, b = a/100, b/100
                    if 0 < b < a < 1: rows.append((s, day, m, at, b, a, m["result"] == "yes"))
            await asyncio.gather(*[one(m) for m in ms]); print("  rows", len(rows), "failed", net.bad, flush=True)
    pickle.dump((rows, highs, fc, obs), open("/tmp/weather2.pkl", "wb"))
    report(rows, highs, fc, obs)
def sofar(obs, s, day, at):
    v = [y for h, y in obs.get((s, day), []) if h <= at - 1/3]   # reports need time to arrive
    return max(v) if len(v) >= max(3, at*0.7) else None
def report(rows, highs, fc, obs):
    days = sorted({r[1] for r in rows}); half = days[len(days)//2]; memo = {}
    def chances(s, day, at):
        """Past days' (final high minus what was known then), added to what is known now."""
        if (s, day, at) in memo: return memo[(s, day, at)]
        know = (lambda d: fc.get((s, d))) if at < 0 else (lambda d: sofar(obs, s, d, at))
        now = know(day); past = sorted(d for (c, d) in highs if c == s and d < day)[-45:]
        gaps = [highs[(s, d)] - k for d in past for k in [know(d)] if k is not None]
        memo[(s, day, at)] = None if now is None or len(gaps) < 20 else [now + g for g in gaps]; return memo[(s, day, at)]
    def p(r):
        c = chances(r[0], r[1], r[3])
        if not c: return None
        n = 0
        for h in c:   # half a degree of blur either way, so one past day is not treated as exact
            n += sum(inside(round(h + o), r[2]) for o in (-.7, 0, .7))/3
        return (n + .5)/(len(c) + 1)
    for at in HOURS:
        have = [(q, r) for r in rows if r[3] == at for q in [p(r)] if q is not None]
        if not have: print(at, "nothing"); continue
        print(f"\nhour {at}: {len(have)} prices | my miss {sum((q-r[6])**2 for q, r in have)/len(have):.4f} | market's miss {sum(((r[4]+r[5])/2-r[6])**2 for q, r in have)/len(have):.4f}")
        for edge in (.05, .10, .20):
            best = {}
            for q, r in have:
                for yes, pr, c in ((True, q, r[5]), (False, 1-q, 1-r[4])):
                    c2 = c + fee(c, max(1, int(1.5/c)))
                    if c2 < 1 and pr - c2 >= edge and pr - c2 > best.get((r[0], r[1]), (0,))[0]: best[(r[0], r[1])] = (pr-c2, (r[6] == yes)/c2 - 1, r[1], r[6] == yes, c2)
            v = list(best.values())
            if len(v) < 10: print(f"  edge>={edge}: only {len(v)}"); continue
            n, m, t = stats([q[1] for q in v]); h1, h2 = stats([q[1] for q in v if q[2] < half] or [0]), stats([q[1] for q in v if q[2] >= half] or [0])
            print(f"  edge>={edge}: n={n} won {sum(q[3] for q in v)/n:.2f} cost {sum(q[4] for q in v)/n:.2f} ret {100*m:+.1f}% t={t:+.2f} | halves {100*h1[1]:+.1f}% / {100*h2[1]:+.1f}%")
if __name__ == "__main__": asyncio.run(main())
