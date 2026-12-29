# Same question on both exchanges: does buying YES on one and NO on the other ever cost under $1 after fees?
import json, urllib.request, collections, re, time, math
from concurrent.futures import ThreadPoolExecutor
G='https://gateway.polymarket.us'; K='https://external-api.kalshi.com/trade-api/v2'
def get(u):
    for k in range(4):
        try: return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent':'Mozilla/5.0'}), timeout=30))
        except Exception as e: err=e; time.sleep(1.2*2**k)
    print('failed', u[:140], err)
def cat(c):
    out=[];o=0
    while True:
        v=get(f'{G}/v1/markets?active=true&closed=false&categories={c}&limit=500&offset={o}')
        if not v or not v['markets']: return out
        out+=v['markets']; o+=500
        if len(v['markets'])<500: return out
M={'01':'JAN','02':'FEB','12':'DEC'}
def ev(d): return d[2:4]+M.get(d[5:7],'?')+d[8:10]
S={'cpc-btc':'KXBTCD','cpceth-eth':'KXETHD','cpcsol-sol':'KXSOLD','cpcxrp-xrp':'KXXRPD'}
def num(s): return float(s.replace('p','.').replace('t','.')) if s else None
def key(s):
    m=re.match(r'(cpc-btc|cpceth-eth|cpcsol-sol|cpcxrp-xrp)-above-(hr|day|wk)-(\d{4}-\d\d-\d\d)(?:-(\d{4})z)?-([\dp]+)$',s)
    if m:
        c,h,d,z,k=m.groups(); k=float(k.replace('p','.'))
        if h=='hr':
            t=time.strptime(d+z,'%Y-%m-%d%H%M'); import calendar
            e=time.gmtime(calendar.timegm(t)-5*3600); d=time.strftime('%Y-%m-%d',e); hh=time.strftime('%H',e)
        else: hh='17'
        return (S[c], f'{S[c]}-{ev(d)}{hh}', k)
    m=re.match(r'aaagaspc-usgas-(day|week|month)-(\d{4}-\d\d-\d\d)-gt(\d)pt(\d+)$',s)
    if m:
        h,d,a,b=m.groups(); s={'day':'KXAAAGASD','week':'KXAAAGASW','month':'KXAAAGASM'}[h]
        return (s, f'{s}-{ev(d)}', float(a+'.'+b))
pm={x['slug']:x for c in ('crypto','macro') for x in cat(c)}
for p in ('cpc-btc-above-hr','cpc-btc-above-day','cpc-btc-range-hr','cpcxrp-xrp-above-wk','cpcsol-sol-above-day','aaagaspc-usgas-day','aaagaspc-usgas-week','aaagaspc-usgas-month'):
    x=next((x for s,x in pm.items() if s.startswith(p)),None)
    if x: print('RULES', x['slug'], '|', (x.get('description') or '').replace('\n',' ')[:1500])
x=next(x for s,x in pm.items() if s.startswith('cpc-btc-above-day')); print('FIELDS', json.dumps({k:v for k,v in x.items() if k not in('description',)})[:2500])
print('BOOK', json.dumps(get(f"{G}/v1/markets/{x['slug']}/book"))[:900])
want=collections.defaultdict(list)
for s in pm:
    k=key(s)
    if k: want[k[0]].append((s,k[1],k[2]))
pairs=[]
for ser,l in want.items():
    km=[];cur=''
    while True:
        v=get(f'{K}/markets?series_ticker={ser}&status=open&limit=1000&cursor={cur}')
        if not v: break
        km+=v['markets'];cur=v.get('cursor')
        if not cur: break
    idx=collections.defaultdict(list)
    for m in km:
        if m.get('strike_type')=='greater': idx[(m['event_ticker'],)].append(m)
    n=0
    for s,e,k in l:
        for m in idx[(e,)]:
            fs=float(m['floor_strike'])
            same = abs(fs-k)<1e-9 if 'GAS' in ser else (0<=k-fs<=0.0101 if k>5 else 0<=k-fs<=0.000101)
            if same: pairs.append((s,m['ticker'])); n+=1
    print(ser, 'polymarket', len(l), 'kalshi', len(km), 'same', n, '| events', sorted({e for _,e,_ in l})[:4], sorted({m['event_ticker'] for m in km})[:4])
print('pairs', len(pairs)); 
for s,t in pairs[:4]:
    m=get(f'{K}/markets/{t}')['market']; print('SAME?', s, t, m['title'], m.get('yes_sub_title'), (m['rules_primary'] or '')[:400])
fee=lambda c,p: c*p*(1-p)
def one(pr):
    s,t=pr
    try:
        b=get(f'{G}/v1/markets/{s}/book'); o=get(f'{K}/markets/{t}/orderbook'); 
        d=b.get('marketData',b); val=lambda x: float((x.get('px') or x.get('price') or {}).get('value') if isinstance(x.get('px') or x.get('price'),dict) else (x.get('px') or x.get('price')))
        bids=[(val(x),float(x.get('qty') or x.get('size'))) for x in d.get('bids') or []]; asks=[(val(x),float(x.get('qty') or x.get('size'))) for x in d.get('offers') or d.get('asks') or []]
        ob=o.get('orderbook_fp') or o['orderbook']; ky=[(float(a),float(q)) for a,q in ob.get('yes_dollars') or []]; kn=[(float(a),float(q)) for a,q in ob.get('no_dollars') or []]
        r=[]
        if asks and ky:   # YES on Polymarket, NO on Kalshi
            a=min(asks); y=max(ky); r.append(('pmYES+kNO',a[0],1-y[0],min(a[1],y[1])))
        if bids and kn:
            a=max(bids); y=max(kn); r.append(('pmNO+kYES',1-a[0],1-y[0],min(a[1],y[1])))
        return s,t,r
    except Exception as e: return s,t,str(e)[:100]
hit=0;tot=0;best=[];err=collections.Counter();t0=time.time();seen=collections.Counter()
while time.time()-t0<900 and pairs:
    with ThreadPoolExecutor(6) as ex:
        for s,t,r in ex.map(one,pairs[:260]):
            if isinstance(r,str): err[r]+=1; continue
            for side,p,k,q in r:
                tot+=1; g=1-p-k; net=g-fee(.0695,p)-fee(.07,k); netw=g-fee(.11,p)-fee(.07,k)
                if g>0: seen['gross']+=1
                if net>0: hit+=1; best.append((round(net,4),round(netw,4),s,t,side,round(p,3),round(k,3),q,int(time.time()-t0)))
    time.sleep(20)
print('checked',tot,'gross gap',seen['gross'],'after fees',hit,dict(err))
for b in sorted(best,reverse=True)[:40]: print(b)
print('distinct', len({(b[2],b[4]) for b in best}), 'worth over 1c at 0.11', sum(b[1]>.01 for b in best))
