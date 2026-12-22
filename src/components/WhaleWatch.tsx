import {useEffect,useState} from "react";
import {store} from "../lib/settings";
import {openExternal,notify} from "../lib/native";
import {research,groupTrades,clusters,type Report} from "../lib/market/whales";
import {fmt} from "./ui";

export default function WhaleWatch(){
  const [ticker,setTicker]=useState("AAPL");
  const [minimum,setMinimum]=useState("1000000");
  const [report,setReport]=useState<Report>();
  const [watch,setWatch]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const threshold=Number(minimum);
  const valid=minimum.trim()!=="" && Number.isFinite(threshold) && threshold>=0;
  useEffect(()=>{
    if(!watch || !valid) return;
    let active=true,running=false;
    const seen=new Set<string>();
    let baseline=false;
    async function scan(){
      if(running)return;
      running=true;
      setBusy(true);
      try{
        const result=await research(watch,store.settings().secContact);
        if(!active)return;
        setReport(result);setError("");
        const rows=groupTrades(result.trades).filter(r=>r.value>=threshold);
        const fresh=rows.filter(r=>!seen.has(r.accession));
        rows.forEach(r=>seen.add(r.accession));
        if(baseline && fresh.length) void notify("Whale Watch · "+watch,fresh.length+" newly observed insider transaction groups. Review the SEC filings.").catch(()=>setError("Desktop alerts unavailable."));
        if(!result.failed)baseline=true;
      } catch(e){if(active)setError(String(e));}
      finally{running=false;if(active)setBusy(false);}
    }
    void scan();
    const timer=setInterval(scan,300000);
    return ()=>{active=false;clearInterval(timer);};
  },[watch,threshold,valid]);
  const rows=report&&valid?groupTrades(report.trades).filter(r=>r.value>=threshold):[];
  return <section className="panel stack" style={{marginBottom:20,gap:12}}>
    <div className="spread"><h3 className="h3">Whale Watch</h3><span className="faint mono">SEC EDGAR · delayed</span></div>
    <div className="row" style={{flexWrap:"wrap"}}>
      <label>Ticker <input className="input mono" style={{width:110}} disabled={busy||!!watch} value={ticker} onChange={e=>{setTicker(e.target.value.toUpperCase());setReport(undefined);setError("");}}/></label>
      <label>Minimum USD <input className="input num" type="number" min="0" style={{width:155}} disabled={!!watch} value={minimum} onChange={e=>setMinimum(e.target.value)}/></label>
      <button className="btn primary" disabled={busy||!!watch||!valid} onClick={async()=>{
        setBusy(true);setError("");
        try{setReport(await research(ticker,store.settings().secContact));}
        catch(e){setError(String(e));}finally{setBusy(false);}
      }}>{busy?"Scanning…":"Scan filings"}</button>
      <button className="btn" disabled={busy||!valid} onClick={()=>setWatch(watch?"":ticker.trim())}>{watch?"Stop alerts":"Watch every 5 min"}</button>
    </div>
    <p className="faint">Latest 12 original Form 4 filings. Priced non-derivative P/S transactions grouped by filing, date and side. First scan sets the alert baseline. Alerts run only while Markets stays open. No orders are sent.</p>
    {error&&<div role="alert">{error}</div>}
    {report&&<>
      <div className="line"><strong>{report.symbol} · {report.checked} forms read · {report.failed} unavailable</strong><span>Last scan {fmt.time(report.at)}</span></div>
      {clusters(rows).map(c=><div className="note" key={c.side}>{c.side} cluster · {c.count} distinct filer names in the past 30 days above your threshold</div>)}
      {rows.length===0&&<p>No qualifying transactions in the forms read.</p>}
      {rows.map(r=><div className="line" key={r.accession+r.date+r.side}>
        <div><strong className={r.side==="Buy"?"v-GO":"v-NO-GO"}>{r.side} · {fmt.usd(r.value)}</strong> · {r.owner}
          <div className="faint">{fmt.num(r.shares)} shares · traded {r.date} · filed {r.filed}{r.planned?" · filing indicates 10b5-1 plan":""}</div></div>
        <button className="btn sm ghost" onClick={()=>openExternal(r.url)}>Form 4 ↗</button>
      </div>)}
      {!!report.ownership.length&&<details><summary>Ownership notices and amendments · review separately</summary>
        <p>These filings can revise earlier disclosures. No buy or sell direction inferred.</p>
        {report.ownership.map(f=><button className="btn sm" key={f.accession} onClick={()=>openExternal(f.url)}>{f.form} · {f.filed} ↗</button>)}
      </details>}
    </>}
  </section>;
}
