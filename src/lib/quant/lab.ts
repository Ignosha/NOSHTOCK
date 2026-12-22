import type { Bar } from "../market/types";

export function parseRule(text: string) {
  const m = text.trim().match(/^(?:buy when (?:the )?(?:price|close) (?:is )?above (?:the )?)?(\d{1,3})[- ]day (?:moving average|sma)(?: and sell (?:when )?below)?$/i);
  const days = Number(m?.[1]);
  if (!(days >= 2 && days <= 200)) throw Error("Try “Buy when price is above the 50-day moving average and sell below” (2–200 days).");
  return days;
}

// Signal uses only prior closes. All rules start at the same open.
export function compare(bars: Bar[], days: number, bps: number) {
  if (bars.length < 240 || bars.some((b,i) => ![b.t,b.o,b.c].every(Number.isFinite) ||
    b.o <= 0 || b.c <= 0 || (i && b.t <= bars[i-1].t))) throw Error("Need 240 ordered sessions with positive prices.");
  if (!Number.isInteger(days) || days<2 || days>200 || !Number.isFinite(bps) || bps<0 || bps>500) throw Error("Check rule and trading costs.");
  const split = 200 + Math.floor((bars.length-200)*.7);
  return [...new Set([0,20,50,200,days])].map(period => {
    function run(start:number,end:number) {
      let nav=1, peak=1, drawdown=0, held=false, changes=0;
      const path = [];
      for(let i=start;i<end;i++) {
        const want = !period || bars[i-1].c > bars.slice(i-period,i).reduce((sum,b)=>sum+b.c,0)/period;
        if(held!==want){nav*=1-bps/10000; changes++; held=want;}
        if(held) nav*=(i+1===end ? bars[i].c : bars[i+1].o)/bars[i].o;
        if(held && i+1===end){ nav*=1-bps/10000; changes++; }
        peak=Math.max(peak,nav);
        drawdown=Math.min(drawdown,nav/peak-1);
        path.push({t:i+1===end?bars[i].t:bars[i+1].t,v:nav});
      }
      return {net:nav-1,drawdown,changes,path};
    }
    return {period,train:run(200,split).net,test:run(split,bars.length)};
  });
}

// Resample whole trading days to preserve cross-asset co-movement.
export function shield(series: Bar[][], capital:number, shock:number) {
  if (!series.length || !Number.isFinite(capital) || capital<=0 || !Number.isFinite(shock) || shock < -1 || shock>1) throw Error("Invalid stress inputs");
  const maps=series.map(bars=>new Map(bars.filter(b=>Number.isFinite(b.c)&&b.c>0).map(b=>[new Date(b.t).toISOString().slice(0,10),b.c])));
  const dates=[...maps[0].keys()].filter(d=>maps.every(m=>m.has(d))).sort().slice(-253);
  if(dates.length<61) throw Error("Need at least 61 overlapping sessions.");
  const returns=maps.map(m=>dates.slice(1).map((d,i)=>m.get(d)!/m.get(dates[i])!-1));
  const sum=(xs:number[])=>xs.reduce((a,b)=>a+b,0);
  const vol=returns.map(xs=>{
    const mean=sum(xs)/xs.length;
    return Math.sqrt(252*sum(xs.map(x=>(x-mean)**2))/(xs.length-1));
  });
  if(vol.some(v=>!Number.isFinite(v)||v<=0)) throw Error("Missing price variation.");
  const inverse=vol.map(v=>1/v);
  const weights=inverse.map(x=>x/sum(inverse));
  const daily=returns[0].map((_,i)=>sum(returns.map((xs,j)=>xs[i]*weights[j])));
  let seed=379;
  const paths=Array.from({length:1000},()=>{
    let balance=capital;
    for(let i=0;i<21;i++){
      seed=seed*16807%2147483647;
      balance*=1+daily[Math.floor(seed/2147483647*daily.length)];
    }
    return balance;
  }).sort((a,b)=>a-b);
  return {weights,vol,low:paths[49],median:paths[499],high:paths[949],stress:capital*(1+shock),days:daily.length};
}

export function matchOrder(id:string, orders:any[]) {
  const rows=orders.filter(o=>o?.id===id);
  if(!id || rows.length!==1) return "Unverified";
  const o=rows[0];
  const filled=Number(o.cumulative_quantity), requested=Number(o.quantity);
  if (!(Number.isFinite(requested)&&requested>0&&Number.isFinite(filled)&&filled>=0&&filled<=requested) ||
    o.cumulative_quantity==null || o.cumulative_quantity==="" || (o.state==="filled" && filled!==requested)) return "Unverified";
  return String(o.state ?? "unknown")+" · "+filled+" / "+requested;
}

// Cap each simulated allocation by a position ceiling, average turnover and a
// per-name loss budget under a two-daily-standard-deviation adverse scenario.
export function riskBudget(bars:Bar[], capital:number, weight:number, vol:number, maxPosition:number, maxParticipation:number){
  const recent=bars.slice(-20);
  const price=recent.at(-1)?.c;
  if(!price || recent.length<20 || recent.some(b=>!Number.isFinite(b.v)||b.v<=0)) return null;
  const turnover=recent.reduce((s,b)=>s+b.c*b.v,0)/20;
  const adverse=Math.max(.01,2*vol/Math.sqrt(252));
  const allowed=Math.min(capital*weight,capital*maxPosition,capital*.005/adverse,turnover*maxParticipation);
  if(!Number.isFinite(allowed)||allowed<0) return null;
  const peak=Math.max(...bars.slice(-63).map(b=>b.c));
  const decline=price/peak-1;
  return {decline,shares:Math.floor(allowed/price),adverse};
}
