import requests, sys, datetime as d
from concurrent.futures import ThreadPoolExecutor
UA={"user-agent":"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36","accept":"application/json, text/plain, */*","origin":"https://www.nasdaq.com","referer":"https://www.nasdaq.com/"}
def day(x):
    for _ in range(3):
        try:
            r=requests.get(f"https://api.nasdaq.com/api/calendar/earnings?date={x}",headers=UA,timeout=12)
            if r.ok: return x,(r.json().get("data") or {}).get("rows") or []
        except Exception as e: err=str(e)[:80]
    return x,None
a=d.date(2017,1,3); days=[]
while a<d.date(2026,12,22):
    if a.weekday()<5: days.append(a.isoformat())
    a+=d.timedelta(1)
x,r=day("2026-10-29"); print("probe",r and len(r),r[:1] if r else None)
if r is None: sys.exit("Nasdaq did not answer")
bad=0
with ThreadPoolExecutor(12) as ex:
    for x,rows in ex.map(day,days):
        if rows is None: bad+=1; continue
        out=[]
        for q in rows:
            s=str(q.get("surprise") or ""); cap=str(q.get("marketCap") or "").replace("$","").replace(",","")
            try: float(s)
            except ValueError: continue
            if cap.isdigit() and int(cap)<4e8: continue
            out.append(f'{q["symbol"]}:{s}:{"P" if q.get("time")=="time-pre-market" else "A" if q.get("time")=="time-after-hours" else "U"}')
        for i in range(0,len(out),40): print("EV",x,",".join(out[i:i+40]))
print("missing days",bad,"of",len(days))
