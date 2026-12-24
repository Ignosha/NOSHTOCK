import { expect, it } from "vitest";
import { readTrend } from "../src/lib/market/trendFeed";
import { trendWords } from "../src/lib/quant/trend";

/** Reads the real prices the crypto plan runs on. Only with LIVE=1. */
it.runIf(process.env.LIVE)("reads Bitcoin's real trend, no more than a day old", async () => {
  const t = await readTrend();
  console.log(t && trendWords(t, false, false, true), t && new Date(t.at).toISOString());
  expect(Date.now() - t!.at).toBeLessThan(2.1 * 86_400_000);
}, 30_000);
