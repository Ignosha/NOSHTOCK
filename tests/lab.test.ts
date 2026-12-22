import {expect,it} from "vitest";
import {compare,matchOrder,parseRule,shield} from "../src/lib/quant/lab";
const bars=Array.from({length:500},(_,i)=>({t:1600000000000+i*86400000,o:100+i,h:102+i,l:99+i,c:101+i,v:1000}));
it("accepts only supported language",()=>{
  expect(parseRule("Buy when price is above the 50-day moving average and sell below")).toBe(50);
  expect(()=>parseRule("buy everything")).toThrow();
});
it("accounts for both entry and exit costs",()=>{
  const a=compare(bars,30,0), b=compare(bars,30,10);
  expect(a[0].test.net).toBeCloseTo(600/510-1);
  expect(a[1].test.net).toEqual(a[0].test.net);
  expect(b[1].test.net).toBeCloseTo(600/510*.999**2-1);
  expect(()=>compare([],30,0)).toThrow();
});
it("aligns periods, reproduces scenarios and normalizes allocations",()=>{
  const series=[bars,bars.slice(20)];
  const x=shield(series,5000000,-.2);
  expect(x.weights).toEqual([.5,.5]);
  expect(x.stress).toBe(4000000);
  expect(x.high).toBeGreaterThanOrEqual(x.low);
  expect(shield(series,5000000,-.2)).toEqual(x);
  expect(()=>shield([bars.slice(0,50)],5,-.2)).toThrow();
});
it("never infers a fill from an acknowledgement or inconsistent quantities",()=>{
  const o={id:"a",state:"filled",quantity:"10",cumulative_quantity:"4"};
  expect(matchOrder("a",[o])).toBe("Unverified");
  expect(matchOrder("a",[{...o,state:"partially_filled"}])).toContain("4 / 10");
  expect(matchOrder("a",[])).toBe("Unverified");
});
import {positionsCsv,ownershipCsv} from "../src/lib/quant/imports";
it("combines duplicate long positions and rejects malformed holdings",()=>{
  expect(positionsCsv("symbol,quantity,price\nA,1,2\nA,1,2\nB,2,2")[0].weight).toBe(.5);
  expect(()=>positionsCsv("symbol,quantity,price\nA,-1,3")).toThrow();
  expect(ownershipCsv("manager,symbol,prior,current\nFund,XYZ,40,20")[0].change).toBe(-20);
});
import {riskBudget} from "../src/lib/quant/lab";
it("caps simulated allocations and avoids inventing liquidity",()=>{
  expect(riskBudget(bars,5,1,.2,.1,.01)?.shares).toBe(0);
  expect(riskBudget(bars,5000000,1,.2,.1,.01)?.shares).toBeLessThan(11);
  expect(riskBudget([],5,1,.2,.1,.01)).toBeNull();
});
