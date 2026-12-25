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
def rising(i): return avg(i, 20) > avg(i-5, 20)
def old(i, p): return 1 if C[i] > avg(i, 100)*1.03 else -1 if C[i] < avg(i, 100)*.97 else p
def buy(i): return C[i] > avg(i, 100)*1.03 or (rising(i) and C[i] > avg(i, 20)*1.03)
def low(i): return C[i] < min(avg(i, 100), avg(i, 20))*.97
def new(i, p): return 1 if buy(i) else -1 if low(i) else p
def longonly(i, p): return 1 if buy(i) else 0 if low(i) else p
def oldlong(i, p): return max(0, old(i, p))
FUND = .10/365   # a long pays about 10% a year to hold, a short is given nothing, to be careful
def run(rule, a, b, share=.5, fee=.0012):
    m, p, tr, pk, dd = 1.0, 0, 0, 1.0, 0
    for i in range(max(a, 125), b):
        w = rule(i-1, p)
        if w != p: m *= 1 - share*fee*abs(w-p); tr += 1; p = w
        m *= 1 + share*p*(C[i]/O[i]-1) - share*(FUND if p > 0 else 0)
        pk = max(pk, m); dd = min(dd, m/pk-1)
    return m-1, dd, tr, p
idx = lambda s: next(i for i in range(n) if day(i) >= s)
for name, r in {"now: 100-day both ways": old, "new: early both ways": new, "early, long only": longonly, "100-day, long only": oldlong}.items():
    print(name)
    for lab, a, b in [("2017-19","2017-01-01","2020-01-01"),("2020-21","2020-01-01","2022-01-01"),("2022-24","2022-01-01","2025-01-01"),("2025-26","2025-01-01",None),("2022-now","2022-01-01",None),("last 12m",day(n-365),None),("all","2017-01-01",None)]:
        x, dd, t, p = run(r, idx(a), idx(b) if b else n); print(f"   {lab}: {100*x:+.0f}% worst fall {100*dd:.0f}% trades {t} now {p}")
i = n-1
print("last", day(i), C[i], "20d", round(avg(i,20)), "5 days before", round(avg(i-5,20)), "rising", rising(i), "to be rising tonight at 49k:", round((sum(C[i-18:i+1])+49000)/20), "vs", round(avg(i-4,20)))
for k in range(1, 6): print("  +", k, "days at 49k:", round((sum(C[i-19+k:i+1])+49000*k)/20), "vs", round(avg(i-5+k,20)))
