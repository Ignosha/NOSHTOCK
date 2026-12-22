import { expect, it, vi } from "vitest";
import { reviewAlerts } from "../src/lib/broker/robinhood";
vi.mock("../src/lib/http",()=>({netFetch:vi.fn()}));
it("requires explicit clean checks from the broker",()=>{
  expect(reviewAlerts({data:{order_checks:{}}})).toEqual([]);
  for(const response of [null,{}, {data:{}},{order_checks:[]},{order_checks:{},approved:false},
    {order_checks:{},alerts:[],warnings:["warning"]},{order_checks:{alert_type:"blocked"}}])
    expect(reviewAlerts(response).length).toBeGreaterThan(0);
});
