import type { Bar } from "./types";
import type { Trade } from "./whales";
import type { OptionContract } from "./cboe";

export const promo=(text:string)=>/\b(guaranteed|risk.free|pump|100x|moonshot|insider tip|buy now|can't lose)\b/i.test(text);
export function handles(input:string){
  const names=[...new Set(input.toLowerCase().split(/[,\s]+/).filter(Boolean).map(x=>x.replace(/^@/,"")))];
  if(!names.length||names.length>5||names.some(x=>!/^\w{1,15}$/.test(x)))throw Error("Enter 1–5 public handles.");
  return names;
}

export function optionsActivity(contracts:OptionContract[]){
  return contracts.filter(c=>c.volume>=500&&c.openInterest>0&&c.volume>=2*c.openInterest)
    .sort((a,b)=>b.volume-a.volume).slice(0,5);
}

export function track(rows:Trade[],bars:Bar[]){
  return rows.map(r=>{
    const i=bars.findIndex(b=>new Date(b.t).toISOString().slice(0,10)>r.filed);
    const move=i>=0&&bars[i+19]&&bars[i].o>0 ? bars[i+19].c/bars[i].o-1:null;
    return {r,move};
  });
}

export function extra(text:string,ticker:string,now:number){
  const rows=text.trim().split(/\r?\n/).filter(Boolean);
  if(rows.length>200)throw Error("Maximum 200 rows.");
  const keys=new Set<string>();
  return rows.map(line=>{
    const [kind,symbol,date,name,x,y,...rest]=line.split(",").map(v=>v.trim());
    const stamp=Date.parse(date);
    if(!["fund","congress","short","ats","event"].includes(kind)||symbol!==ticker||!name||
      !Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==date||rest.length||
      (kind!=="event"&&stamp>now))throw Error("Check data type, ticker, date and columns.");
    const key=[kind,date,name.toLowerCase()].join("|");
    if(keys.has(key))throw Error("Duplicate record.");
    keys.add(key);
    if(kind==="event" && x!==undefined) throw Error("Event requires four columns.");
    if(kind==="congress"&&(!["buy","sell"].includes(x)||y!==undefined))throw Error("Use buy or sell.");
    if(!["event","congress"].includes(kind)&&(![x,y].every(v=>/^\d{1,14}$/.test(v))||
      (kind!=="fund"&&(+y===0||+x>+y))))throw Error("Check share counts.");
    return {kind,date,name,x,y,age:(now-stamp)/86400000};
  }).sort((a,b)=>a.date.localeCompare(b.date));
}

export function proposal(s:{stance:string;news:string;move:number;fresh:boolean;volume:number;insider:number;fund:number;flag:boolean;held:boolean}){
  if(!s.fresh||s.flag||![s.move,s.volume,s.insider,s.fund].every(Number.isFinite)||s.volume<1)return "HOLD";
  if(s.news==="BUY"&&s.stance==="LONG"&&s.move>=.01&&s.insider>0&&s.fund>=0)return "Buy";
  if(s.news==="SELL"&&s.stance==="AVOID"&&s.move<=-.01&&s.insider<0&&s.fund<=0&&s.held)return "Sell";
  return "HOLD";
}

export function breakout(bars:Bar[], price:number, move:number, volume:number, stance:string, held:boolean){
  const prior=bars.slice(-20);
  if(prior.length!==20||![price,move,volume].every(Number.isFinite)||price<=0||volume<1.5||volume>=5||Math.abs(move)>=.15) return "HOLD";
  if(stance==="LONG" && move>=.02 && price>Math.max(...prior.map(x=>x.h))) return "Buy";
  if(held&&stance==="AVOID"&&move<=-.02&&price<Math.min(...prior.map(x=>x.l)))return "Sell";
  return "HOLD";
}

export function coinBudget(usd:string,limit:string){
  if(!/^\d{1,10}(\.\d{1,2})?$/.test(usd)||!/^\d{1,10}(\.\d{1,8})?$/.test(limit))return 0;
  const scaled=(s:string)=>BigInt(s.split(".")[0]+(s.split(".")[1]??"").padEnd(8,"0"));
  const px=scaled(limit);
  if(!px)return 0;
  const n=scaled(usd)*100000000n/px;
  const result=Number(n)/1e8;
  return n<=BigInt(Number.MAX_SAFE_INTEGER)&&scaled(result.toFixed(8))===n?result:0;
}
