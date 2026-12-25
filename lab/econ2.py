import pickle, glob, math, collections
from datetime import date, datetime, timedelta, timezone
from common import *
now = {}; rows = []
for p in glob.glob("/tmp/e/**/*.pkl", recursive=True):
    n, r = pickle.load(open(p, "rb")); now = n or now; rows += r
print("prices the evening before", len(rows), collections.Counter(r[0] for r in rows))
SER = {"KXCPI": ("month", "CPI Inflation"), "KXCPICORE": ("month", "Core CPI Inflation"), "KXCPIYOY": ("year", "CPI Inflation"), "KXCPICOREYOY": ("year", "Core CPI Inflation"), "KXPCECORE": ("month", "Core PCE Inflation")}
MON = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"]
# every day's estimate, by target month
est = {}
for k, v in now.items():
    names = set()
    for c in v:
        y, m = map(int, c["chart"]["subcaption"].split("-")); labels = [q for q in c["categories"][0]["category"]]
        days = [q["label"] for q in labels if q.get("vline") != "true"]
        for d in c["dataset"]:
            names.add(d["seriesname"]); out = []
            for lab, q in zip(days, d["data"]):
                val = f(q.get("value")) if q.get("value") not in (None, "") else None
                if val is None: continue
                a, b = map(int, lab.split("/")); yy = y + (1 if a < m - 1 else 0) - (1 if a > m + 6 else 0); out.append((date(yy, a, b), val))
            est.setdefault((k, d["seriesname"]), {})[(y, m)] = out
    print(k, sorted(names))
for key, series in est.items(): print(key, len(series), "months, last", max(series), series[max(series)][-2:])
import re
def level(m):
    x = f(m.get("floor_strike"))
    if x is not None: return x
    g = re.search(r"-T(-?[0-9.]+)$", m["ticker"]); return f(g.group(1)) if g else None
def parse(m):
    e = m["event_ticker"].split("-")[1]; return 2000+int(e[:2]), MON.index(e[2:5])+1
def line(name, bets):
    g = {}
    for ev, r, w, c in bets: g.setdefault(ev, []).append(r)
    s = [sum(v)/len(v) for v in g.values()]
    if len(s) < 8: print(f"  {name}: only {len(bets)} bets, {len(s)} reports"); return
    z = stats(s); h = len(s)//2; print(f"  {name}: {len(bets)} bets on {z[0]} reports, won {sum(b[2] for b in bets)/len(bets):.2f} cost {sum(b[3] for b in bets)/len(bets):.2f}, {100*z[1]:+.1f}% a report, t {z[2]:+.1f} | halves {100*sum(s[:h])/h:+.0f}% {100*sum(s[h:])/(len(s)-h):+.0f}%")
allb = []; brier = []
for s, (k, nm) in SER.items():
    R = [(m, q) for a, m, q in rows if a == s and str(m.get("strike_type") or "greater").startswith("greater") and level(m) is not None]
    ev = {}
    for m, q in R: ev.setdefault(m["event_ticker"], []).append((m, q))
    order = sorted(ev, key=lambda e: parse(ev[e][0][0])); errs = []; sc = []; bets = {.03: [], .08: [], .15: []}
    for e in order:
        tgt = parse(ev[e][0][0]); act = f(str(ev[e][0][0].get("expiration_value") or "").replace("%", ""))
        cut = datetime.fromtimestamp(ts(ev[e][0][0]["close_time"]) - 14*3600, timezone.utc).date()
        S = [x for d, x in est.get((k, nm), {}).get(tgt, []) if d <= cut]
        if not S or act is None: continue
        x = S[-1]
        if len(errs) >= 8:
            r = errs[-24:]; bias = sum(r)/len(r)*len(r)/(len(r)+12); sd = max(.04, math.sqrt(sum((a-bias)**2 for a in r)/(len(r)-1)))
            for m, (b, a) in ev[e]:
                k0 = level(m) + (-.05 if m.get("strike_type") == "greater_or_equal" else .05); p = 1-cdf((k0-x-bias)/sd); won = m["result"] == "yes"
                sc.append((p, (a+b)/2, won))
                for yes, pp, c in ((True, p, a), (False, 1-p, 1-b)):
                    c2 = c+fee(c, 10)
                    for ed in bets:
                        if pp-c2 >= ed and .03 <= c <= .97: bets[ed].append((e, (won == yes)/c2-1, won == yes, c2))
        errs.append(act-x)
    if not sc: print(s, "nothing to compare", len(order)); continue
    print(f"{s}: {len(order)} reports, estimate off by {math.sqrt(sum(a*a for a in errs)/len(errs)):.3f} | its miss {sum((p-w)**2 for p, _, w in sc)/len(sc):.4f} | market's miss {sum((q-w)**2 for _, q, w in sc)/len(sc):.4f}")
    for ed in bets: line(f"edge {ed}", bets[ed])
    allb += bets[.08]
line("all inflation, edge 0.08", allb)
print("Any strategy without a forecast, evening before:")
for nm, pick in (("all reports", None), *[(s, s) for s in sorted({r[0] for r in rows})]):
    for lo, hi in ((.03, .1), (.1, .3), (.3, .5), (.5, .7), (.7, .85), (.85, .93), (.93, .98)):
        if pick and lo < .7: continue
        v = []
        for s, m, (b, a) in rows:
            if pick and s != pick: continue
            for c, won in ((a, m["result"] == "yes"), (1-b, m["result"] == "no")):
                if lo <= c < hi: c2 = c+fee(c, 10); v.append((m["event_ticker"], won/c2-1, won, c2))
        line(f"{nm}, cost {lo}-{hi}", v)
G = ("KXCPI", "KXCPICORE", "KXCPIYOY", "KXCPICOREYOY", "KXPCECORE", "KXAAAGASW", "KXAAAGASM"); v = []; one = {}
for s, m, (b, a) in rows:
    if s not in G: continue
    for c, won in ((a, m["result"] == "yes"), (1-b, m["result"] == "no")):
        if .93 <= c < .98: c2 = c+fee(c, 1); v.append((m["event_ticker"], won/c2-1, won, c2)); one.setdefault(m["event_ticker"], v[-1])
print("GROUP won", sum(x[2] for x in v), "of", len(v), "due losses", sum(1-x[3] for x in v)); line("group, one-contract fee", v); line("group, one per report", list(one.values()))
