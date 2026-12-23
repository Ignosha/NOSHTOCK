import re,glob,numpy as np,pandas as pd,warnings,sys; warnings.filterwarnings("ignore")
D={}
for f in sorted(glob.glob("/tmp/claude-tool-results/035422f3-3926-5cff-9b9c-e55573962ad3/*.txt")):
    if __import__("os").path.getsize(f)<8_000_000: continue
    t=open(f).read(); parts=re.split(r'\{"symbol":"([A-Z.\-]+)","interval":"day"',t)
    for k in range(1,len(parts)-2,2):   # the last symbol in a file is cut short
        rows=re.findall(r'"begins_at":"(\d{4}-\d\d-\d\d)[^{}]*?"open_price":"([\d.]+)","close_price":"([\d.]+)","high_price":"([\d.]+)","low_price":"([\d.]+)","volume":(\d+)([^{}]*)\}',parts[k+1])
        rows=[r for r in rows if "interpolated\":true" not in r[6] and r[0]<"2026-12-22"]
        if len(rows)>2000: D[parts[k]]=pd.DataFrame([[float(x) for x in r[1:6]] for r in rows],index=pd.to_datetime([r[0] for r in rows]),columns=["o","c","h","l","v"])
spy=D.pop("SPY"); idx=spy.index; P={k:pd.DataFrame({s:d[k] for s,d in D.items()}).reindex(idx) for k in "ochlv"}; O,C,H,L,V=[P[k] for k in "ochlv"]
print("stocks",C.shape[1],"days",len(idx),idx[0].date(),idx[-1].date()); names=list(C.columns); big=set(names[:0])
adv=(C*V).rolling(20).mean(); cut=pd.Timestamp("2022-07-01"); Bg=adv.iloc[-250:].mean(); large=[s for s in names if Bg[s]>5e8]; mid=[s for s in names if Bg[s]<=5e8]; print("large",len(large),"mid",len(mid))
risk=(spy.c>spy.c.rolling(200).mean())&(spy.c.rolling(50).mean()>spy.c.rolling(200).mean())
oo=O.shift(-2)/O.shift(-1)-1; so=spy.o.shift(-2)/spy.o.shift(-1)-1      # tomorrow's open to the open after
ret=C.pct_change(); mo6=C/C.shift(126)-1
def rsi(n): u=ret.clip(lower=0).rolling(n).sum(); return 100*u/ret.abs().rolling(n).sum()
r3=rsi(3); ma50=C.rolling(50).mean(); ma200=C.rolling(200).mean()
def stats(r):
    e=(1+r).cumprod(); y=len(r)/252; return f"{100*(e.iloc[-1]**(1/y)-1):6.1f}%/yr fall {100*(e/e.cummax()-1).min():4.0f}% sharpe {r.mean()/r.std()*252**.5 if r.std()>0 else 0:5.2f}"
def line(n,r):
    r=r.iloc[260:-2].fillna(0); print(f"PORT {n:46s}| to mid-22 {stats(r[r.index<cut])} | since {stats(r[r.index>=cut])} | 12mo {stats(r.iloc[-252:])}")
def port(n,W,every,cost,filt=False):
    w=W.copy(); keep=np.arange(len(w))%every==0; w[~keep]=np.nan
    if filt: w.loc[keep&~risk.values]=0
    w=w.ffill().fillna(0); t=w.diff().abs().sum(axis=1); line(n,(w*oo.fillna(0)).sum(axis=1)-t*cost); return w
line("Hold SPY",so); line("SPY only in an uptrend",so.where(risk,0)-risk.astype(int).diff().abs().fillna(0)*.0002)
def eq(M): return M.astype(float).div(M.sum(axis=1).replace(0,np.nan),axis=0).fillna(0)
for g,ns,cost in [("large",large,.0005),("mid",mid,.0015)]:
    m=mo6[ns]; rk=m.rank(axis=1,ascending=False)
    port(g+": hold all",eq(C[ns].notna()),21,cost); port(g+": strongest 10, monthly",eq(rk<=10),21,cost); port(g+": strongest 10 + market filter",eq(rk<=10),21,cost,True)
    dip=(rk<=len(ns)//3)&(r3[ns]<20)&(C[ns]>ma50[ns]); port(g+": strong stocks on a dip, weekly",eq(dip),5,cost); port(g+": dips + market filter",eq(dip),5,cost,True)
# exits on identical entries
TR=pd.DataFrame(np.maximum(np.maximum((H-L).values,(H-C.shift()).abs().values),(L-C.shift()).abs().values),index=idx,columns=names); A=TR.rolling(14).mean(); sig=((C>ma200)&(mo6>.2)&(adv>1e7)).values
o,c,h,l,a=[x.values for x in (O,C,H,L,A)]
rules={"hold 60 days":{}, "1.5 ATR stop, trail after +1R":dict(s=1.5,tr=1.5,after=1), "2.5 ATR trailing":dict(s=2.5,tr=2.5), "2.5 ATR + half off at 1.5R":dict(s=2.5,tr=2.5,half=1), "2.5 ATR + 10-day time stop":dict(s=2.5,tr=2.5,t=10), "4 ATR trailing":dict(s=4,tr=4)}
def trade(i,j,cost,s=None,tr=None,after=0,half=0,t=None):
    e=o[i+1,j]; x=a[i,j]
    if not(e>0 and x>0) or np.isnan(c[i+1:i+61,j]).any(): return None
    if s is None: return c[i+60,j]/e-1-2*cost,60
    hi=e; left=1.;got=0.;be=False; R=s*x
    for k in range(i+1,i+61):
        st=e-R
        if not after or hi>=e+R: st=max(st,hi-tr*x)
        if be: st=max(st,e)
        if l[k,j]<=st: return got+left*(min(st,o[k,j])/e-1)-2*cost,k-i
        if half and not be and h[k,j]>=e+1.5*R: got=.5*1.5*R/e;left=.5;be=True
        if t and k-i==t and c[k,j]<e+.5*R: return got+left*(c[k,j]/e-1)-2*cost,k-i
        hi=max(hi,h[k,j])
    return got+left*(c[i+60,j]/e-1)-2*cost,60
for n,kw in rules.items():
    out=[]
    for lab,lo,up in [("to mid-22",260,np.searchsorted(idx,cut)),("since",np.searchsorted(idx,cut),len(idx)-62)]:
        r=[trade(i,j,.0007,**kw) for i in range(lo,up,10) for j in np.flatnonzero(sig[i])]; r=[z for z in r if z]; x=np.array([z[0] for z in r]); d=np.array([z[1] for z in r]); out.append(f"{lab} n{len(x)} avg {100*x.mean():5.2f}% won {100*(x>0).mean():.0f}% held {d.mean():.0f}d per held day {1e4*x.sum()/d.sum():4.1f}bp worst1% {100*np.quantile(x,.01):.0f}%")
    print(f"EXIT {n:32s}| "+" | ".join(out))
# Big jumps on heavy volume, then drift against the average stock
vz=V/V.rolling(60).mean().shift(); base=oo.mean(axis=1)
for lab,M in [("jumped 5%+ on 2.5x volume",(ret>.05)&(vz>2.5)),("jumped 10%+ on 2.5x volume",(ret>.10)&(vz>2.5)),("fell 5%+ on 2.5x volume",(ret<-.05)&(vz>2.5))]:
    for g,ns,cost in [("large",large,.0005),("mid",mid,.0015)]:
        o2=[]
        for hz in (5,20,60):
            fw=O[ns].shift(-1-hz)/O[ns].shift(-1)-1; ex=fw.sub(fw.mean(axis=1),axis=0)-2*cost
            for t,mask in [("early",idx<cut),("since",idx>=cut)]:
                z=ex.where(M[ns])[mask].iloc[(260 if t=="early" else 0):]; q=z.mean(axis=1).dropna(); mm=q.groupby([q.index.year,q.index.month]).mean(); o2.append(f"{hz}d {t} {100*np.nanmean(z.values):5.2f}% (n{int(z.count().sum())}, t{mm.mean()/mm.std()*len(mm)**.5:4.1f})")
        print("JUMP",g,lab,"|"," | ".join(o2))
# Machine learning, trained only on the past
from sklearn.ensemble import HistGradientBoostingRegressor as HG
from sklearn.linear_model import Ridge
F={"m12":C.shift(21)/C.shift(252)-1,"m6":mo6,"m3":C/C.shift(63)-1,"m1":C/C.shift(21)-1,"w1":C/C.shift(5)-1,"d50":C/ma50-1,"d200":C/ma200-1,"v20":ret.rolling(20).std(),"v60":ret.rolling(60).std(),"hi":C/C.rolling(252).max()-1,"vz":V.rolling(5).mean()/V.rolling(60).mean(),"adv":np.log(adv),"rsi":rsi(14)}
rows=[]
for i in range(260,len(idx)-1,5):
    X=pd.DataFrame({k:v.iloc[i] for k,v in F.items()}); X["mkt"]=spy.c.iloc[i]/spy.c.iloc[i-199:i+1].mean()-1; X["mv"]=spy.c.pct_change().iloc[i-19:i+1].std(); X["y"]=(O.iloc[i+22]/O.iloc[i+1]-1) if i+22<len(O) else np.nan; X["i"]=i; rows.append(X.reset_index(names="s"))
Z=pd.concat(rows).dropna(subset=["m12","y"]); Z["yr"]=Z.y-Z.groupby("i").y.transform("mean"); fs=list(F)+["mkt","mv"]; res=[]
for y in range(2021,2027):
    te=Z[idx[Z.i].year==y]; tr=Z[Z.i<te.i.min()-22]; cl=tr.yr.clip(-.3,.3)
    g=np.mean([HG(max_iter=150,learning_rate=.03,max_leaf_nodes=8,min_samples_leaf=300,l2_regularization=10,random_state=k).fit(tr[fs],cl).predict(te[fs]) for k in range(3)],0); mu,sg=tr[fs].mean(),tr[fs].std()
    rd=Ridge(1000).fit(((tr[fs]-mu)/sg).fillna(0),cl).predict(((te[fs]-mu)/sg).fillna(0)); res.append(te.assign(gb=g,rd=rd,mom=te.m6))
T=pd.concat(res); ks=sorted(T.i.unique())
def ml(n,k):
    # four overlapping books, each rebalanced every 20 days
    out=[]
    for off in range(4):
        use=ks[off::4]; prev=set(); q=[]
        for i in use:
            z=T[T.i==i]; p=z if k is None else z.nlargest(10,k); s=set(p.s); q.append(p.y.mean()-(0 if k is None else 2*.001*len(s-prev)/len(s))); prev=s
        out.append(pd.Series(q,index=idx[use]))
    b=[pd.Series([T[T.i==i].y.mean() for i in ks[off::4]],index=idx[ks[off::4]]) for off in range(4)]
    f=lambda r:100*((1+r).prod()**(12.6/len(r))-1); ex=[x-y_ for x,y_ in zip(out,b)]
    print(f"ML {n:26s} all {np.mean([f(x) for x in out]):5.1f}%/yr, 2024-26 {np.mean([f(x[x.index.year>=2024]) for x in out]):5.1f}%/yr, edge over the average stock t {np.mean([e.mean()/e.std()*len(e)**.5 if e.std()>0 else 0 for e in ex]):4.1f}, beat it {100*np.mean([(e>0).mean() for e in ex]):.0f}% of months")
ml("average stock",None); ml("boosted trees, top 10","gb"); ml("simple linear, top 10","rd"); ml("6-month strength, top 10","mom")
sp=pd.Series({i:spy.o.iloc[i+22]/spy.o.iloc[i+1]-1 for i in ks}); print("ML SPY same months %.1f%%/yr"%np.mean([100*((1+sp.iloc[k::4]).prod()**(12.6/len(sp.iloc[k::4]))-1) for k in range(4)]))
print("ML rank skill by year",{int(y):round(float(q.groupby("i").apply(lambda z:z.gb.corr(z.y,method="spearman")).mean()),3) for y,q in T.groupby(idx[T.i].year)})
