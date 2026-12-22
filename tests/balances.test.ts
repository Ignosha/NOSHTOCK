import {it, expect} from "vitest";
import {rhPortfolio} from "../src/lib/broker/robinhood";
it("keeps broker buying power distinct from cash and pending deposits",()=>{
  expect(rhPortfolio({cash:{amount:"9.01"},buying_power:{buying_power:"2.85"},pending_deposits:"10"}))
    .toMatchObject({cash:9.01,buyingPower:2.85,pendingDeposits:10});
  expect(rhPortfolio({cash:" ",buying_power:false})).toMatchObject({cash:null,buyingPower:null});
});
