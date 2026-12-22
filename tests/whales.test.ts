import {it,expect,vi} from "vitest";
vi.mock("../src/lib/http",()=>({getJson:vi.fn(),netFetch:vi.fn(),SourceError:Error}));
import {filings,trade,groupTrades,clusters} from "../src/lib/market/whales";
const f=filings("0000320193",{form:["4"],filingDate:["2026-12-04"],accessionNumber:["0001234567-26-000001"],primaryDocument:["xslF345X05/form4.xml"]})[0];
it("uses the raw SEC filing rather than rendered HTML",()=>{
  expect(f.xml).toBe("https://www.sec.gov/Archives/edgar/data/320193/000123456726000001/form4.xml");
});
it("excludes gifts, grants, mismatched sides and missing prices",()=>{
  for (const code of ["G","A","M","F","S"]) expect(trade(code,"A","100","5","2026-12-01")).toBeNull();
  expect(trade("P","A","100","","2026-12-01")).toBeNull();
  expect(trade("S","D","100","3.50","2026-12-01")?.value).toBe(350);
});
it("combines purchase lots without confusing repeated reports with separate owners",()=>{
  const row={...f,...trade("P","A","15000","50","2026-12-01")!,owner:"A",planned:false};
  const list=groupTrades([row,row]);
  expect(list[0].value).toBe(1500000);
  const now=Date.parse("2026-12-10");
  expect(clusters([row,row],now)).toEqual([]);
  expect(clusters([row,{...row,owner:"B"}],now)).toEqual([{side:"Buy",count:2}]);
  expect(clusters([row,{...row,owner:"B"}],now+31*86400000)).toEqual([]);
});
