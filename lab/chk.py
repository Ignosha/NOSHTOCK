import sys,pickle; sys.path.insert(0,'.'); pass
from weather2 import *
rows,highs,fc,obs=pickle.load(open('/tmp/w2/weather2.pkl','rb'))
print(list(highs.items())[:3])
for s in CITY:
    ds=sorted(d for c,d in highs if c==s)[-6:]
    print(s,[(d[5:],highs[(s,d)],fc.get((s,d)),round(max(y for h,y in obs[(s,d)]),1),[sofar(obs,s,d,h) for h in (9,13,15,17)]) for d in ds])
