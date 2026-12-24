# Ways to get into Bitcoin earlier when it turns up. Coinbase daily closes, 0.95% each way, decided on finished days, bought at the next day's open.
import urllib.request, json, time, math
from datetime import datetime, timezone, timedelta
rows = {}
end = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
t = datetime(2016, 1, 1, tzinfo=timezone.utc)
while t < end:
    e = min(t + timedelta(days=290), end)
    u = f"https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start={t.isoformat().replace('+00:00','Z')}&end={e.isoformat().replace('+00:00','Z')}"
    for a in json.load(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "lab"}))): rows[a[0]] = a
    t = e; time.sleep(.3)
d = [rows[k] for k in sorted(rows) if k < end.timestamp()]
T = [a[0] for a in d]; O = [a[3] for a in d]; C = [a[4] for a in d]; n = len(d)
day = lambda i: datetime.fromtimestamp(T[i], timezone.utc).strftime("%Y-%m-%d")
print("days", n, day(0), day(n-1), "last closes", C[-8:])
def avg(i, k): return sum(C[i-k+1:i+1])/k
def band(k, up=.03, dn=.03): return lambda i, h, s: C[i] > avg(i, k)*(1-dn) if h else C[i] > avg(i, k)*(1+up)
def donch(a, b): return lambda i, h, s: C[i] > min(C[i-b:i]) if h else C[i] >= max(C[i-a:i])
def bounce(look, up, trail): return lambda i, h, s: C[i] > s["hi"]*(1-trail) if h else C[i] >= min(C[i-look+1:i+1])*(1+up) and C[i] > C[i-7]
def early(k): return lambda i, h, s: (C[i] > avg(i, k)*.97 or C[i] > avg(i, 100)*.97) if h else (C[i] > avg(i, k)*1.03 and avg(i, k) > avg(i-5, k)) or C[i] > avg(i, 100)*1.03
R = {"100-day (now)": band(100), "50-day": band(50), "30-day": band(30), "20-day": band(20), "20 rising or 100": early(20), "30 rising or 100": early(30), "50 rising or 100": early(50), "breakout 20/10": donch(20, 10), "breakout 55/20": donch(55, 20), "bounce 15% off 30-day low, trail 12%": bounce(30, .15, .12), "bounce 20% off 60-day low, trail 15%": bounce(60, .20, .15), "hold": lambda i, h, s: True}
def run(rule, a, b):
    m, h, tr, s, eq, sh = 1.0, False, 0, {"hi": 0}, [], 0.0
    for i in range(a, b):
        if i-1 >= 210:
            j = i-1
            if h: s["hi"] = max(s["hi"], C[j])
            w = rule(j, h, s)
            if w and not h: sh = m*(1-.0095)/O[i]; h = True; tr += 1; s["hi"] = C[j]
            elif h and not w: m = sh*O[i]*(1-.0095); h = False; tr += 1
        eq.append(sh*C[i] if h else m)
    pk, dd = 0, 0
    for x in eq: pk = max(pk, x); dd = min(dd, x/pk-1)
    return eq[-1]-1, dd, tr, h
idx = lambda s: next(i for i in range(n) if day(i) >= s)
P = [("2017-19", "2017-01-01", "2020-01-01"), ("2020-21", "2020-01-01", "2022-01-01"), ("2022-24", "2022-01-01", "2025-01-01"), ("2025-26", "2025-01-01", None), ("2022-now", "2022-01-01", None), ("last 12m", day(n-365), None), ("all", "2017-01-01", None)]
for name, r in R.items():
    print(f"{name}")
    for lab, a, b in P:
        x, dd, tr, h = run(r, idx(a), idx(b) if b else n); print(f"   {lab}: {100*x:+.0f}%  worst fall {100*dd:.0f}%  trades {tr}{'  HOLDING NOW' if h and not b else ''}")
    # the turns: how much of the first 6 months after a bottom was caught
    print("   after bottoms:", " ".join(f"{b} {100*run(r, idx(b), idx(b)+180)[0]:+.0f}%" for b in ("2018-12-15", "2020-03-13", "2022-11-21")))
i = n-1
print("now", day(i), C[i], {k: round(avg(i, k)) for k in (20, 30, 50, 100, 200)}, "20-day rising", avg(i, 20) > avg(i-5, 20), "30 rising", avg(i, 30) > avg(i-5, 30), "50 rising", avg(i, 50) > avg(i-5, 50), "low30", min(C[-30:]), "low60", min(C[-60:]))
print([ (day(k), round(C[k])) for k in range(n-60, n, 5)])
