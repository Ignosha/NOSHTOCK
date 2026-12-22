import {useState} from "react";
import type {Nav} from "../App";
import {sweep} from "../lib/agent/sweep";
import {news} from "../lib/market/yahoo";
import {store} from "../lib/settings";
import {fmt} from "./ui";
import {promo} from "../lib/market/intelligence";

export default function Discovery({go}:{go:Nav}){
  const [busy,setBusy]=useState(false);
  const [rows,setRows]=useState<{symbol:string;move:number;count:number;adv:number}[]>([]);
  const [status,setStatus]=useState("Run a market sweep below first.");
  async function scan(){
    setBusy(true);setRows([]);
    try{
      const p=store.policy();
      const list=sweep.candidates({n:100,minAdv:5000000,minPrice:p.minPrice,minScore:p.minCompositeScore,maxAgeHours:24})
        .filter(r=>!r.etf&&r.changePct>=.02&&r.changePct<.15&&r.vol20!=null&&r.vol20<=p.maxAnnualVol).slice(0,12);
      let errors=0;
      for(const r of list){
        try{
          const items=await news(r.symbol,20);
          const hits=items.filter(n=>n.related?.includes(r.symbol)&&n.publishedAt<=Date.now()&&Date.now()-n.publishedAt<=7*86400000);
          if(hits.length>=1&&hits.length<=3&&!hits.some(n=>promo(n.title)))
            setRows(old=>[...old,{symbol:r.symbol,move:r.changePct,count:hits.length,adv:r.advDollars!}]);
        }catch{errors++;}
      }
      setStatus("Checked "+list.length+" recent sweep candidates · "+errors+" unavailable feeds");
    }finally{setBusy(false);}
  }
  return <section className="panel stack" style={{marginBottom:20}}>
    <div className="spread"><h3 className="h3">Under the radar</h3><button className="btn sm" disabled={busy} onClick={scan}>{busy?"Checking headlines…":"Find candidates"}</button></div>
    <p className="faint">Top 12 eligible sweep names · 2–15% gain · $5M+ average daily turnover · 1–3 tagged headlines in the past week from a sample of 20. A limited news sample cannot establish analyst coverage.</p>
    <span>{status}</span>
    {rows.map(r=><button className="btn ghost" key={r.symbol} onClick={()=>go({page:"symbol",symbol:r.symbol})}>{r.symbol} · {fmt.pct(r.move)} · {r.count} headlines · {fmt.compact(r.adv)} USD/day →</button>)}
  </section>;
}
