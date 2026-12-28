import { afterEach, describe, expect, it, vi } from "vitest";

const memory = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => memory.set(k, v), removeItem: (k: string) => memory.delete(k) });
vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => undefined, removeEventListener: () => undefined });
const executed: any[] = [];
let judged = 0;
let live: any = {};
vi.mock("../src/lib/desk", async (real) => ({
  ...(await real<typeof import("../src/lib/desk")>()),
  prepare: async (intent: any) => {
    judged++;
    live.during?.();
    return { scope: "paper", signal: { vol20: live.vol }, contract: null, optionId: null, decision: { intent, verdict: live.verdict, rules: live.verdict === "GO" ? [] : [{ label: "Buying hours", result: live.verdict }], receipt: "r2", policyVersion: 1, decidedAt: Date.now(), inputs: { quote: { price: live.price }, equity: live.equity, dayStartEquity: live.start } } };
  },
  execute: async (p: any, o: any) => (executed.push([p, o]), { ok: true, message: "sent" }),
}));
vi.mock("../src/lib/native", async (real) => ({ ...(await real<typeof import("../src/lib/native")>()), notify: async () => undefined, nativeLedger: { append: async () => undefined, read: async () => [] } }));

const { DEFAULT_HELD, expired, heldLimits, recheckable, whyNot } = await import("../src/lib/agent/heldOrders");
const { autopilot, heldPass } = await import("../src/lib/agent/autopilot");
const { DEFAULT_SETTINGS, settingsAfterLogin, store } = await import("../src/lib/settings");

const good = { verdict: "GO" as const, failing: [], notional: 2, firstPrice: 100, price: 100.2, equity: 40, dayStartEquity: 40, vol: 0.5 };
let n = 0;
function held(o: { symbol?: string; origin?: string; side?: string; age?: number; chat?: boolean; mode?: string } = {}) {
  store.saveSettings({ ...DEFAULT_SETTINGS, autonomy: "autopilot", held: { ...DEFAULT_HELD, mode: (o.mode ?? "on") as any } });
  live = { verdict: "GO", price: 100, vol: 0.5, equity: 40, start: 40 };
  const id = `held-${++n}`;
  const intent = { id, createdAt: Date.now(), origin: o.origin ?? "active", venue: "paper", instrument: "equity", symbol: o.symbol ?? `T${n}`, side: o.side ?? "buy", quantity: 0.02, orderType: "market", limitPrice: null, estPrice: 100 };
  const item: any = { id, createdAt: Date.now() - (o.age ?? 1) * 60_000, proposal: null, prepared: { scope: "paper", decision: { intent, verdict: "HOLD", rules: [], receipt: "r1", inputs: {} } }, status: "pending", note: "HOLD: waiting for a person.", stop: 90, target: 120, ...(o.chat ? { chat: { keep: false } } : {}) };
  autopilot.queue().push(item);
  return item;
}
afterEach(() => { autopilot.queue().length = 0; memory.clear(); executed.length = 0; judged = 0; });

describe("limits on a held buy", () => {
  it("is off until the owner turns it on, whatever is stored", () => {
    expect(DEFAULT_SETTINGS.held.mode).toBe("off");
    expect(heldLimits(undefined).mode).toBe("off");
    expect(heldLimits({ mode: "yes" as any, maxDollars: -5, maxVol: NaN })).toEqual(DEFAULT_HELD);
    expect(settingsAfterLogin({ ...DEFAULT_SETTINGS, rhAccount: "A", held: { ...DEFAULT_HELD, mode: "on" } }, ["B"]).held.mode).toBe("off");
  });
  it("passes only when everything is known and inside the limits", () => {
    expect(whyNot(good, DEFAULT_HELD)).toEqual([]);
    for (const bad of [{ verdict: "HOLD" as const }, { verdict: "NO-GO" as const }, { notional: 3.01, equity: 1000, dayStartEquity: 1000 }, { equity: 20, dayStartEquity: 20 }, { vol: 1.01 }, { vol: null }, { price: 100.6 }, { price: 99.4 }, { price: null }, { equity: null }, { dayStartEquity: null }, { dayStartEquity: 41 }, { notional: NaN }])
      expect(whyNot({ ...good, ...bad }, DEFAULT_HELD).length > 0, JSON.stringify(bad)).toBe(true);
  });
  it("stops the MBX order of Dec 28 on size and volatility, even if the gate said GO", () => {
    const why = whyNot({ verdict: "GO", failing: [], notional: 0.085407 * 68.89, firstPrice: 69.37, price: 68.89, equity: 29.91, dayStartEquity: 29.93, vol: 2.01 }, DEFAULT_HELD).join(" | ");
    expect(why).toMatch(/over the \$3\.00/);
    expect(why).toMatch(/volatility 201%/);
  });
  it("leaves sells, options, tests, people and chats alone", () => {
    const i = { origin: "active", side: "buy", instrument: "equity" } as const;
    expect(recheckable(i as any, false)).toBe(true);
    for (const x of [{ side: "sell" }, { instrument: "option" }, { origin: "person" }, { origin: "test" }]) expect(recheckable({ ...i, ...x } as any, false)).toBe(false);
    expect(recheckable(i as any, true)).toBe(false);
  });
  it("counts age both ways", () => {
    expect(expired(0, DEFAULT_HELD, 15 * 60_000)).toBe(false);
    expect(expired(0, DEFAULT_HELD, 15 * 60_000 + 1)).toBe(true);
    expect(expired(10, DEFAULT_HELD, 5)).toBe(true);
  });
});

describe("the re-check", () => {
  it("sends a cleared buy once, as Autopilot and never as an override", async () => {
    const q = held();
    await heldPass();
    await heldPass();
    expect(q.status).toBe("sent");
    expect(executed.length).toBe(1);
    expect(executed[0][1]).toEqual({ override: false, by: "autopilot", stop: 90, target: 120 });
  });
  it("does nothing when off, and only talks when watching", async () => {
    for (const mode of ["off", "watch"]) for (const age of [1, 60]) {
      const q = held({ mode, age });
      await heldPass();
      expect(q.status).toBe("pending");
    }
    expect(executed.length).toBe(0);
    expect(autopilot.log().some((x) => /Watch only .*would send/.test(x.text))).toBe(true);
    expect(autopilot.log().some((x) => /Watch only .*would expire/.test(x.text))).toBe(true);
  });
  it("keeps a HOLD waiting, then expires it without reading prices", async () => {
    const q = held();
    live.verdict = "HOLD";
    await heldPass();
    expect([q.status, executed.length]).toEqual(["pending", 0]);
    expect(q.note).toMatch(/Buying hours/);
    const seen = judged;
    await heldPass(Date.now() + 20 * 60_000);
    expect([q.status, executed.length, judged]).toEqual(["rejected", 0, seen]);
  });
  it("never touches sells or trades from a chat, however old", async () => {
    const all = [held({ side: "sell", age: 60 }), held({ chat: true, age: 60 }), held({ origin: "person", age: 60 })];
    await heldPass();
    expect(all.map((q) => q.status)).toEqual(["pending", "pending", "pending"]);
    expect(judged).toBe(0);
  });
  it("stops for the kill switch, a pause or a change of mind while prices are read", async () => {
    const stop = [() => store.setKillSwitch(true), () => store.saveOwner({ pausedUntil: Date.now() + 1e6, keep: [] }), () => store.saveSettings({ ...store.settings(), autonomy: "observe" }), () => store.saveSettings({ ...store.settings(), held: { ...DEFAULT_HELD, mode: "off" } })];
    for (const f of stop) {
      memory.clear();
      held();
      live.during = f;
      await heldPass();
      expect(executed.length).toBe(0);
      autopilot.queue().length = 0;
    }
  });
  it("does not run outside Autopilot mode", async () => {
    const q = held();
    store.saveSettings({ ...store.settings(), autonomy: "propose" });
    await heldPass();
    expect([q.status, judged]).toEqual(["pending", 0]);
  });
  it("does not buy the same stock twice from two held orders", async () => {
    held({ symbol: "SAME" });
    held({ symbol: "SAME" });
    await heldPass();
    expect(executed.length).toBe(1);
  });
});
