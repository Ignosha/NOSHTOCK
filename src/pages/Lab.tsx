import { useState } from "react";
import { Section, fmt, useAsync } from "../components/ui";
import { LineChart } from "../components/Chart";
import { compare, parseRule, shield, matchOrder, riskBudget } from "../lib/quant/lab";
import { getDaily } from "../lib/market/yahoo";
import { getChain, atmIv, expectedMove } from "../lib/market/cboe";
import { store } from "../lib/settings";
import { nativeLedger } from "../lib/native";
import { robinhood, rhData } from "../lib/broker/robinhood";
import { Research, ImportPanel } from "../components/ResearchTools";
import { compete } from "../lib/quant/research";
import type { Bar } from "../lib/market/types";

const date=(t:number)=>new Date(t).toISOString().slice(0,10);

function Replay({bars,days,cost}:{bars:Bar[];days:number;cost:number}) {
  const [cut,setCut]=useState(bars.length);
  const sample=bars.slice(0,cut);
  const results=compare(sample,days,cost);
  return <Section title="Strategy replay" aside={<span className="mono">{date(sample[cut-1].t)}</span>}>
    <LineChart height={205} points={sample.slice(-180).map(b=>({t:b.t,v:b.c}))}/>
    <div className="row">
      <button className="btn sm" disabled={cut<=240} onClick={()=>setCut(cut-1)}>← Day</button>
      <input aria-label="Replay through session" style={{flex:1}} type="range" min={240} max={bars.length} value={cut} onChange={e=>setCut(+e.target.value)}/>
      <button className="btn sm" disabled={cut===bars.length} onClick={()=>setCut(cut+1)}>Day →</button>
    </div>
    <p className="faint">Prior close above average enters at next open. Exit otherwise. After 200 warm-up sessions, the last 30% is tested separately. {cost} bps per side, including final exit. Price returns exclude taxes and dividends.</p>
    <table className="t"><thead><tr>{["Rule","First 70%","Test","vs hold","Test drawdown","Trades"].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{results.map(r=><tr key={r.period}><td>{r.period?r.period+" days":"Hold"} {r.period===days?"· yours":""}</td>
        <td>{fmt.pct(r.train)}</td><td>{fmt.pct(r.test.net)}</td><td>{fmt.pct(r.test.net-results[0].test.net)}</td>
        <td>{fmt.pct(r.test.drawdown)}</td><td>{r.test.changes}</td></tr>)}</tbody>
    </table>
  </Section>;
}

function Competition({symbol}:{symbol:string}){
  const run=useAsync(async()=>{
    const [d,spy]=await Promise.all([getDaily(symbol,"10y"),getDaily("SPY","10y")]);
    const c=compete(d.bars,spy.bars);
    if(!c) throw Error("Needs about five years of history.");
    return c;
  },[symbol]);
  const c=run.data;
  return <Section title="Strategy competition" aside={c&&<span className="faint">judged from {c.split}</span>}>
    {run.error?String(run.error):!c?"Running every strategy on live history…":<>
      <table className="t"><thead><tr>{["Strategy","Early Sharpe","Later return","Later worst fall","Later Sharpe"].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{c.rows.map(r=><tr key={r.name}><td>{r.name}{r.name===c.winner?" · picked":""}</td><td>{r.early?.toFixed(2)??"n/a"}</td><td>{fmt.pct(r.later.totalReturn)}</td><td>{fmt.pct(r.later.maxDrawdown)}</td><td>{r.later.sharpe?.toFixed(2)??"n/a"}</td></tr>)}</tbody></table>
      <p>{c.winner==="Buy and hold"?"Holding won the early period too.":c.heldUp?`${c.winner} won early and also beat holding later, on this one stock.`:`${c.winner} won early but did not beat holding later.`}</p>
    </>}
    <p className="faint">The pick uses only the early period. Fills at the next open, 5 bps per trade, no taxes or dividends. It does not change what Autopilot trades.</p>
  </Section>;
}

function Volatility({symbol}:{symbol:string}){
  const chain=useAsync(()=>getChain(symbol),[symbol]);
  return <Section title="Options · delayed Cboe" aside={<button className="btn sm" onClick={chain.reload}>Refresh</button>}>
    {chain.error || (chain.data ? chain.data.expirations.slice(0,6).map(exp=>{
      const c=chain.data!;
      const puts=c.contracts.filter(x=>x.expiration===exp&&x.delta!=null&&x.iv!=null&&Math.abs(x.delta+.25)<.08&&x.type==="put");
      const calls=c.contracts.filter(x=>x.expiration===exp&&x.delta!=null&&x.iv!=null&&Math.abs(x.delta-.25)<.08&&x.type==="call");
      const wing=(xs:typeof puts)=>xs.sort((a,b)=>Math.abs(Math.abs(a.delta!)-.25)-Math.abs(Math.abs(b.delta!)-.25))[0]?.iv;
      const p=wing(puts),a=wing(calls);
      return <div className="line num" key={exp}><span>{exp}</span><span>ATM {fmt.pct(atmIv(c,exp),1,false)}</span><span>Move {fmt.usd(expectedMove(c,exp)?.move)}</span><span>Skew {fmt.pct(p!=null&&a!=null?p-a:null)}</span></div>;
    }):"Reading options…")}
    <p className="faint">Skew compares put and call implied volatility near 25 delta.</p>
  </Section>;
}

function Orders(){
  const account=store.settings().rhAccount;
  const [message,setMessage]=useState("");
  async function reconcile(){
    try {
      if(!account || robinhood.state!=="connected") throw Error("Connect and select Robinhood first.");
      const [reply,records]=await Promise.all([robinhood.orders(account),nativeLedger.read(500)]);
      const data=rhData(reply);
      const orders=Array.isArray(data)?data:data?.orders??data?.results;
      if(!Array.isArray(orders)) throw Error("No recognized broker order list.");
      const ids=records.map(r=>JSON.parse(r.payload)).filter(r=>r.kind==="execution"&&r.venue==="robinhood"&&r.result?.brokerOrderId).map(r=>String(r.result.brokerOrderId));
      setMessage(ids.slice(-15).map(id=>id.slice(-8)+" · "+matchOrder(id,orders)).join("\n")||"No submitted orders found in the last 500 records.");
    } catch(e){setMessage(String(e));}
  }
  return <Section title="Equity fill check">
    <button className="btn" onClick={reconcile}>Compare receipts with Robinhood</button>
    <p className="faint">Snapshot of the selected account. Other accounts, missing orders and unsupported instruments remain unverified.</p>
    <div className="num" style={{whiteSpace:"pre-wrap"}}>{message}</div>
  </Section>;
}

export default function Lab(){
  const [symbols,setSymbols]=useState("SPY, QQQ, DIA");
  const [rule,setRule]=useState("Buy when price is above the 50-day moving average and sell below");
  const [amount,setAmount]=useState("10000");
  const [fee,setFee]=useState("10");
  const [shock,setShock]=useState("-20");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [result,setResult]=useState<{names:string[];bars:Bar[];days:number;cost:number;capital:number;stress:number;sizes:ReturnType<typeof riskBudget>[];risk:ReturnType<typeof shield>}>();
  async function run(){
    setBusy(true);setError("");setResult(undefined);
    try{
      const names=[...new Set(symbols.toUpperCase().split(",").map(s=>s.trim()))];
      if(names.length>8 || names.some(s=>!/^([A-Z]{1,5})(-[A-Z])?$/.test(s))) throw Error("Enter 1–8 US tickers separated by commas.");
      const days=parseRule(rule),capital=Number(amount),cost=Number(fee),stress=Number(shock)/100;
      if(!fee.trim()||!shock.trim()||capital<5||capital>5000000) throw Error("Enter $5–$5,000,000, costs and shock.");
      const series=await Promise.all(names.map(async name=>{
        const data=await getDaily(name,"5y");
        if(data.quote.currency!=="USD") throw Error("Only USD series are supported.");
        return data.bars.filter(b=>b.t<Date.now()-86400000);
      }));
      compare(series[0],days,cost);
      const risk=shield(series,capital,stress);
      const policy=store.policy();
      const sizes=series.map((b,i)=>riskBudget(b,capital,risk.weights[i],risk.vol[i],policy.maxPositionPct,policy.maxAdvParticipation));
      setResult({names,bars:series[0],days,cost,capital,stress,risk,sizes});
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  const r=result;
  function snapshot(){
    if(!r) return;
    // Only validated symbols and numeric scenario outputs are included.
    const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"><title>NOSHTOCK · Shield</title>
      <style>body{background:#10100f;color:#eee;margin:32px auto;padding:0 18px;max-width:620px;font:16px system-ui}h1{font:40px Georgia}b{color:#80de91}p{padding:14px 0;border-bottom:1px solid #383834}small{color:#bbb}</style>
      <b>NOSHTOCK / SHIELD</b><h1>${fmt.usd(r.capital)}</h1><small>Hypothetical · exported ${date(Date.now())} · USD</small>
      ${r.names.map((n,i)=>'<p>'+n+' · '+fmt.pct(r.risk.weights[i],1,false)+' · '+fmt.usd(r.capital*r.risk.weights[i])+'</p>').join("")}
      <p>${fmt.pct(r.stress)} scenario · ${fmt.usd(r.risk.stress)}</p>
      <p>21-day simulation · 5th / 50th / 95th percentiles<br>${[r.risk.low,r.risk.median,r.risk.high].map(x=>fmt.usd(x)).join(' / ')}</p>
      <small>1,000 historical resamples, daily rebalancing, no fees. Static snapshot. Actual losses can be larger.</small>`;
    const a=document.createElement("a");
    a.href=URL.createObjectURL(new Blob([html],{type:"text/html"}));
    a.download="NOSHTOCK-Shield.html";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  }
  return <div className="stack" style={{gap:24}}>
    <div><h1 className="page-title">Strategy Lab</h1><p className="page-sub">Research only · Yahoo daily prices · No orders or account changes</p></div>
    <section className="panel stack">
      <label>US tickers · first symbol drives replay<input className="input" value={symbols} onChange={e=>setSymbols(e.target.value)}/></label>
      <label>Moving average rule · 2–200 days<input style={{width:"100%"}} className="input" value={rule} onChange={e=>setRule(e.target.value)}/></label>
      <div className="row" style={{flexWrap:"wrap"}}>
        <label>Capital $ <input type="number" className="input num" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
        <label>Cost bps <input type="number" className="input num" value={fee} onChange={e=>setFee(e.target.value)}/></label>
        <label>Shock % <input type="number" className="input num" value={shock} onChange={e=>setShock(e.target.value)}/></label>
        <button className="btn primary" disabled={busy} onClick={run}>{busy?"Reading history…":"Run comparison →"}</button>
      </div>{error&&<div role="alert">{error}</div>}
    </section>
    {r&&<>
      <h2 className="serif">{r.names[0]} · last completed run</h2>
      <Competition symbol={r.names[0]}/>
      <Replay bars={r.bars} days={r.days} cost={r.cost}/>
      <Section title="Portfolio Shield · hypothetical basket">
        <p>{fmt.usd(r.capital)} · inverse volatility weights from {r.risk.days} aligned returns</p>
        {r.names.map((name,i)=><div key={name} className="line num"><strong>{name}</strong><span>Vol {fmt.pct(r.risk.vol[i],1,false)}</span><span>{fmt.pct(r.risk.weights[i],1,false)}</span><span>{fmt.usd(r.capital*r.risk.weights[i])}</span></div>)}
        <h3>Position limits · simulation</h3>
        <p className="faint">Whole shares using the latest historical close. Caps use your position and volume limits and a 0.5% basket loss budget per name for a two-standard-deviation daily shock (minimum 1%). Actual losses can exceed this estimate.</p>
        {r.sizes.map((x,i)=><div className="line num" key={i}><span>{r.names[i]}</span>{x?<><span className={x.decline<=-.1?"v-NO-GO":""}>{fmt.pct(x.decline)} from 63-session high</span><strong>{x.shares} shares</strong></>:"Missing volume"}</div>)}
        <button className="btn sm" onClick={snapshot}>Export phone snapshot</button>
        <p>Uniform {fmt.pct(r.stress)} shock → {fmt.usd(r.risk.stress)}</p>
        <div className="line num"><span>5th {fmt.usd(r.risk.low)}</span><span>Median {fmt.usd(r.risk.median)}</span><span>95th {fmt.usd(r.risk.high)}</span></div>
        <p className="faint">1,000 simulated 21-session paths resample joint daily returns with replacement. Daily rebalancing, no costs. Percentiles are scenarios and can miss unprecedented losses.</p>
      </Section>
      <Volatility symbol={r.names[0]}/><Research symbol={r.names[0]}/>
    </>}
    <ImportPanel/>
    <Orders/>
  </div>;
}
