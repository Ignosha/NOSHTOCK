import json, urllib.request, time, math, sys
from short import load, run
b = load("BTC-USD", "2014-09-17"); q = load("QQQ", "2014-01-02"); s = load("SPY", "2014-01-02"); t3 = load("TQQQ", "2014-01-02")
bd = {x[0]: x for x in b}; days = [x[0] for x in q if x[0] in bd]
bw = [bd[d] for d in days]  # Bitcoin seen only on stock-market days, as a fund is
Q = {x[0]: x for x in q}; T = {x[0]: x for x in t3}; S = {x[0]: x for x in s}; n = len(days); CB = [x[4] for x in bw]
avg = lambda C, i, k: sum(C[i-k+1:i+1])/k
F = { # Bitcoin through a fund: rules on market-day closes
 "20 rising or 100 (now)": lambda i, h: (CB[i] > .97*avg(CB, i, 14) or CB[i] > .97*avg(CB, i, 70)) if h else ((CB[i] > 1.03*avg(CB, i, 14) and avg(CB, i, 14) > avg(CB, i-3, 14)) or CB[i] > 1.03*avg(CB, i, 70)),
 "10 rising, out below": lambda i, h: CB[i] > avg(CB, i, 10) and (h or avg(CB, i, 10) > avg(CB, i-3, 10)),
 "20 rising, out below 10": lambda i, h: CB[i] > avg(CB, i, 10) if h else (CB[i] > avg(CB, i, 20) and avg(CB, i, 20) > avg(CB, i-3, 20)),
 "5-day high, out 5-day low": lambda i, h: CB[i] > min(CB[i-5:i]) if h else CB[i] >= max(CB[i-5:i]),
 "10-day high, out 5-day low": lambda i, h: CB[i] > min(CB[i-5:i]) if h else CB[i] >= max(CB[i-10:i]),
 "never": lambda i, h: False }
ibs = lambda x: (x[4]-x[3])/(x[2]-x[3]) if x[2] > x[3] else .5
def sim(btc, dip, a, z, both=.5, idle=None, lev=False, cb=.0006, cq=.0003, delay=0):
    m, pk, dd, hb, hq, inv, tr, rets = 1.0, 1.0, 0, False, False, 0, 0, []; wb = wq = wi = 0.0
    for i in range(a, z):
        d, p = days[i], days[i-1]; X = T if lev else Q
        r = wb*(CB[i]/CB[i-1]-1) + wq*(X[d][4]/X[p][4]-1) + wi*(S[d][4]/S[p][4]-1); m *= 1+r; rets.append(r); inv += (wb+wq) > 0
        j = i-delay
        hb2 = F[btc](j, hb); v = ibs(Q[days[j]]); hq2 = dip and (v < .8 if hq else v < .2); tr += (hb2 != hb)+(hq2 != hq); hb, hq = hb2, hq2
        nb, nq = (both, 1-both) if hb and hq else (1.0 if hb else 0, 1.0 if hq else 0); 
        if hb and not hq: nb = max(both, .7)
        ni = 1-nb-nq if idle else 0
        m *= 1-abs(nb-wb)*cb-abs(nq-wq)*cq-abs(ni-wi)*.0002; wb, wq, wi = nb, nq, ni
        pk = max(pk, m); dd = min(dd, m/pk-1)
    y = (z-a)/252; mu = sum(rets)/len(rets); sd = math.sqrt(sum((x-mu)**2 for x in rets)/len(rets))
    months = [math.prod(1+x for x in rets[k:k+21])-1 for k in range(0, len(rets)-20, 21)]
    return f"{100*(m**(1/y)-1):+.0f}%/yr fall {100*dd:.0f}% sharpe {mu/sd*math.sqrt(252) if sd else 0:.2f} in {100*inv/(z-a):.0f}% trades/yr {tr/y:.0f} months up {sum(x>0 for x in months)}/{len(months)}"
P = [("2015-19", "2015-03-01", "2020-01-01"), ("2020-23", "2020-01-01", "2024-01-01"), ("2024-26", "2024-01-01", "2027-01-01")]
ix = lambda s: next((i for i, d in enumerate(days) if d >= s), n)
def show(name, **k): 
    print(name)
    for l, a, z in P: print("   ", l, sim(a=max(ix(a), 80), z=ix(z), **k))
print("Bitcoin fund alone, 70% of the money")
for f in F: 
    if f != "never": show("  "+f, btc=f, dip=False)
print("Dip rule alone"); show("  QQQ", btc="never", dip=True); show("  QQQ filled a day late", btc="never", dip=True, delay=1); show("  TQQQ (3x)", btc="never", dip=True, lev=True); show("  QQQ, idle money in SPY", btc="never", dip=True, idle=True)
print("Both")
for f in F:
    if f != "never": show("  "+f+" + QQQ dips", btc=f, dip=True)
show("  best guess + idle in SPY", btc="10 rising, out below", dip=True, idle=True); show("  10 rising + TQQQ dips", btc="10 rising, out below", dip=True, lev=True)
print("hold SPY"); show("  SPY", btc="never", dip=False, idle=True)
i = n-1; print("now", days[i], "QQQ closed at", round(ibs(Q[days[i]]), 2), "of its range; Bitcoin", CB[i], {f: F[f](i, False) for f in F})
