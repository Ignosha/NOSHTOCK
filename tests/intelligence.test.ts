import { expect,it } from "vitest";
import {handles,coinBudget,promo,proposal,extra,breakout,track,optionsActivity} from "../src/lib/market/intelligence";
const bars=Array.from({length:22},(_,i)=>({t:Date.UTC(2025,0,i+1),o:10,c:11,h:12,l:9,v:100}));
it("recognizes a confirmed breakout and rejects volume spikes or unheld sells",()=>{
 expect(breakout(bars,13,.05,2,"LONG",false)).toBe("Buy");
 expect(breakout(bars,13,.05,8,"LONG",false)).toBe("HOLD");
 expect(breakout(bars,8,-.04,2,"AVOID",false)).toBe("HOLD");
 expect(breakout(bars,8,-.04,2,"AVOID",true)).toBe("Sell");
});
it("rounds XRP and BTC down to eight decimals",()=>{
 expect(coinBudget("5","100000")).toBe(.00005);
 expect(coinBudget("5","1.5")).toBe(3.33333333);
 expect(coinBudget("5","1.234567891")).toBe(0);
});
it("requires independent directional evidence",()=>{
 const s={fresh:true,held:false,flag:false,stance:"LONG",news:"BUY",move:.02,volume:2,insider:500,fund:2};
 expect(proposal(s)).toBe("Buy");
 for(const patch of [{flag:true},{fresh:false},{fund:-1},{news:"HOLD"},{insider:0}]) expect(proposal({...s,...patch})).toBe("HOLD");
});
it("validates social and disclosure input",()=>{
 expect(handles("@aa, AA")).toEqual(["aa"]);
 expect(()=>handles("a/b")).toThrow();
 expect(promo("GUARANTEED 100x")).toBe(true);
 expect(()=>extra("ats,XYZ,2025-01-01,feed,11,10","XYZ",Date.now())).toThrow();
 expect(extra("fund,XYZ,2025-01-01,A,10,12","XYZ",Date.now())).toHaveLength(1);
});
it("uses post-filing session returns and excludes zero open interest",()=>{
 expect(track([{filed:"2025-01-01"} as any],bars)[0].move).toBeCloseTo(.1);
 expect(optionsActivity([{volume:2000,openInterest:0} as any])).toEqual([]);
});
