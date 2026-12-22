import { recordShadow } from "./shadow";
import { getDaily, getQuote, news, sessionOpen } from "./market/yahoo";
import { computeSignal } from "./quant/signals";
import { readAccount } from "./desk";
import { store } from "./settings";
import { sweep } from "./agent/sweep";
import type { NewsItem } from "./market/types";

export function direction(title: string) {
  if (/\b(rumor|reportedly|may|might|could|expected|not|denies|preview)\b|\?/i.test(title)) return 0;
  const up = /\b(beats estimates|beats expectations|raises guidance|raises forecast|wins contract|receives FDA approval|earnings beat)\b/i.test(title);
  const down = /\b(misses estimates|misses expectations|cuts guidance|cuts forecast|recall|bankruptcy|earnings miss|lowers outlook)\b/i.test(title);
  return up === down ? 0 : up ? 1 : -1;
}

export function assess(items: NewsItem[], symbol: string, move: number, stance: string, held: boolean, now: number) {
  const sources = new Map<string,number>();
  for (const n of items) {
    if (n.related?.length !== 1 || n.related[0] !== symbol || !n.publisher?.trim() ||
        !(now >= n.publishedAt && now - n.publishedAt <= 3600000)) continue;
    const d = direction(n.title);
    if (!d) continue;
    if ([...sources.values()].some(x => x !== d)) return "HOLD";
    sources.set(n.publisher.trim().toLowerCase(), d);
  }
  if (sources.size < 2 || !Number.isFinite(move)) return "HOLD";
  const d = [...sources.values()][0];
  if (d === 1 && move >= .01 && stance === "LONG") return "BUY";
  if (d === -1 && move <= -.01 && stance === "AVOID" && held) return "SELL";
  return "HOLD";
}

type Row = {price?:number; symbol:string; title:string; publisher:string; at:number; action:string; reason:string};
export async function scanNews(cursor: number) {
  const account = await readAccount().catch(() => null);
  const held = new Set(account?.positions.filter(p => p.instrument === "equity" && p.quantity > 0).map(p => p.symbol));
  const pool = [...new Set([...held, ...store.settings().watchlist, ...sweep.rows().map(r => r.symbol)])];
  const queries = ["stock earnings", "company guidance", "FDA approval", "stock downgrade"];
  for (let i=0; i<3 && i<pool.length; i++) queries.push(pool[(cursor*3+i)%pool.length]);
  const feeds = await Promise.allSettled(queries.map(q => news(q, 12)));
  const items = feeds.flatMap(r => r.status === "fulfilled" ? r.value : [])
    .filter(n => n.related?.length === 1 && /^[A-Z]{1,5}$/.test(n.related[0]) &&
      n.publishedAt <= Date.now() && n.publishedAt > Date.now()-3600000 && direction(n.title))
    .sort((a,b) => b.publishedAt-a.publishedAt);
  const symbols = [...new Set(items.map(n => n.related![0]))].slice(0,6);
  const rows: Row[] = [];
  for (const symbol of symbols) {
    const n = items.find(x => x.related![0] === symbol)!;
    const row: Row = {symbol,title:n.title,publisher:n.publisher,at:n.publishedAt,action:"HOLD",reason:"Missing current regular-session US equity data"};
    rows.push(row);
    try {
      const [q, daily] = await Promise.all([getQuote(symbol),getDaily(symbol)]);
      if (q.symbol !== symbol || q.currency !== "USD" || q.instrumentType !== "EQUITY" ||
          !sessionOpen(q) || !(q.asOf >= n.publishedAt && Date.now()-q.asOf <= 120000 && q.asOf <= Date.now())) continue;
      const stance = computeSignal(symbol,daily.bars).stance;
      row.price=q.price;
      row.action = assess(items,symbol,q.changePct,stance,held.has(symbol),Date.now());
      row.reason = stance+" · "+(q.changePct*100).toFixed(2)+"% today · "+(held.has(symbol)?"held":"holding unconfirmed");
    } catch { /* retain HOLD */ }
  }
  return {rows, failed:feeds.filter(f=>f.status==="rejected").length, account:account?.venue, at:Date.now()};
}

let latest: Awaited<ReturnType<typeof scanNews>> | null = null;
export const radar = () => latest && Date.now()-latest.at < 120000 ? latest : null;
export function startRadar() {
  let stopped=false, busy=false, cursor=0;
  async function tick() {
    if (busy) return;
    busy=true;
    try {
      const result=await scanNews(cursor++).catch(()=>null);
      if (!stopped) {
        latest=result;
        await recordShadow(result?.rows ?? [],()=>!stopped).catch(()=>undefined);
      }
    } finally { busy=false; }
  }
  const initial=setTimeout(tick,3000);
  const repeat=setInterval(tick,60000);
  return () => { stopped=true; latest=null; clearTimeout(initial); clearInterval(repeat); };
}
