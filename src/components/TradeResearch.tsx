import {useState} from "react";
import {fmt} from "./ui";
import {XWatch} from "./XWatch";
import {getQuote,sessionOpen} from "../lib/market/yahoo";
import {groupTrades,research} from "../lib/market/whales";
import {getChain} from "../lib/market/cboe";
import {promo,breakout,extra,optionsActivity,proposal,track} from "../lib/market/intelligence";
import {store} from "../lib/settings";
import {readAccount} from "../lib/desk";
import {radar} from "../lib/newsRadar";
import {buildDossier} from "../lib/agent/dossier";

export type Draft={source:"news"|"breakout";side:"Buy"|"Sell"; at:number; scope:string; symbol:string; evidence:string[]};
export function TradeResearch({symbol,open,locked}:{symbol:string;open:(draft:Draft)=>void;locked:boolean}){
  const coin=symbol.endsWith("-USD");
  const [flag,setFlag]=useState(false);
  const [data,setData]=useState("");
  const [busy,setBusy]=useState(false);
  const [lines,setLines]=useState<string[]>([]);
  const [draft,setDraft]=useState<Draft>();
  async function run(){
    setBusy(true);setDraft(undefined);setLines([]);
    try{
      const settings=store.settings(),scope=store.accountScope(settings);
      const imports=extra(data,symbol,Date.now());
      const [forms,d,chain,account]=await Promise.all([
        coin?null:research(symbol,settings.secContact).catch(()=>null),
        buildDossier(symbol,{policy:store.policy(),equity:null,secContact:settings.secContact,withOptions:false}),
        coin?null:getChain(symbol).catch(()=>null),readAccount().catch(()=>null)
      ]);
      const q=await getQuote(symbol);
      const now=Date.now();
      const trades=groupTrades(forms?.trades??[]);
      const recent=trades.filter(r=>now-Date.parse(r.date)<=30*86400000&&now>=Date.parse(r.date)&&!r.planned);
      const insider=recent.reduce((n,r)=>n+(r.side==="Buy"?1:-1)*r.value,0);
      const prior=d.bars.filter(b=>b.t<now-86400000).slice(-20);
      const avg=prior.reduce((n,b)=>n+b.v,0)/20;
      const volume=prior.length===20&&avg>0?(q.dayVolume??0)/avg:0;
      const news=radar()?.rows.find(r=>r.symbol===symbol)?.action??"HOLD";
      const funds=imports.filter(r=>r.kind==="fund"&&r.age<=120);
      const fund=funds.reduce((n,r)=>n+Number(r.y)-Number(r.x),0);
      const alerts=optionsActivity(chain?.contracts??[]);
      const stance=d.signal?.stance??"UNFILLED";
      const warning=Math.abs(q.changePct)>=.15||volume>=5||imports.some(r=>r.kind==="event"&&r.age>=-2&&r.age<=1);
      const clean=coin||!!forms&&forms.failed===0&&!forms.ownership.some(f=>f.form==="4/A"&&now-Date.parse(f.filed)<30*86400000);
      const fresh=clean&&!!account&&q.symbol===symbol&&q.currency==="USD"&&(coin?q.instrumentType==="CRYPTOCURRENCY":q.instrumentType==="EQUITY"&&sessionOpen(q,now)===true)&&now>=q.asOf&&now-q.asOf<=60000;
      const held=!!account?.positions.some(p=>p.symbol===symbol&&p.instrument===(coin?"crypto":"equity")&&p.quantity>0);
      const confirmed=proposal({stance,news,move:q.changePct,fresh,volume,insider,fund,flag:warning||flag,held});
      const momentum=breakout(prior,q.price,q.changePct,volume,stance,held);
      const lowCoverage=d.news.ok&&d.news.value.filter(n=>n.related?.includes(symbol)&&n.publishedAt<=now&&now-n.publishedAt<604800000).length;
      const counter=momentum==="Buy"?(insider<0||fund<0||news==="SELL"):(insider>0||fund>0||news==="BUY");
      const allowMomentum=fresh&&!counter&&!flag&&!warning&&(coin||lowCoverage&&lowCoverage<=3)&&d.news.ok&&!d.news.value.some(n=>promo(n.title));
      const side=confirmed!=="HOLD"?confirmed:allowMomentum?momentum:"HOLD";
      const source=confirmed!=="HOLD"?"news":"breakout";
      const issuer=d.issuer.ok?d.issuer.value:null;
      const signals=[recent.length?Math.sign(insider):null,funds.length?Math.sign(fund):null,volume>=1?Math.sign(q.changePct):null,
        issuer?.netIncomeTTM!=null?Math.sign(issuer.netIncomeTTM):null,d.signal?.composite!=null?Math.sign(d.signal.composite):null].filter((v):v is number=>v!==null);
      const evidence=[
        "20-session breakout · "+momentum+" · "+(coin?"USD crypto pair":String(lowCoverage||0)+" tagged headlines sampled"),
        coin?"Insider filings do not apply to crypto":"Whale score · "+(signals.length>=3&&recent.length&&clean?Math.round(50+50*signals.reduce((a,b)=>a+b,0)/signals.length)+"/100":"insufficient data")+" · "+signals.length+"/5 factors",
        stance+" · news "+news+" · "+fmt.pct(q.changePct)+" today · "+fmt.num(volume)+"× 20-day volume",
        coin?"No on-chain wallet attribution":clean?"Form 4 net · "+fmt.usd(insider)+" over 30 days, excluding flagged plans":"SEC evidence incomplete or amended · check Whale Watch",
        funds.length?"Reported fund change · "+fmt.num(fund,0)+" shares":"Fund changes not supplied",
        coin?"Crypto volume is a market estimate":chain?"Unusual options · "+alerts.length+" shown · delayed, direction unknown":"Option chain unavailable",
        ...alerts.map(c=>c.occ+" · "+c.volume+" volume / "+c.openInterest+" open interest"),
        ...imports.map(r=>r.date+" · "+r.name+" · "+(r.kind==="event"?"catalyst":r.kind==="short"?"short float "+fmt.pct(+r.x/+r.y,1,false)+" · "+(avg>0?fmt.num(+r.x/avg):"—")+" days to cover":r.kind==="ats"?"ATS volume share "+fmt.pct(+r.x/+r.y,1,false):r.kind==="congress"?"disclosed "+r.x:"fund Δ "+fmt.num(+r.y- +r.x,0))),
        warning?"Extreme move, volume or nearby catalyst · HOLD":"No extreme-move or calendar veto from supplied inputs",
        ...(flag?["Social promotion warning · HOLD"]:[]),
        ...(!fresh?["Missing, stale, closed-session or incomplete account / filing data · HOLD"]:[]),
        ...track(trades,d.bars).slice(0,8).map(({r,move})=>r.owner+" · "+r.side+" filed "+r.filed+" · 20 sessions "+(move==null?"unscored":fmt.pct(move)))
      ];
      setLines([side.toUpperCase()+" · "+new Date(now).toLocaleTimeString(),...evidence]);
      if(side!=="HOLD")setDraft({source,side,at:now,scope,symbol,evidence});
    }catch(e){setLines(["HOLD · "+String(e)]);}finally{setBusy(false);}
  }
  return <section className="panel stack" style={{gap:10,overflowWrap:"anywhere"}}>
    <h3 className="h3">Trade research</h3>
    <XWatch symbol={symbol} onFlag={setFlag}/>
    {!coin&&<details><summary>Optional dated records</summary>
      <p>One comma-separated row per disclosure. Use YYYY-MM-DD. Use one quarter per fund. Imports stay in this view.</p>
      <pre style={{whiteSpace:"pre-wrap"}}>{["fund,TICKER,date,manager,priorShares,currentShares","congress,TICKER,date,filer,buy or sell","short,TICKER,date,source,shortShares,float","ats,TICKER,date,source,ATSshares,totalShares","event,TICKER,date,eventName"].join("\n")}</pre>
      <textarea disabled={busy||locked} className="input" aria-label="Research records" value={data} onChange={e=>{setData(e.target.value);setDraft(undefined);setLines([]);}}/>
    </details>}
    <button className="btn" disabled={busy||locked} onClick={run}>{busy?"Checking evidence…":"Analyze "+symbol}</button>
    <div className="faint">Stocks need an SEC contact in Settings. Insider and news agreement or a 20-session breakout for crypto and lightly covered shares can suggest a draft. Breakouts require 1.5× volume and model agreement. Review remaining context manually.</div>
    {lines.map((line,i)=><div key={i} className={i?"faint":"num"}>{line}</div>)}
    <details><summary>How to read the results</summary><p>Score averages available directional votes for insider flows, fund changes, above-average volume with price direction, earnings and momentum. It is not a probability. Option volume ≥500 and ≥2× open interest does not identify buyers. Historical moves use the open after filing through session 20, before costs. ATS activity does not identify investors.</p></details>
    {draft&&!flag&&<button className="btn primary" disabled={locked} onClick={()=>open(draft)}>Review {draft.side} limit order →</button>}
  </section>;
}
