import {expect,it,vi} from "vitest";
vi.mock("../src/lib/http",()=>({getJson:vi.fn(),netFetch:vi.fn(),SourceError:Error}));
import {assess} from "../src/lib/newsRadar";
const pair=(title:string)=>["A","B"].map(publisher=>({publisher,title,publishedAt:1000,url:"",related:["XYZ"]}));
it("allows unfamiliar ticker research with matching coverage and price",()=>{
  expect(assess(pair("XYZ raises guidance"),"XYZ",.02,"LONG",false,2000)).toBe("BUY");
});
it("only signals sell for held shares",()=>{
  for(const held of [true,false]) expect(assess(pair("XYZ cuts guidance"),"XYZ",-.03,"AVOID",held,2000)).toBe(held?"SELL":"HOLD");
});
it("rejects stale, repeated, conflicting and speculative reports",()=>{
  const a=pair("XYZ raises guidance");
  for(const items of [[a[0],a[0]], [...a,...pair("XYZ cuts guidance")],pair("XYZ may win contract")])
    expect(assess(items,"XYZ",.03,"LONG",false,2000)).toBe("HOLD");
  expect(assess(a,"XYZ",.03,"LONG",false,5000000)).toBe("HOLD");
});
