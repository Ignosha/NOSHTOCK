# Rules chosen on Dec 9-22, judged on the four weeks before, untouched until now.
import pickle, glob, random, math, sys
from common import *
rows = [r for g in glob.glob("/tmp/rows/**/*.pkl", recursive=True) for r in pickle.load(open(g, "rb"))]
rows.sort(key=lambda r: r[2]); by = {}
for r in rows: by.setdefault((r[1], r[4]), []).append(r)
days = sorted({int(r[2]//86400) for r in rows}); print("trades", len(rows), "markets", len({r[1] for r in rows}), "days", len(days))
def run(a, b, mp, cap, e, wait=0, extra=0.0):
    seen, out = set(), []
    for r in rows:
        if not (a <= r[3] < b) or r[1] in seen or r[6] < mp or not .02 <= r[5] <= cap: continue
        c = r[5] + fee(r[5], 1)
        if r[6] - c < e: continue
        price, won = r[5], r[7]
        if wait:   # pay what the next buyer on our side paid at least `wait` seconds later, and only within the rule
            nxt = next((q for q in by[(r[1], r[4])] if q[2] >= r[2] + wait), None)
            if nxt is None or nxt[2] > r[2] + 30 or nxt[5] > min(cap, r[5] + .01): continue
            price = nxt[5]
        seen.add(r[1]); price += extra; c = price + fee(min(price, .99), 1); out.append((r[2] + r[3], won/c - 1, won, c, r[0], r[2]))
    return out
def show(name, out):
    if len(out) < 10: print(name, "only", len(out)); return
    n, m, t = stats([o[1] for o in out]); g = {}
    for o in out: g.setdefault(round(o[0]/900), []).append(o[1])
    w = [sum(v) for v in g.values()]; k = len(w); mean = sum(w)/k; sd = math.sqrt(sum((x-mean)**2 for x in w)/(k-1)); tc = mean/sd*math.sqrt(k)
    d = {}
    for o in out: d.setdefault(int(o[5]//86400), []).append(o[1])
    good = sum(sum(v) > 0 for v in d.values())
    print(f"  {name}: n={n} ({n/len(days):.0f}/day) won {sum(o[2] for o in out)/n:.3f} cost {sum(o[3] for o in out)/n:.3f} ret {100*m:+.1f}% | t by quarter-hour {tc:+.1f} | winning days {good}/{len(d)} | " + " ".join(f"{c} {100*stats([o[1] for o in out if o[4]==c])[1]:+.1f}%" for c in ("BTC","ETH","SOL","XRP")))
RULES = {"favorite p>=.88 ask<=.90 edge>=.02": (420, 840, .88, .90, .02), "favorite wide p>=.80 ask<=.90 edge>=.05": (420, 840, .80, .90, .05), "near sure p>=.95 ask<=.97 edge>=.02": (420, 840, .95, .97, .02), "old live rule": (60, 180, .88, .75, .10)}
for name, r in RULES.items():
    print(name); show("as traded", run(*r)); show("1c worse", run(*r, extra=.01)); show("next price after 1s", run(*r, wait=1)); show("next price after 3s", run(*r, wait=3))
print("favorite by time left")
for a, b in [(420, 540), (540, 660), (660, 840)]: show(f"{a}-{b}s", run(a, b, .88, .90, .02, wait=1))
print("\n$20 account, favorite rule, 1s later, 1 contract at least, 5% of the account a bet, at most 2 at once per quarter hour")
out = run(420, 840, .88, .90, .02, wait=1); money, low, peak, ends = 20.0, 0, 20.0, {}
g = {}
for o in out: g.setdefault(round(o[0]/900), []).append(o)
for k in sorted(g):
    for o in g[k][:2]:
        n = max(1, int(.05*money/o[3])); 
        if n*o[3] > money: continue
        money += n*o[3]*o[1]
    peak = max(peak, money); low = min(low, money/peak - 1); ends[int(k*900//86400)] = money
print("  end", round(money, 2), "worst fall", f"{100*low:.0f}%", "by day", [round(v, 1) for v in ends.values()])
