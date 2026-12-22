import {it,vi,expect} from "vitest";
import { execute } from "../src/lib/desk";
import { store } from "../src/lib/settings";
const place=vi.hoisted(()=>vi.fn());
vi.mock("../src/lib/broker/robinhood",()=>({robinhood:{placeEquity:place,placeCrypto:place}}));
vi.mock("../src/lib/broker/fills",()=>({confirmFill:async()=>null}));
vi.mock("../src/lib/native",()=>({isDesktop:()=>false,nativeLedger:{append:async()=>{}},notify:async()=>{}}));
vi.mock("../src/lib/http",()=>({getJson:vi.fn(),SourceError:Error}));
vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn()}));
it("routes a synthetic order once and blocks rejected, stale and duplicate attempts",async()=>{
 const db=new Map();
 vi.stubGlobal("localStorage",{getItem:(k:string)=>db.get(k)??null,setItem:db.set.bind(db)});
 vi.spyOn(store,"settings").mockReturnValue({...store.settings(),venue:"robinhood",rhAccount:"test",rhRhsAccount:"123"});
 const d:any={intent:{venue:"robinhood",instrument:"equity",symbol:"TEST",id:"test-only",quantity:.025,limitPrice:200,side:"buy",orderType:"limit"},rules:[{id:"review",result:"GO"}],verdict:"GO",decidedAt:Date.now(),policyVersion:store.policy().version};
 const send=()=>execute({scope:store.accountScope(store.settings()),decision:d} as any,{override:false,by:"person"});
 place.mockResolvedValueOnce({id:"mock",state:"queued"});
 expect((await send()).ok).toBe(true);
 expect((await send()).ok).toBe(false);
 d.intent.id="second";place.mockResolvedValueOnce({id:"mock2",state:"rejected"});
 expect((await send()).ok).toBe(false);
 d.intent.id="third";d.decidedAt-=60000;
 expect((await send()).ok).toBe(false);
 expect(place).toHaveBeenCalledTimes(2);
 for(const symbol of ["XRP-USD","BTC-USD"]){
  d.intent={...d.intent,symbol,id:symbol,quantity:0.00000001,instrument:"crypto"}; d.decidedAt=Date.now();
  place.mockResolvedValueOnce({id:"simulated",state:"queued"});
  expect((await send()).ok).toBe(true);
  expect(place).toHaveBeenLastCalledWith(expect.objectContaining({symbol,quantity:"0.00000001",rhs_account_number:"123"}));
 }
 vi.stubGlobal("window",{dispatchEvent:vi.fn()});
 vi.spyOn(store,"settings").mockReturnValue({...store.settings(),venue:"paper"});
 d.intent.venue="paper";d.intent.quantity=1;d.inputs={quote:{price:1}};
 expect((await send()).ok).toBe(true);
 expect(place).toHaveBeenCalledTimes(4);
 vi.restoreAllMocks();vi.unstubAllGlobals();
});
