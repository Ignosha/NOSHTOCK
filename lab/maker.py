# Posting offers: be the other side of what buyers took. No fee. Two ways of counting a fill:
#  easy   - any trade at our price fills us (too kind: others were in line first)
#  strict - only when a later trade within 20s went past our price, so the whole line was filled
import pickle, glob, math
from common import *
rows = [r for g in glob.glob("/tmp/rows/**/*.pkl", recursive=True) for r in pickle.load(open(g, "rb"))]
rows.sort(key=lambda r: r[2]); days = sorted({int(r[2]//86400) for r in rows}); cut = days[2*len(days)//3]
snap = lambda left: next((a for a in (70, 150, 420, 500, 600, 700, 790) if a <= left < a+21), None)
g = {}
for r in rows:
    a = snap(r[3])
    if a: g.setdefault((r[1], a, r[4]), []).append(r)
def line(name, v):
    if len(v) < 60: return
    k = {}
    for w, x, d in v: k.setdefault(w, []).append(x)
    s = [sum(x) for x in k.values()]; n = len(s); m = sum(s)/n; sd = math.sqrt(sum((x-m)**2 for x in s)/(n-1)); al = [x for _, x, _ in v]
    tr, te = [x for _, x, d in v if d < cut], [x for _, x, d in v if d >= cut]
    print(f"  {name}: n={len(v)} ret {100*sum(al)/len(al):+.1f}% t {m/sd*math.sqrt(n):+.1f} | first four weeks {100*sum(tr)/max(1,len(tr)):+.1f}% last two {100*sum(te)/max(1,len(te)):+.1f}%")
for mode in ("easy", "strict"):
    print(mode)
    for a in (70, 150, 420, 500, 600, 700, 790):
        for lo, hi in [(.05, .2), (.2, .4), (.4, .6), (.6, .8), (.8, .95)]:
            for edge in (None, .02):
                v = []
                for (t, s, side), q in g.items():
                    if s != a: continue
                    r = q[0]; c = 1 - r[5]          # we hold the side the buyer did not want
                    if not lo <= c < hi or (edge is not None and (1-r[6]) - c < edge): continue
                    if mode == "strict" and not any(x[5] > r[5] + .005 for x in q[1:]): continue
                    v.append((round((r[2]+r[3])/900), (0 if r[7] else 1)/c - 1, int(r[2]//86400)))
                line(f"{a}s cost {lo}-{hi} {'any' if edge is None else 'model agrees'}", v)
