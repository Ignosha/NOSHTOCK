import { getJson, netFetch } from "../http";
import { cikFor, headers } from "./sec";

type Filing = { form:string; filed:string; accession:string; url:string; xml:string };
type Recent = {form:string[]; filingDate:string[]; accessionNumber:string[]; primaryDocument:string[]};
export type Trade = Filing & {owner:string; date:string; side:"Buy"|"Sell"; shares:number; value:number; planned:boolean};
export type Report = {symbol:string; trades:Trade[]; ownership:Filing[]; failed:number; checked:number; at:number};

export function filings(cik:string, recent:Recent){
  const out:Filing[]=[];
  for(const [i,form] of recent.form.entries()){
    if(!/^(4|(?:SC )?13[DG]|SCHEDULE 13[DG])(\/A)?$/i.test(form)) continue;
    const accession=recent.accessionNumber[i];
    if(!/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    const root="https://www.sec.gov/Archives/edgar/data/"+Number(cik)+"/"+accession.replace(/-/g,"")+"/";
    const name=recent.primaryDocument[i]?.split("/").pop()??"";
    out.push({form,filed:recent.filingDate[i],accession,url:root+accession+"-index.html",
      xml:/^[\w.-]+\.xml$/i.test(name)?root+name:""});
  }
  return out;
}

export function trade(code:string,acquired:string,shares:string,price:string,date:string){
  const side=code==="P"&&acquired==="A"?"Buy":code==="S"&&acquired==="D"?"Sell":null;
  const value=Number(shares)*Number(price);
  if(!side || !(Number(shares)>0 && Number(price)>0 && Number.isFinite(value)) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return {side,shares:Number(shares),value,date} as const;
}

export function parseForm(xml:string,f:Filing,symbol:string):Trade[]{
  if(/<!DOCTYPE/i.test(xml)) throw Error("Unexpected XML");
  const doc=new DOMParser().parseFromString(xml,"application/xml");
  const field=(node:Document|Element,key:string)=>node.querySelector(key)?.textContent?.trim()??"";
  if(doc.querySelector("parsererror") || doc.documentElement.localName!=="ownershipDocument" ||
     field(doc,"issuerTradingSymbol").toUpperCase().replace("-",".")!==symbol.replace("-",".")) throw Error("Unverified filing");
  const owner=Array.from(doc.querySelectorAll("rptOwnerName"),n=>n.textContent?.trim()).filter(Boolean).join(", ")||"Unknown filer";
  const planned=/^(true|1)$/i.test(field(doc,"aff10b5One"));
  const rows:Trade[]=[];
  for(const node of Array.from(doc.querySelectorAll("nonDerivativeTransaction"))){
    const read=(key:string)=>field(node,key);
    const t=trade(read("transactionCode"),read("transactionAcquiredDisposedCode value"),read("transactionShares value"),read("transactionPricePerShare value"),read("transactionDate value"));
    if(t) rows.push({...f,...t,owner,planned});
  }
  return rows;
}

const cache=new Map<string,Trade[]>();
let busy=false;
let cooldown=0;
export async function research(raw:string,contact:string):Promise<Report>{
  const symbol=raw.trim().toUpperCase();
  if(!/^[A-Z]{1,5}([.-][A-Z])?$/.test(symbol)) throw Error("Enter a US ticker.");
  if(!/^\S+@\S+\.\S+$/.test(contact)) throw Error("Add your SEC contact email in Settings first.");
  if(busy || Date.now()<cooldown) throw Error("SEC scan already running or cooling down. Try again later.");
  busy=true;
  try{
    const {cik}=await cikFor(symbol,contact);
    const wait=()=>new Promise(resolve=>setTimeout(resolve,400));
    await wait();
    const reply=await getJson<{filings:{recent:Recent}}>("SEC EDGAR","https://data.sec.gov/submissions/CIK"+cik+".json",headers(contact));
    const all=filings(cik,reply.filings.recent);
    const forms=all.filter(x=>x.form==="4").slice(0,12);
    const trades:Trade[]=[];
    let failed=0;
    for(const f of forms){
      const key=symbol+f.accession;
      try{
        if(!cache.has(key)){
          if(!f.xml) throw Error("Missing XML");
          await wait();
          const res=await netFetch(f.xml,{headers:headers(contact)});
          if(res.status===429||res.status===403){cooldown=Date.now()+600000;throw Error("SEC access paused for ten minutes.");}
          if(!res.ok) throw Error("Missing filing");
          const rows=parseForm(await res.text(),f,symbol);
          if(cache.size>=500) cache.delete(cache.keys().next().value!);
          cache.set(key,rows);
        }
        trades.push(...cache.get(key)!);
      }catch(e){if(cooldown>Date.now()) throw e; failed++;}
    }
    return {symbol,trades,ownership:all.filter(x=>x.form!=="4").slice(0,8),failed,checked:forms.length-failed,at:Date.now()};
  }finally{busy=false;}
}

export function groupTrades(rows:Trade[]){
  const grouped=new Map<string,Trade>();
  for(const row of rows){
    const key=JSON.stringify([row.accession,row.date,row.side]);
    const prev=grouped.get(key);
    if(prev){prev.value+=row.value;prev.shares+=row.shares;}
    else grouped.set(key,{...row});
  }
  return [...grouped.values()].sort((a,b)=>b.date.localeCompare(a.date)||b.value-a.value);
}

export function clusters(rows:Trade[],now=Date.now()){
  const recent=rows.filter(r=>{const age=now-Date.parse(r.date);return age>=0&&age<30*86400000&&r.owner!=="Unknown filer";});
  return (["Buy","Sell"] as const).map(side=>{
    const set=new Set(recent.filter(t=>t.side===side).map(t=>t.owner.trim().toUpperCase()));
    return {side,count:set.size};
  }).filter(r=>r.count>=2);
}
