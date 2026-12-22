import {useEffect,useState} from "react";
import {netFetch} from "../lib/http";
import {secrets,openExternal} from "../lib/native";
import {handles,promo} from "../lib/market/intelligence";

const key="noshtock.x.read";
type Post={id:string;text:string;created_at:string;name:string};
async function fetchPosts(names:string[],symbol:string){
  const token=await secrets.get(key);
  if(!token)throw Error("Save an X API bearer token first.");
  const get=async(path:string)=>{
    const r=await netFetch("https://api.x.com/2/users/"+path,{headers:{Authorization:"Bearer "+token},redirect:"error"});
    if(!r.ok)throw Error("X request failed ("+r.status+"). Monitoring stopped.");
    const reply=await r.json();
    if(reply.errors?.length)throw Error("Incomplete X response.");
    return reply.data;
  };
  const posts:Post[]=[];
  for(const name of names){
    const user=await get("by/username/"+name);
    if(!/^\d+$/.test(user?.id))throw Error("Unknown handle.");
    const data=await get(user.id+"/tweets?max_results=10&exclude=retweets,replies&tweet.fields=created_at");
    for(const p of data??[]){
      const age=Date.now()-Date.parse(p.created_at);
      if(age>=0&&age<=86400000&&/^\d+$/.test(p.id)&&typeof p.text==="string"&&p.text.toUpperCase().match(/\$[A-Z][A-Z.-]*/g)?.includes("$"+symbol.replace(/-USD$/,"")))
        posts.push({...p,name});
    }
  }
  return posts;
}

export function XWatch({symbol,onFlag}:{symbol:string;onFlag:(flag:boolean)=>void}){
  const [input,setInput]=useState("");
  const [token,setToken]=useState("");
  const [active,setActive]=useState(false);
  const [status,setStatus]=useState("");
  const [posts,setPosts]=useState<Post[]>([]);
  const [paste,setPaste]=useState("");
  const flagged=promo(paste)||posts.some(p=>promo(p.text));
  useEffect(()=>{onFlag(flagged);},[flagged,onFlag]);
  useEffect(()=>{
    if(!active)return;
    let stopped=false,timer=0;
    async function refresh(){
      try{
        const data=await fetchPosts(handles(input),symbol);
        if(stopped)return;
        setPosts(data);setStatus(data.length+" matching posts · "+new Date().toLocaleTimeString());
        timer=window.setTimeout(refresh,900000);
      }catch(e){if(!stopped){setStatus(String(e));setActive(false);}}
    }
    void refresh();
    return ()=>{stopped=true;clearTimeout(timer);};
  },[active,input,symbol]);
  return <details>
    <summary>X watch · optional</summary>
    <p>Latest 10 original posts per account every 15 minutes while this symbol is open. Filters for ${symbol.replace(/-USD$/,"")} mentions in the last 24 hours. X API usage may cost money.</p>
    <input className="input" type="password" autoComplete="off" placeholder="X API bearer token" value={token} onChange={e=>setToken(e.target.value)}/>
    <button className="btn sm" disabled={!token.trim()||active} onClick={()=>secrets.set(key,token.trim()).then(()=>{setToken("");setStatus("Saved in OS keychain.");}).catch(()=>setStatus("Unable to save token."))}>Save</button>
    <button className="btn sm" disabled={active} onClick={()=>secrets.remove(key).then(()=>{setToken("");setStatus("Token removed.");}).catch(()=>setStatus("Check keychain."))}>Forget</button>
    <input className="input" placeholder="@handle, @handle" disabled={active} value={input} onChange={e=>{setInput(e.target.value);setPosts([]);setStatus("");}}/>
    <button className="btn sm" onClick={()=>setActive(!active)}>{active?"Stop":"Start X monitoring"}</button>
    <p>{status}</p>
    {posts.map(p=><p key={p.id}><button className="btn sm" onClick={()=>openExternal("https://x.com/"+p.name+"/status/"+p.id)}>@{p.name} ↗</button> {p.text}</p>)}
    <textarea className="input" value={paste} placeholder="Or paste a post for a free language check" onChange={e=>setPaste(e.target.value)}/>
    <p>{flagged?"Promotion warning · refresh research after reviewing":"Posts are unverified. Social activity cannot authorize trades."}</p>
  </details>;
}
