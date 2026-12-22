import {getQuote, sessionOpen} from "./market/yahoo";

interface Observation {
  symbol:string; action:string; at:number; entry:number; mark?:number; completed?:number;
}
const key="noshtock.shadow.v1";
export function observations():Observation[]{
  try {
    const rows=JSON.parse(localStorage.getItem(key)??"[]");
    return Array.isArray(rows)?rows.filter(r=>r && typeof r.symbol==="string" && r.entry>0 && Number.isFinite(r.at)):[];
  } catch {return [];}
}
export async function recordShadow(signals:{symbol:string;action:string;price?:number}[], active:()=>boolean){
  const rows=observations();
  const now=Date.now();
  for(const s of signals){
    if(!s.price || !Number.isFinite(s.price) || s.price<=0 || !["BUY","SELL"].includes(s.action)) continue;
    if(rows.some(r=>r.symbol===s.symbol && now-r.at<86400000)) continue;
    rows.push({symbol:s.symbol,action:s.action,entry:s.price,at:now});
  }
  const due=rows.filter(r=>!r.completed && now-r.at>=86400000);
  for(const r of due.slice(0,4)){
    const q=await getQuote(r.symbol).catch(()=>null);
    if(q && q.symbol===r.symbol && sessionOpen(q) && q.asOf>=now-120000 && q.asOf<=Date.now() && q.price>0){
      r.mark=q.price;
      r.completed=q.asOf;
    } else {
      rows.splice(rows.indexOf(r),1);
      rows.push(r);
    }
  }
  if(active()) localStorage.setItem(key,JSON.stringify(rows.slice(-500)));
}
