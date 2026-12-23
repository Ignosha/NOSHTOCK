import { useCallback, useState } from "react";
import { autopilot, testTrade } from "../lib/agent/autopilot";
import { startTrading } from "../lib/agent/golive";
import { mode } from "../lib/agent/readiness";
import { robinhood } from "../lib/broker/robinhood";
import { isDesktop } from "../lib/native";
import { store } from "../lib/settings";
import { useTick } from "./ui";

/** Shown on every screen while real money is not trading, with the one button that changes that. */
export function LiveStrip() {
  useTick(useCallback((f: () => void) => robinhood.onChange(f) as () => void, []));
  useTick(useCallback((f: () => void) => autopilot.onChange(f) as () => void, []));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const connected = robinhood.state === "connected";
  const now = mode({ running: autopilot.running(), settings: store.settings(), connected });
  if (now.mode === "live") return null;
  const start = async () => {
    setBusy(true);
    setErr("");
    await startTrading({ live: true }).catch((e) => setErr((e as Error).message));
    setBusy(false);
  };
  return (
    <section className="note stack" role="status" style={{ margin: "12px 24px 0" }}>
      <div className="spread" style={{ gap: 16, flexWrap: "wrap" }}>
        <b>{now.say}</b>
        <button className="btn danger" disabled={!isDesktop() || busy} onClick={start}>
          {robinhood.state === "awaiting-browser" ? "Finish sign-in in your browser…" : busy ? "Starting…" : connected ? "Start real trading" : "Connect Robinhood and start real trading"}
        </button>
      </div>
      <span className="faint">It trades the money in your Robinhood agent account by itself, without asking first, and starts again whenever the app opens. You could lose all of it.</span>
      {(err || robinhood.error) && <span className="v-NO-GO">{err || robinhood.error}</span>}
    </section>
  );
}

/** Buys and sells $1.50 of Bitcoin, so "does it really work?" has a real answer. */
export function TestTrade() {
  const [state, setState] = useState<"idle" | "ask" | "busy">("idle");
  const [say, setSay] = useState("");
  const run = async () => {
    setState("busy");
    setSay("");
    setSay(await testTrade().catch((e) => (e as Error).message));
    setState("idle");
  };
  return (
    <div className="stack">
      <div className="row">
        {state === "ask"
          ? <><span>Buy $1.50 of Bitcoin with real money and sell it straight away? Fees are about 3¢.</span><button className="btn danger" onClick={run}>Yes, run the test</button><button className="btn ghost" onClick={() => setState("idle")}>Cancel</button></>
          : <button className="btn" disabled={state === "busy"} onClick={() => setState("ask")}>{state === "busy" ? "Testing with real money…" : "Test with $1.50 of real money"}</button>}
      </div>
      {say && <div className="note" role="status">{say}</div>}
    </div>
  );
}
