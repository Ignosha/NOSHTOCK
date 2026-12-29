import json, urllib.request
def get(u): return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent':'Mozilla/5.0'}), timeout=40))
v=get('https://www.metaculus.com/api/posts/?tournaments=minibench&statuses=open&limit=20&include_description=true')
print(v.get('count'), len(v['results']))
seen=set()
for p in v['results']:
    q=p.get('question') or {}
    print(p['id'], q.get('id'), q.get('type'), q.get('scheduled_close_time'), q.get('title'))
    if q.get('type') not in seen: seen.add(q.get('type')); print(json.dumps({k:x for k,x in q.items() if k not in('aggregations','my_forecasts')})[:3500]); print('POST KEYS', list(p))
v=get('https://www.metaculus.com/api/posts/?tournaments=33121&statuses=open&limit=5&include_description=true'); print('fall', v.get('count'), [ (p['question'] or {}).get('title') for p in v['results'] if p.get('question')])
v=get('https://www.metaculus.com/api/posts/?tournaments=minibench&statuses=resolved&limit=5&include_description=true'); print('resolved', v.get('count')); 
for p in v['results']:
    q=p.get('question') or {}; a=(q.get('aggregations') or {}); print(q.get('type'), q.get('resolution'), q.get('title'), json.dumps(a)[:600])
