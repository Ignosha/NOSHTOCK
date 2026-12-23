/**
 * The front door. Two ways in:
 *  - Robinhood: OAuth through Robinhood's own sign-in page, where the password,
 *    two-factor code or single sign-on happen. The desk only ever receives a
 *    revocable token, kept in the OS keychain. It never shows a password field.
 *  - Paper: live market prices, simulated cash, no account needed.
 */
import { useCallback, useState } from "react";
import { LineChart } from "../components/Chart";
import { Reveal, Roll, fmt, tone, useAsync, useTick } from "../components/ui";
import { rhAccounts, robinhood } from "../lib/broker/robinhood";
import { getQuotes, getSeries } from "../lib/market/yahoo";
import { isDesktop } from "../lib/native";
import { settingsAfterLogin, store } from "../lib/settings";

const TAPE = ["SPY", "QQQ", "NVDA", "AAPL", "MSFT", "TSLA", "BTC-USD", "ETH-USD"];

export default function Login() {
  const sub = useCallback((f: () => void) => robinhood.onChange(f) as () => void, []);
  useTick(sub);
  const [err, setErr] = useState("");
  const spy = useAsync(() => getSeries("SPY", "1D"), [], 60_000);
  const tape = useAsync(() => getQuotes(TAPE), [], 30_000);
  const desktop = isDesktop();
  const busy = robinhood.state === "connecting" || robinhood.state === "awaiting-browser";

  async function viaRobinhood() {
    setErr("");
    try {
      if (robinhood.state !== "connected") await robinhood.connect();
      // One bad reply must not switch real trading off, so the list is asked for twice.
      const eligible = await robinhood.accounts().catch(() => robinhood.accounts()).then(
        (r) => rhAccounts(r).filter((a) => a.agentic_allowed).map((a) => a.account_number),
        () => null,
      );
      store.saveSettings(settingsAfterLogin(store.settings(), eligible));
      store.setSession({ via: "robinhood", at: Date.now() });
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const q = spy.data?.quote;
  return (
    <div className="login">
      <section className="login-art" data-tauri-drag-region>
        <div className="aurora" aria-hidden />
        <div className="login-brand">
          NOSH<em>tock</em>
        </div>
        <div className="login-hero">
          <Reveal as="h1" className="login-h" text="Invest with a desk that shows its work." />
          <Reveal as="p" className="login-sub" delay={500} step={22} text="Claude researches. A deterministic gate decides. Every order leaves a SHA-256 receipt in a ledger nobody can quietly rewrite." />
        </div>
        <div className="login-chart">
          {q ? (
            <>
              <div className="row" style={{ alignItems: "baseline", gap: 14 }}>
                <span className="label">S&P 500 · SPY · live</span>
                <Roll className="num" text={fmt.num(q.price)} />
                <span className={`num ${tone(q.changePct)}`}>{fmt.pct(q.changePct)}</span>
              </div>
              <LineChart points={spy.data!.bars.map((b) => ({ t: b.t, v: b.c }))} baseline={q.prevClose} height={190} intraday />
            </>
          ) : (
            <div className="faint mono" style={{ fontSize: 12 }}>{spy.error ? `SPY unfilled — ${spy.error}` : "reading SPY…"}</div>
          )}
        </div>
        <div className="marquee" aria-label="Live quotes">
          <div className="marquee-track">
            {[0, 1].map((k) => (
              <span key={k} aria-hidden={k === 1}>
                {TAPE.map((s) => {
                  const v = tape.data?.[s];
                  const ok = v && !(v instanceof Error);
                  return (
                    <span key={s} className="tape-item">
                      <b>{s}</b> <span className="num">{ok ? fmt.num(v.price) : "—"}</span> <span className={`num ${ok ? tone(v.changePct) : "faint"}`}>{ok ? fmt.pct(v.changePct) : "unfilled"}</span>
                    </span>
                  );
                })}
              </span>
            ))}
          </div>
        </div>
      </section>

      <section className="login-form">
        <div className="login-card">
          <Reveal as="h2" className="login-title" text="Log in to NOSHTOCK" />
          <p className="muted" style={{ marginTop: 0 }}>Connect your Robinhood account, or start on paper with live prices.</p>

          <button className="btn buy xl" disabled={!desktop || busy} onClick={viaRobinhood}>
            {robinhood.state === "awaiting-browser" ? "Finish on Robinhood's page…" : robinhood.state === "connecting" ? "Connecting…" : "Log in with Robinhood"}
          </button>
          <div className="login-how">
            <div>
              <b>Password, 2FA or SSO</b>
              <span>happen on Robinhood's own sign-in page in your browser.</span>
            </div>
            <div>
              <b>NOSHTOCK never sees your password.</b>
              <span>It receives a revocable token, stored in your OS keychain.</span>
            </div>
          </div>
          {!desktop && <div className="note" style={{ fontSize: 12 }}>Robinhood sign-in runs in the NOSHTOCK desktop app. This web preview can only open on paper.</div>}
          {robinhood.state === "awaiting-browser" && <div className="note" style={{ fontSize: 12 }}>Your browser opened Robinhood. Sign in there with your password or SSO, approve NOSHTOCK, then come back.</div>}
          {(err || robinhood.error) && <div className="unfilled">{err || robinhood.error}</div>}

          <div className="or"><span>or</span></div>

          <button className="btn xl" onClick={() => {
            store.saveSettings({ ...store.settings(), venue: "paper" });
            store.setSession({ via: "paper", at: Date.now() });
          }}>
            Continue with paper
          </button>
          <p className="faint" style={{ fontSize: 12, lineHeight: 1.5 }}>
            Paper fills at real live prices with simulated cash. Switch to Robinhood any time in Settings. Trading carries risk; the gate and kill switch limit it, they don't remove it.
          </p>
        </div>
      </section>
    </div>
  );
}
