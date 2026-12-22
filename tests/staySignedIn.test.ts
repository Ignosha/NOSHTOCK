import { expect, it, vi } from "vitest";
import { KEYCHAIN_LOCKED, RobinhoodMcp } from "../src/lib/broker/robinhood";
import { DEFAULT_SETTINGS, settingsAfterLogin, type Settings } from "../src/lib/settings";

vi.mock("../src/lib/http", () => ({ netFetch: vi.fn() }));

const live: Settings = { ...DEFAULT_SETTINGS, venue: "robinhood", autonomy: "autopilot", rhAccount: "A", rhRhsAccount: "1" };

it("keeps the same account, venue and autonomy after signing in again", () => {
  expect(settingsAfterLogin(live, ["A", "B"])).toEqual(live);
});
it("never carries an account over to a different Robinhood login", () => {
  expect(settingsAfterLogin(live, ["B"])).toMatchObject({ venue: "paper", autonomy: "observe", rhAccount: "", rhRhsAccount: "" });
});
it("keeps the choice but not live trading when accounts could not be read", () => {
  expect(settingsAfterLogin(live, null)).toMatchObject({ venue: "paper", autonomy: "observe", rhAccount: "A" });
});
it("says when the keychain blocked a saved sign-in instead of acting signed out", async () => {
  const desk = new RobinhoodMcp();
  (desk as any).provider.tokens = async () => { throw new Error("denied"); };
  expect(await desk.hasSavedLogin()).toBe(false);
  expect(desk.error).toBe(KEYCHAIN_LOCKED);
});
