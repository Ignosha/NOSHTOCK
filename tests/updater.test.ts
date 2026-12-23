import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const calls: string[] = [];
const native = { newer: true, failed_before: false, idle: true };
vi.mock("../src/lib/native", async (real) => ({
  ...(await real<typeof import("../src/lib/native")>()),
  notify: vi.fn(async () => undefined),
  nativeUpdate: {
    check: async () => ({ current: "0.1.1", latest: "0.1.2", newer: native.newer, failed_before: native.failed_before, blocked: null }),
    download: async () => (calls.push("download"), "0.1.2"),
    install: async () => { calls.push("install"); throw new Error("macOS did not allow it."); },
    loaded: async () => null,
  },
}));
vi.mock("../src/lib/agent/autopilot", () => ({
  autopilot: { idle: () => native.idle, hold: () => (calls.push("hold"), () => calls.push("carry on")) },
}));
const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v) });
const { QUIET_MS, mayRestart, updater } = await import("../src/lib/updater");

it("restarts only when nothing trades and nobody is using the app", () => {
  expect(mayRestart(QUIET_MS, 0, true)).toBe(true);
  expect(mayRestart(QUIET_MS - 1, 0, true)).toBe(false);
  expect(mayRestart(QUIET_MS * 9, 0, false)).toBe(false);
});

it("skips a version that failed here, waits for orders, and carries on trading if the update fails", async () => {
  native.failed_before = true;
  await updater.check();
  expect(calls).toEqual([]);
  await updater.check(true);
  expect(updater.view().phase).toBe("ready");
  native.idle = false;
  await updater.install();
  expect(calls).toEqual(["download"]);
  native.idle = true;
  await updater.install();
  expect(calls).toEqual(["download", "hold", "install", "carry on"]);
  expect(updater.view().phase).toBe("error");
});

it("hands over every sign-in the app saves", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]));
  const code = files("src").filter((f) => /\.tsx?$/.test(f)).map((f) => readFileSync(f, "utf8"));
  const names = new Set<string>();
  for (const text of code) {
    for (const [, arg] of text.matchAll(/secrets\.set\(([^,]+),/g)) {
      const literal = arg!.startsWith('"') ? arg!.slice(1, -1) : [text, ...code].map((t) => t.match(new RegExp(`const ${arg} ?= ?"([^"]+)"`))?.[1]).find(Boolean);
      expect(literal, arg).toBeTruthy();
      names.add(literal!);
    }
  }
  const list = readFileSync("src-tauri/src/update.rs", "utf8").match(/const SECRETS[^=]+= \[([^\]]+)\]/)![1]!;
  expect(names.size).toBeGreaterThan(4);
  for (const n of names) expect(list).toContain(`"${n}"`);
});
