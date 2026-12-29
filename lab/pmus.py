import json, urllib.request, urllib.parse, collections, re, time
G='https://gateway.polymarket.us'; K='https://external-api.kalshi.com/trade-api/v2'
def get(u):
    for k in range(4):
        try: return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent':'Mozilla/5.0'}), timeout=40))
        except Exception as e: err=e; time.sleep(1.5*2**k)
    print('failed', u[:120], err)
allm={}
for c in ('climate','crypto','macro','finance'):
    o=0
    while True:
        v=get(f'{G}/v1/markets?active=true&closed=false&categories={c}&limit=500&offset={o}')
        if not v or not v['markets']: break
        for x in v['markets']: allm[x['slug']]=x
        o+=500
        if len(v['markets'])<500: break
    print(c, sum(x['category']==c for x in allm.values()))
fam=collections.defaultdict(list)
for s,x in allm.items(): fam[(x['category'], re.sub(r'\d{4}-\d\d-\d\d.*','<d>',s))].append(x)
for k,v in sorted(fam.items(), key=lambda a:-len(a[1]))[:70]:
    x=sorted(v,key=lambda x:x['endDate'])[0]; q=lambda k:(x.get(k) or {}).get('value')
    print(k, len(v), '|', x['slug'], '|', x['question'], '|', x['title'], '|', x['endDate'], q('bestBidQuote'), q('bestAskQuote'), x.get('feeCoefficient'))
for pat in ('high','btc','cpi','gas'):
    for x in [x for s,x in allm.items() if pat in s][:2]: print('RULES', x['slug'], '|', (x.get('description') or '')[:1100].replace('\n',' '))
for s in ('KXHIGHNY','KXHIGHMIA','KXBTC15M','KXBTCD','KXCPI','KXAAAGASW'):
    v=get(f'{K}/markets?series_ticker={s}&status=open&limit=3')
    for m in v['markets'][:2]: print('KALSHI', m['ticker'], '|', m['title'], '|', m.get('yes_sub_title'), '|', m.get('close_time'), m.get('yes_bid_dollars'), m.get('yes_ask_dollars'), '|', (m.get('rules_primary') or '')[:500], '|', (m.get('rules_secondary') or '')[:500])
