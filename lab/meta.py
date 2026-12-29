import json, urllib.request, time
G='https://gateway.polymarket.us'
def get(u):
    try: return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent':'Mozilla/5.0'}), timeout=40))
    except Exception as e: return repr(e)+' '+(e.read().decode()[:200] if hasattr(e,'read') else '')
now=int(time.time()); nxt=(now//3600+1)*3600; past=(now//3600)*3600
f=lambda t: time.strftime('%Y-%m-%d-%H%Mz',time.gmtime(t))
K=get('https://external-api.kalshi.com/trade-api/v2/markets?series_ticker=KXBTCD&min_close_ts=%d&max_close_ts=%d&limit=1000'%(nxt-60,nxt+60)); print('kalshi next hour', len(K['markets']), [ (m['ticker'],m['floor_strike'],m['yes_bid_dollars'],m['yes_ask_dollars']) for m in K['markets'] if 0.05<float(m['yes_ask_dollars'])<0.95][:8])
m=[m for m in K['markets'] if 0.05<float(m['yes_ask_dollars'])<0.95][0]; st=round(m['floor_strike']+.01)
for s in (f'cpc-btc-above-hr-{f(nxt)}-{st}', f'cpc-btc-above-hr-{f(past)}-{st}', 'cpceth-eth-above-day-2026-12-29-1600','cpc-btc-above-hr-2026-12-29-2200z-49000','aaagaspc-usgas-day-2026-12-28-gt3pt3000','aaagaspc-usgas-week-2027-01-04-gt3pt3400'):
    print('==',s); v=get(f'{G}/v1/market/slug/{s}'); 
    if isinstance(v,dict): d=v.get('market',v); print(list(v)[:5], {k:d.get(k) for k in('ep3Status','closed','status','endDate')}, json.dumps(d.get('assetPriceTerms'))[:420], (d.get('description') or '')[:160])
    else: print(v)
    for e in ('settlement','bbo'): print(e, json.dumps(get(f'{G}/v1/markets/{s}/{e}'))[:700])
