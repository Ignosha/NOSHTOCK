# Short holds (hours to days) on real daily prices from Yahoo. Rules are common ones, fixed before looking.
# Decided on the day's close and filled either at that close (the app acts minutes before it) or, more strictly, at the next open.
import urllib.request, json, time, math
from datetime import datetime, timezone
def load(s, first="2004-01-01"):
    p = int(datetime.fromisoformat(first).replace(tzinfo=timezone.utc).timestamp())
    u = f"https://query1.finance.yahoo.com/v8/finance/chart/{s}?period1={p}&period2={int(time.time())}&interval=1d&events=div"
    r = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})))["chart"]["result"][0]
    q = r["indicators"]["quote"][0]; adj = r["indicators"]["adjclose"][0]["adjclose"]; out = []
    for i, t in enumerate(r["timestamp"]):
        o, h, l, c, a = q["open"][i], q["high"][i], q["low"][i], q["close"][i], adj[i]
        if None in (o, h, l, c, a) or c <= 0: continue
        k = a/c; out.append((datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d"), o*k, h*k, l*k, c*k))
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return [x for x in out if x[0] < today]
def rsi(C, i, n=2):
    # Wilder, warmed up over 60 days
    a = max(1, i-60); up = dn = 0
    for j in range(a, i+1):
        d = C[j]-C[j-1]; up = (up*(n-1)+max(d, 0))/n; dn = (dn*(n-1)+max(-d, 0))/n
    return 100*up/(up+dn) if up+dn else 50
def rules(D, C, H, L, n):
    avg = lambda i, k: sum(C[i-k+1:i+1])/k; ibs = lambda i: (C[i]-L[i])/(H[i]-L[i]) if H[i] > L[i] else .5
    R = [rsi(C, i) if i > 2 else 50 for i in range(n)]
    month_end = lambda i: i+1 < n and D[i][5:7] != D[i+1][5:7]
    def tom(i, h): # last trading day of the month through the third of the next
        k = next((j for j in range(1, 5) if i-j >= 0 and D[i-j][5:7] != D[i][5:7]), 9)
        return (i+1 < n and D[i+1][5:7] != D[i][5:7]) or k <= 2
    return {
      "closed near low, out near high": lambda i, h: ibs(i) < .8 if h else ibs(i) < .2,
      "same, only above 200-day": lambda i, h: ibs(i) < .8 if h else ibs(i) < .2 and C[i] > avg(i, 200),
      "2-day RSI <10, out >65": lambda i, h: R[i] <= 65 if h else R[i] < 10,
      "same, only above 200-day ": lambda i, h: R[i] <= 65 if h else R[i] < 10 and C[i] > avg(i, 200),
      "3 down days, out on an up day": lambda i, h: C[i] <= C[i-1] if h else C[i] < C[i-1] < C[i-2] < C[i-3],
      "5-day high, out at 5-day low": lambda i, h: C[i] > min(C[i-5:i]) if h else C[i] >= max(C[i-5:i]),
      "above rising 10-day, out below": lambda i, h: C[i] > avg(i, 10) and (h or avg(i, 10) > avg(i-3, 10)),
      "turn of the month": tom, "every night, not days": None, "hold": lambda i, h: True }
def run(b, rule, a, z, cost, at):
    D, O, H, L, C = map(list, zip(*b)); n = len(b); R = rules(D, C, H, L, n)[rule]; m, pk, dd, tr, days = 1.0, 1.0, 0, [], 0; h = False; e = 0
    for i in range(max(a, 205), z):
        if R is None:
            r = O[i]/C[i-1]*(1-cost)**2-1; m *= 1+r; tr.append(r); days += .7
        else:
            if at == "close":
                if h: m *= C[i]/C[i-1]; days += 1
                w = R(i, h)
                if w and not h: h, e = True, C[i]*(1+cost); m *= 1-cost
                elif h and not w: h = False; m *= 1-cost; tr.append(C[i]*(1-cost)/e-1)
            else:
                w = R(i-1, h)
                if h: m *= O[i]/C[i-1]; days += 1
                if w and not h: h, e = True, O[i]*(1+cost); m *= 1-cost
                elif h and not w: h = False; m *= 1-cost; tr.append(O[i]*(1-cost)/e-1)
                if h: m *= C[i]/O[i]
        pk = max(pk, m); dd = min(dd, m/pk-1)
    k = len(tr); mean = sum(tr)/k if k else 0; sd = math.sqrt(sum((x-mean)**2 for x in tr)/(k-1)) if k > 1 else 0
    return dict(total=m-1, dd=dd, n=k, win=sum(x > 0 for x in tr)/k if k else 0, mean=mean, t=mean/sd*math.sqrt(k) if sd else 0, hold=days/k if k else 0, share=days/max(1, z-max(a, 205)))
if __name__ == "__main__":
    for s, cost, first, split in [("SPY", .0002, "2004-01-01", "2016-01-01"), ("QQQ", .0002, "2004-01-01", "2016-01-01"), ("IWM", .0003, "2004-01-01", "2016-01-01"), ("TQQQ", .0004, "2010-03-01", "2018-01-01"), ("SOXL", .0006, "2010-04-01", "2018-01-01"), ("GLD", .0003, "2005-01-01", "2016-01-01"), ("GBTC", .001, "2015-06-01", "2021-01-01"), ("IBIT", .0004, "2024-01-11", "2025-09-01"), ("ETHA", .0005, "2024-07-23", "2026-01-01")]:
        try: b = load(s, first)
        except Exception as e: print(s, "failed", e); continue
        D = [x[0] for x in b]; mid = next((i for i, d in enumerate(D) if d >= split), len(D)); print(f"\n{s} {D[0]} to {D[-1]} ({len(b)} days), later part from {split}")
        for r in rules(*[[1.0]*9]*4, 9) if False else ["closed near low, out near high", "same, only above 200-day", "2-day RSI <10, out >65", "same, only above 200-day ", "3 down days, out on an up day", "5-day high, out at 5-day low", "above rising 10-day, out below", "turn of the month", "every night, not days", "hold"]:
            line = []
            for a, z in ((0, mid), (mid, len(b))):
                if z - max(a, 205) < 40: line.append("too short"); continue
                x = run(b, r, a, z, cost, "close"); y = run(b, r, a, z, cost, "open")
                line.append(f"{100*x['total']:+.0f}%/{100*y['total']:+.0f}% fall {100*x['dd']:.0f}% n{x['n']} win {x['win']:.2f} {100*x['mean']:+.2f}%/{100*y['mean']:+.2f}% t{x['t']:+.1f}/{y['t']:+.1f} {x['hold']:.0f}d")
            print(f"  {r:32s} | " + " | ".join(line))
