/** Everything between "press the button" and "it is trading", in one place. */
import { rhAccounts, rhPortfolio, robinhood } from "../broker/robinhood";
import { focusPolicy } from "../gate/policy";
import { store, type Settings } from "../settings";
import { autopilot } from "./autopilot";
import { freeModels, isOpenCode } from "./local";
import { onlyAccount } from "./readiness";

const FOCUSED = "noshtock.cryptoFocus.v1";

/** Once per install: move an existing setup to the crypto plan. It never changes paper to live. */
export function adoptCryptoFocus(): void {
  if (localStorage.getItem(FOCUSED) === "1") return;
  store.savePolicy(focusPolicy(store.policy(), store.snapshots().filter((x) => x.venue === store.settings().venue).at(-1)?.equity ?? null));
  localStorage.setItem(FOCUSED, "1");
}

const PARKED = "noshtock.parkIdle.v1";
/** Once per install: Bitcoin's waiting money moves from cash to SPY, as the owner chose. */
export function adoptParking(): void {
  if (localStorage.getItem(PARKED) === "1") return;
  if (store.policy().cryptoFocus) store.savePolicy({ ...store.policy(), parkIdle: true });
  localStorage.setItem(PARKED, "1");
}

/** The account agents may trade. A saved choice wins while Robinhood still allows it. */
async function pickAccount(): Promise<Pick<Settings, "rhAccount" | "rhRhsAccount">> {
  const list = rhAccounts(await robinhood.accounts());
  const saved = store.settings().rhAccount;
  const a = list.find((x) => x.agentic_allowed && x.account_number === saved) ?? onlyAccount(list);
  if (!a) throw new Error("Robinhood shows no single account that agents may trade. Choose one in Settings, Robinhood.");
  return { rhAccount: a.account_number, rhRhsAccount: a.rhs_account_number };
}

/** Called only from a button the person pressed. Real money needs live: true. */
export async function startTrading(o: { live: boolean; contracts?: boolean; futures?: boolean }): Promise<void> {
  if (store.killSwitch()) throw new Error("The kill switch is on. Turn it off at the top right, then try again.");
  let account: Partial<Settings> = {};
  let equity: number | null = null;
  if (o.live) {
    if (robinhood.state !== "connected") await robinhood.connect();
    account = await pickAccount();
    equity = rhPortfolio(await robinhood.portfolio(account.rhAccount!)).total;
    if (equity == null) throw new Error("Could not read your Robinhood balance. Nothing was started.");
  }
  // Looking for a free AI must never hold up the start.
  const models = await Promise.race([freeModels().catch(() => null), new Promise<null>((f) => setTimeout(() => f(null), 8_000))]);
  const free = models?.models.find(isOpenCode) ?? "";
  const p = o.live ? focusPolicy(store.policy(), equity) : { ...store.policy() };
  store.savePolicy({ ...p, events: true, futures: true, eventsLive: o.live && (o.contracts ?? p.eventsLive), futuresLive: o.live && (o.futures ?? p.futuresLive) });
  const s = store.settings();
  store.saveSettings({
    ...s, ...account, venue: o.live ? "robinhood" : "paper", autonomy: "autopilot", rulesBackup: true, localModel: free || s.localModel, localHelper: !!free,
    ...(store.claudeOk() ? { engine: "cli" as const, driver: "noshx" as const } : free ? { engine: "local" as const, driver: "pipeline" as const } : { driver: "rules" as const }),
  });
  autopilot.stop();
  autopilot.start();
}
