import { expect, it } from "vitest";
import { readQuestion } from "../src/lib/quant/forecast";
import { prompt } from "../src/lib/agent/forecaster";

/** The real contest list, read without a token. Shows what the bot would work on now. */
it.skipIf(!process.env.LIVE)("reads the open contest questions", async () => {
  const res = await fetch("https://www.metaculus.com/api/posts/?tournaments=minibench&statuses=open&limit=50&include_description=true");
  expect(res.ok).toBe(true);
  const posts = (await res.json()).results as any[];
  const read = posts.map(readQuestion);
  console.log(`${posts.length} open, ${read.filter(Boolean).length} readable`, read.map((q) => q && `${q.type} · criteria ${q.criteria.length} · ${new Date(q.closes).toISOString()} · ${q.title}`));
  for (const q of read) if (q) expect(q.criteria.length).toBeGreaterThan(20);
  if (read[0]) console.log(prompt(read[0]).slice(-900));
  const me = await fetch("https://www.metaculus.com/api/users/me/");
  console.log("users/me without a token:", me.status, (await me.text()).slice(0, 120));
}, 60_000);
