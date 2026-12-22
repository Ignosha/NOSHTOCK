// Deliberately narrow interchange format. No credentials, transaction IDs or remote uploads.
export function positionsCsv(text:string){
  const [header,...lines]=text.trim().split(/\r?\n/);
  if(header.toLowerCase()!=="symbol,quantity,price"||!lines.length||lines.length>500)
    throw Error("Expected symbol,quantity,price and 1–500 long USD holdings.");
  const totals=new Map<string,number>();
  for(const line of lines){
    const [ticker,qty,price,...extra]=line.trim().toUpperCase().split(",");
    if(extra.length||!/^([A-Z]{1,5})(-[A-Z])?$/.test(ticker)||
       ![qty,price].every(s=>/^\d+(\.\d+)?$/.test(s)&&Number(s)>0&&Number(s)<=1e12))
      throw Error("Check symbol and positive decimal values on each line.");
    totals.set(ticker,(totals.get(ticker)??0)+Number(qty)*Number(price));
  }
  const total=Array.from(totals.values()).reduce((a,b)=>a+b,0);
  if(!(total>0)) throw Error("No market value.");
  return Array.from(totals,([symbol,value])=>({symbol,value,weight:value/total})).sort((a,b)=>b.value-a.value);
}

export function ownershipCsv(text:string){
  const [header,...lines]=text.trim().split(/\r?\n/);
  if(header.toLowerCase()!=="manager,symbol,prior,current" || !lines.length || lines.length>500)
    throw Error("Expected manager,symbol,prior,current and 1–500 rows.");
  const seen=new Set<string>();
  return lines.map(line=>{
    const [manager,symbol,before,after,...extra]=line.split(",").map(x=>x.trim());
    const id=(manager+","+symbol).toUpperCase();
    if(!manager||!/^([A-Z]{1,5})(-[A-Z])?$/.test(symbol)||extra.length||seen.has(id)||
      ![before,after].every(x=>/^\d{1,14}$/.test(x))) throw Error("Check manager, uppercase ticker, whole shares and duplicates.");
    seen.add(id);
    return {manager,symbol,change:Number(after)-Number(before)};
  }).sort((a,b)=>Math.abs(b.change)-Math.abs(a.change));
}
