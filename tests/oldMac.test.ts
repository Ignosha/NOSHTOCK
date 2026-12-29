import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { within } from "../src/lib/within";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]));

it("uses nothing that Safari 15 on an older Mac does not have", () => {
  const missing = /AbortSignal\.(timeout|any)|\.(toSorted|toReversed|toSpliced)\(|\b(Object|Map)\.groupBy|Promise\.withResolvers|Array\.fromAsync|\(\?<[=!]/;
  for (const f of files("src").filter((x) => /\.tsx?$/.test(x))) expect(readFileSync(f, "utf8").match(missing)?.[0], f).toBeUndefined();
});
it("gives up in time", async () => {
  const s = within(5);
  expect(s.aborted).toBe(false);
  await new Promise((r) => setTimeout(r, 30));
  expect(s.aborted).toBe(true);
});
