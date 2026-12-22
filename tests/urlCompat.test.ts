import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("boots with no URL.canParse and handles relative and invalid inputs", async () => {
  class LegacyURL extends URL {}
  Object.defineProperty(LegacyURL, "canParse", { configurable: true, value: undefined });
  vi.stubGlobal("URL", LegacyURL);
  await import("../src/urlCompat");
  expect(URL.canParse("https://example.org")).toBe(true);
  expect(URL.canParse("/path")).toBe(false);
  expect(URL.canParse("/path", "https://example.org")).toBe(true);
  expect(URL.canParse("https://[")).toBe(false);
  expect(URL.canParse("/path", "invalid")).toBe(false);
});

it("preserves the native parser", async () => {
  const parser = URL.canParse;
  await import("../src/urlCompat");
  expect(URL.canParse).toBe(parser);
});
