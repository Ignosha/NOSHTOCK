import { expect, it } from "vitest";
import { getDaily } from "../src/lib/market/yahoo";
import { trendOf, trendWords } from "../src/lib/quant/trend";

/** Reads the real prices the crypto plan runs on. Only with LIVE=1. */
it.runIf(process.env.LIVE)("reads Bitcoin's real trend", async () => {
  const t = trendOf((await getDaily("BTC-USD", "1y")).bars);
  console.log(t && trendWords(t, false), t && new Date(t.at).toISOString());
  expect(t).not.toBeNull();
}, 30_000);
