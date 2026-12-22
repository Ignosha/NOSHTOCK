/**
 * "Will it trade?" Every condition an automatic live order depends on, in the
 * order it fails, with the fix in plain words. Pure, so it can be tested.
 */
import type { Policy } from "../gate/policy";
import type { Settings } from "../settings";
import { largestOrder, MIN_FRACTIONAL_ORDER_USD } from "../quant/fit";

export interface Check {
  label: string;
  state: "ok" | "blocked" | "unknown";
  detail: string;
}

export interface ReadinessFacts {
  settings: Settings;
  policy: Policy;
  killSwitch: boolean;
  schedulerOn: boolean;
  broker: { state: string; canPlaceEquity: boolean };
  account: { equity: number | null; buyingPower: number | null } | null;
  accountError: string;
}

const usd = (x: number) => `$${x.toFixed(2)}`;
/** A typical liquid stock's daily range, used only to illustrate order size. */
const TYPICAL_ATR = 0.03;

export function readiness(f: ReadinessFacts): Check[] {
  const { settings: s, policy: p } = f;
  const live = s.venue === "robinhood";
  const out: Check[] = [];
  const add = (label: string, ok: boolean | null, yes: string, no: string) => out.push({ label, state: ok == null ? "unknown" : ok ? "ok" : "blocked", detail: ok ? yes : no });

  add("Robinhood MCP", f.broker.state === "connected", "Connected.", `${f.broker.state}. Settings → Robinhood → Connect.`);
  if (f.broker.state === "connected") add("Order permission", f.broker.canPlaceEquity, "Robinhood offers the stock order tool.", "Robinhood did not offer a stock order tool to this connection.");
  add("Agentic account", !!s.rhAccount, `••••${s.rhAccount.slice(-4)} selected.`, "None selected. Settings → Robinhood → Select account.");
  add("Venue", live, "Live, real money.", "Paper: orders are simulated. Settings → Robinhood → Switch to Live.");
  if (live) {
    const a = f.account;
    const bp = a?.buyingPower ?? null;
    add("Buying power", bp == null ? null : bp >= MIN_FRACTIONAL_ORDER_USD, bp == null ? "" : `${usd(bp)} available.`, bp == null ? f.accountError || "Not read yet." : `${usd(bp)} available. The deposit may still be pending or in another Robinhood account.`);
    if (a?.equity != null) {
      const cap = largestOrder(a.equity, bp, p);
      const typical = Math.min(cap, (a.equity * p.riskPerTradePct) / (p.stopAtr * TYPICAL_ATR));
      add("Order size", typical >= MIN_FRACTIONAL_ORDER_USD, `About ${usd(typical)} per order.`,
        `Your policy allows about ${usd(typical)} per order; Robinhood's minimum is ${usd(MIN_FRACTIONAL_ORDER_USD)}. Settings → Policy → Load small-account limits.`);
    }
  }
  add("Kill switch", !f.killSwitch, "Off.", "Engaged: every order is halted.");
  add("Autonomy", s.autonomy === "autopilot", "Autopilot: GO orders are sent without asking.", s.autonomy === "observe" ? "Observe: decisions are recorded, nothing is sent." : "Propose: orders wait in the queue for your approval.");
  add("Scheduler", f.schedulerOn, `Every ${s.cycleMinutes} min while this app stays open.`, "Off. It turns off whenever the app closes.");
  return out;
}
