import requests, re, time, numpy as np, pandas as pd, warnings; warnings.filterwarnings("ignore")
from concurrent.futures import ThreadPoolExecutor
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge
UA={"user-agent":"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36"}
def get(u,n=4):
    for k in range(n):
        try:
            r=requests.get(u,headers=UA,timeout=20)
            if r.ok: return r
            if r.status_code==404: return None
        except Exception: pass
        time.sleep(1.5*(k+1))
def names(p):
    h=get("https://en.wikipedia.org/wiki/"+p).text; h=h[h.find('id="constituents"'):]
    return sorted({m.upper().replace(".","-") for m in re.findall(r'(?:nasdaq\.com/market-activity/stocks/|nyse\.com/quote/XNYS:|nasdaq\.com/symbol/)([A-Za-z.\-]+)"',h)})
L=names("List_of_S%26P_500_companies"); M=names("List_of_S%26P_400_companies"); print("lists",len(L),len(M))
def load(s):
    r=get(f"https://query1.finance.yahoo.com/v8/finance/chart/{s}?range=10y&interval=1d")
    if not r: return s,None
    x=r.json()["chart"]["result"][0]; q=x["indicators"]["quote"][0]
    d=pd.DataFrame({k:q[k] for k in ["open","high","low","close","volume"]},index=pd.to_datetime(x["timestamp"],unit="s").normalize()).astype(float)
    a=x["indicators"].get("adjclose",[{}])[0].get("adjclose"); f=(pd.Series(a,index=d.index,dtype=float)/d.close) if a else 1.0; d["dv"]=d.close*d.volume
    for k in ["open","high","low","close"]: d[k]=d[k]*f
    return s,d[~d.index.duplicated()].dropna()
with ThreadPoolExecutor(6) as ex: D={s:d for s,d in ex.map(lambda s:load(s) if s else None,["SPY","^VIX"]+L+M) if d is not None and len(d)>300}
print("loaded",len(D)); spy=D.pop("SPY"); vix=D.pop("^VIX").close.reindex(spy.index).ffill()
P={k:pd.DataFrame({s:d[k] for s,d in D.items()}).reindex(spy.index) for k in ["open","high","low","close","dv"]}
C,O,H,Lo=P["close"],P["open"],P["high"],P["low"]; pc=C.shift(1)
TR=pd.DataFrame(np.maximum(np.maximum((H-Lo).values,(H-pc).abs().values),(Lo-pc).abs().values),index=C.index,columns=C.columns); ATR=TR.rolling(14).mean(); ADV=P["dv"].rolling(20).mean()
cut=pd.Timestamp("2021-07-01"); cost=.0007
# 1. Ways out of the same trades: strong stocks above their 200-day average.
sig=(C>C.rolling(200).mean())&(C/C.shift(126)>1.2)&(ADV>1e7); idx=np.arange(260,len(C)-64,5); c,o,h,l,a=[x.values for x in (C,O,H,Lo,ATR)]; S=sig.values; dates=C.index
rules={"hold 60 days":{}, "2.5 ATR chandelier":dict(ch=2.5), "half off at +1.5R":dict(ch=2.5,half=1), "time stop 10d":dict(ch=2.5,t=10), "all three":dict(ch=2.5,half=1,t=10), "4 ATR chandelier":dict(ch=4)}
def trade(i,j,ch=None,half=0,t=None):
    e=o[i+1,j]; A=a[i,j]
    if not(e>0 and A>0): return None
    R=2.5*A if ch is None else ch*A; hi=e; left=1.; got=0.; be=False
    for k in range(i+1,i+61):
        if not c[k,j]>0: return None
        if ch:
            st=max(hi-ch*A,e if be else -1)
            if l[k,j]<=st: return got+left*(min(st,o[k,j])/e-1)-2*cost,k-i
            if half and not be and h[k,j]>=e+1.5*R: got+=.5*1.5*R/e; left=.5; be=True
            if t and k-i==t and c[k,j]<e+.5*R: return got+left*(c[k,j]/e-1)-2*cost,k-i
        hi=max(hi,h[k,j])
    return got+left*(c[i+60,j]/e-1)-2*cost,60
for n,kw in rules.items():
    for lab,lo,hiD in [("to Jun21",dates[0],cut),("since",cut,dates[-1])]:
        rs=[trade(i,j,**kw) for i in idx if lo<=dates[i]<hiD for j in np.flatnonzero(S[i])[::3]]; rs=[r for r in rs if r]; x=np.array([r[0] for r in rs]); d=np.array([r[1] for r in rs])
        print(f"EXITS {n:20s} {lab:9s} n{len(x)} avg {100*x.mean():.2f}% won {100*(x>0).mean():.0f}% days {d.mean():.0f} per day in market {1e4*x.mean()/d.mean():.1f}bp worst1% {100*np.quantile(x,.01):.0f}%")
# 2. Machine learning, trained only on the past, judged on the next year.
ret=C.pct_change(); mk=spy.close
F={"m12_1":C.shift(21)/C.shift(252)-1,"m6":C/C.shift(126)-1,"m3":C/C.shift(63)-1,"m1":C/C.shift(21)-1,"w1":C/C.shift(5)-1,"d50":C/C.rolling(50).mean()-1,"d200":C/C.rolling(200).mean()-1,"vol20":ret.rolling(20).std(),"vol60":ret.rolling(60).std(),"hi52":C/C.rolling(252).max()-1,"volz":P["dv"].rolling(5).mean()/P["dv"].rolling(60).mean(),"adv":np.log(ADV),"rsi":ret.clip(lower=0).rolling(14).sum()/ret.abs().rolling(14).sum()}
mo=np.arange(260,len(C)-1,21); rows=[]
for i in mo:
    X=pd.DataFrame({k:v.iloc[i] for k,v in F.items()}); X["vix"]=vix.iloc[i]; X["mkt"]=mk.iloc[i]/mk.iloc[i-199:i+1].mean()-1
    X["y"]=(O.iloc[i+22]/O.iloc[i+1]-1) if i+22<len(O) else np.nan; X["i"]=i; X=X[ADV.iloc[i]>1e7]; rows.append(X.reset_index(names="s"))
A=pd.concat(rows).dropna(subset=["m12_1","y"]); A["yr"]=A.y-A.groupby("i").y.transform("mean"); fs=list(F)+["vix","mkt"]
out=[]
for y in range(2019,2027):
    te=A[pd.DatetimeIndex(dates[A.i]).year==y]
    if te.empty: continue
    tr=A[A.i<te.i.min()-21]; clip=tr.yr.clip(-.3,.3)
    if len(tr)<5000: continue
    g=np.mean([HistGradientBoostingRegressor(max_iter=150,learning_rate=.03,max_leaf_nodes=8,min_samples_leaf=400,l2_regularization=10,random_state=k).fit(tr[fs],clip).predict(te[fs]) for k in range(3)],0)
    mu,sg=tr[fs].mean(),tr[fs].std(); r=Ridge(1000).fit(((tr[fs]-mu)/sg).fillna(0),clip).predict(((te[fs]-mu)/sg).fillna(0)); out.append(te.assign(gb=g,ridge=r,mom=te.m6))
T=pd.concat(out)
def show(k,n=20):
    pick=T.sort_values(k,ascending=False).groupby("i").head(n); m=pick.groupby("i").y.mean(); w=pick.groupby("i").s.apply(set); turn=[1]+[len(b-a_)/n for a_,b in zip(w[:-1],w[1:])]; return m-np.array(turn)*2*cost
base=T.groupby("i").y.mean(); sp=pd.Series({i:spy.open.iloc[i+22]/spy.open.iloc[i+1]-1 for i in base.index})
def line(n,m):
    for lab,q in [("all",m),("since Jul21",m[dates[m.index]>=cut]),("last 12",m.iloc[-12:])]:
        e=(1+q).cumprod(); print(f"ML {n:26s} {lab:11s} {100*(e.iloc[-1]**(12/len(q))-1):6.1f}%/yr fall {100*(e/e.cummax()-1).min():.0f}% sharpe {q.mean()/q.std()*12**.5:.2f} beat the average stock in {100*(q>base.reindex(q.index)).mean():.0f}% of months, t {((q-base.reindex(q.index)).mean()/(q-base.reindex(q.index)).std()*len(q)**.5):.1f}")
line("SPY",sp); line("all stocks equally",base)
for k in ["gb","ridge","mom"]: line({"gb":"boosted trees top 20","ridge":"simple linear top 20","mom":"6-month strength top 20"}[k],show(k))
print("ML rank correlation by year",T.groupby(pd.DatetimeIndex(dates[T.i]).year).apply(lambda q:round(q.groupby("i").apply(lambda z:z.gb.corr(z.y,method="spearman")).mean(),3)).to_dict())
