# Are the cross-exchange gaps real or just stale reads? Read both books at the same moment; when a gap shows, read both again 1 s, 2 s and 4 s later.
import re, json, time, collections, threading
from concurrent.futures import ThreadPoolExecutor
src=open('lab/pmus2.py').read(); exec(src[:src.index("pm={x['slug']")])
fee=lambda c,p: c*p*(1-p)
ex=ThreadPoolExecutor(16)
def books(s,t):
    a=ex.submit(get,f'{G}/v1/markets/{s}/book'); b=ex.submit(get,f'{K}/markets/{t}/orderbook'); b=b.result(); a=a.result()
    if not a or not b: return []
    d=a['marketData']; v=lambda x:(float(x['px']['value']),float(x['qty'])); bids=[v(x) for x in d.get('bids') or []]; asks=[v(x) for x in d.get('offers') or []]
    ob=b.get('orderbook_fp') or b['orderbook']; ky=[(float(p),float(q)) for p,q in ob.get('yes_dollars') or []]; kn=[(float(p),float(q)) for p,q in ob.get('no_dollars') or []]; r=[]
    if asks and ky: a=min(asks);y=max(ky); r.append(('Y',a[0],1-y[0],min(a[1],y[1])))
    if bids and kn: a=max(bids);y=max(kn); r.append(('N',1-a[0],1-y[0],min(a[1],y[1])))
    return r
net=lambda p,k:1-p-k-fee(.0695,p)-fee(.07,k)
def pairs_now():
    out=[]
    for c in ('crypto',):
        pm=cat(c); by=collections.defaultdict(list)
        for x in pm:
            k=key(x['slug'])
            if k and k[0] in('KXBTCD','KXETHD','KXSOLD','KXXRPD'): by[k[0],k[1]].append((x['slug'],k[2]))
        for (ser,e),l in by.items():
            v=get(f'{K}/markets?event_ticker={e}&limit=1000') or {'markets':[]}
            for m in v['markets']:
                if m.get('strike_type')!='greater' or m['status']!='active': continue
                p=float(m.get('yes_ask_dollars') or 0); b=float(m.get('yes_bid_dollars') or 0)
                if not(.04<(p+b)/2<.96): continue
                for s,k in l:
                    if 0<=k-float(m['floor_strike'])<=(0.0101 if k>5 else .000101): out.append((s,m['ticker']))
    return out
t0=time.time(); stats=collections.Counter(); log=[]; pairs=[]; tp=0
while time.time()-t0<4200:
    if time.time()-tp>300: pairs=pairs_now(); tp=time.time(); print(int(tp-t0),'pairs',len(pairs),flush=True)
    for s,t in pairs:
        try: r=books(s,t)
        except Exception as e: stats['err']+=1; continue
        for side,p,k,q in r:
            stats['looks']+=1; n=net(p,k)
            if n<=.005: continue
            stats['gap']+=1; row=[round(n,4),s,side,round(p,3),round(k,3),q]
            for w in (1,1,2):
                time.sleep(w); z=[x for x in books(s,t) if x[0]==side]; row.append(round(net(z[0][1],z[0][2]),4) if z else None)
            if row[6] and row[6]>0: stats['after1s']+=1
            if row[7] and row[7]>0: stats['after2s']+=1
            if row[8] and row[8]>0: stats['after4s']+=1
            log.append((int(time.time()-t0),*row)); print(log[-1],flush=True)
print(dict(stats))
