import { useCallback, useEffect, useState } from "react";
import { Section, Seg, Unfilled, fmt, useTick } from "../components/ui";
import { ANTHROPIC_KEY } from "../lib/agent/key";
import { paper } from "../lib/broker/paper";
import { robinhood, rhAccounts, ROBINHOOD_MCP_URL, type RhAccount } from "../lib/broker/robinhood";
import { DEFAULT_POLICY, type Policy } from "../lib/gate/policy";
import { isDesktop, openExternal, secrets } from "../lib/native";
import { store, type Settings as S } from "../lib/settings";

type Field = { k: keyof Policy; label: string; kind: "pct" | "usd" | "num" | "bool" | "list"; help?: string };

const POLICY_FIELDS: { group: string; fields: Field[] }[] = [
  {
    group: "Portfolio limits",
    fields: [
      { k: "maxPositionPct", label: "Max position weight", kind: "pct" },
      { k: "maxOrderNotional", label: "Max order notional", kind: "usd" },
      { k: "riskPerTradePct", label: "Risk per trade", kind: "pct", help: "Equity lost if the ATR stop is hit" },
      { k: "maxTradesPerDay", label: "Max trades per day", kind: "num" },
      { k: "maxDailyLossPct", label: "Daily loss circuit breaker", kind: "pct" },
      { k: "maxOpenPositions", label: "Max open positions", kind: "num" },
    ],
  },
  {
    group: "Entry quality",
    fields: [
      { k: "minCompositeScore", label: "Min quant composite", kind: "num" },
      { k: "minConviction", label: "Min analyst conviction", kind: "num" },
      { k: "minPrice", label: "Min share price", kind: "usd" },
      { k: "maxAnnualVol", label: "Max realised volatility", kind: "pct" },
    ],
  },
  {
    group: "Liquidity & data",
    fields: [
      { k: "maxAdvParticipation", label: "Max share of daily $ volume", kind: "pct" },
      { k: "maxSpreadBps", label: "Max quoted spread (bps)", kind: "num" },
      { k: "slippageBudgetBps", label: "Slippage budget (bps)", kind: "num" },
      { k: "maxQuoteAgeSec", label: "Max quote age (s)", kind: "num" },
      { k: "maxSourceDivergenceBps", label: "Max source divergence (bps)", kind: "num" },
      { k: "requireSourceAgreement", label: "Require two agreeing price sources (Robinhood venue)", kind: "bool" },
      { k: "requireOpenSession", label: "Market orders only in the regular session", kind: "bool" },
    ],
  },
  {
    group: "Exits",
    fields: [
      { k: "stopAtr", label: "Stop (× ATR)", kind: "num" },
      { k: "targetAtr", label: "Target (× ATR)", kind: "num" },
      { k: "trailAtr", label: "Trailing stop (× ATR)", kind: "num" },
    ],
  },
  {
    group: "Options & instruments",
    fields: [
      { k: "allowOptions", label: "Allow options (long calls/puts only)", kind: "bool" },
      { k: "minDte", label: "Min days to expiry", kind: "num" },
      { k: "maxOptionSpreadPct", label: "Max option spread", kind: "pct" },
      { k: "minOpenInterest", label: "Min open interest", kind: "num" },
      { k: "maxOptionsRiskPct", label: "Premium at risk per trade", kind: "pct" },
      { k: "allowShort", label: "Allow short selling", kind: "bool" },
      { k: "allowFractional", label: "Allow fractional shares", kind: "bool" },
      { k: "denylist", label: "Denylist", kind: "list" },
      { k: "allowlist", label: "Allowlist (empty = any)", kind: "list" },
    ],
  },
];

function PolicyEditor() {
  const [p, setP] = useState<Policy>(store.policy());
  const [saved, setSaved] = useState("");
  const set = (k: keyof Policy, v: unknown) => setP({ ...p, [k]: v });
  return (
    <Section title={`Policy v${store.policy().version}`} aside={<span className="faint">every save bumps the version; receipts record its hash</span>}>
      <div className="grid cols-2" style={{ gap: 24 }}>
        {POLICY_FIELDS.map((g) => (
          <div key={g.group} className="stack">
            <div className="label">{g.group}</div>
            {g.fields.map((f) => (
              <label key={f.k} className="spread" title={f.help}>
                <span>{f.label}</span>
                {f.kind === "bool" ? (
                  <span className="switch"><input type="checkbox" checked={p[f.k] as boolean} onChange={(e) => set(f.k, e.target.checked)} /></span>
                ) : f.kind === "list" ? (
                  <input className="input num" style={{ width: 200 }} value={(p[f.k] as string[]).join(", ")} onChange={(e) => set(f.k, e.target.value.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean))} />
                ) : (
                  <input
                    className="input num"
                    style={{ width: 110, textAlign: "right" }}
                    type="number"
                    step="any"
                    value={f.kind === "pct" ? Number(((p[f.k] as number) * 100).toFixed(4)) : (p[f.k] as number)}
                    onChange={(e) => set(f.k, f.kind === "pct" ? Number(e.target.value) / 100 : Number(e.target.value))}
                  />
                )}
              </label>
            ))}
          </div>
        ))}
      </div>
      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn primary" onClick={() => { const n = store.savePolicy(p); setP(n); setSaved(`Saved as v${n.version}`); }}>Save policy</button>
        <button className="btn ghost" onClick={() => setP({ ...DEFAULT_POLICY, version: p.version })}>Reset to defaults</button>
        <span className="faint">{saved}{p.allowOptions && "  ·  options enabled"}</span>
      </div>
    </Section>
  );
}

function RobinhoodPanel({ s, save }: { s: S; save: (x: Partial<S>) => void }) {
  const sub = useCallback((f: () => void) => robinhood.onChange(f) as () => void, []);
  useTick(sub);
  const [accounts, setAccounts] = useState<RhAccount[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let current = true;
    setAccounts(null);
    setErr("");
    if (robinhood.state === "connected") {
      robinhood.accounts().then(r => {
        if (current) setAccounts(rhAccounts(r));
      }).catch(e => { if (current) setErr(e.message); });
    }
    return () => { current = false; };
  }, [robinhood.state]);
  const mask = (a: string) => `••••${a.slice(-4)}`;

  return (
    <Section title="Robinhood" aside={<span className="faint mono">{ROBINHOOD_MCP_URL}</span>}>
      <p className="muted">
        Connects the desk — not the analyst — to Robinhood's agentic Trading MCP with OAuth in your browser. Orders can only reach the account Robinhood marks as agentic; you create that account in Robinhood on desktop first. Futures orders are not available through it.
      </p>
      <p>1. Sign in through Robinhood. 2. Select an eligible account below. 3. Open Account → Transfers to check buying power while staying on Paper. Switching Venue to Robinhood enables real orders.</p>
      <div className="row">
        <span className={robinhood.state === "connected" ? "v-GO" : robinhood.state === "error" ? "v-NO-GO" : "faint"}>{robinhood.state}</span>
        {robinhood.state !== "connected" ? (
          <button className="btn primary" disabled={!isDesktop() || robinhood.state === "connecting" || robinhood.state === "awaiting-browser"} onClick={() => robinhood.connect().catch((e) => setErr((e as Error).message))}>
            {robinhood.state === "awaiting-browser" ? "Finish sign-in in your browser…" : "Connect Robinhood"}
          </button>
        ) : (
          <>
            <button className="btn" onClick={() => robinhood.disconnect(false)}>Disconnect</button>
            <button className="btn danger" onClick={() => robinhood.disconnect(true)}>Sign out and forget</button>
            <span className="faint">{robinhood.tools.length} tools available</span>
          </>
        )}
      </div>
      {(err || robinhood.error) && <div className="note" style={{ marginTop: 10 }}>{err || robinhood.error}</div>}
      {accounts && !accounts.some(a => a.agentic_allowed) && <p>No eligible trading account found. Check your MCP account in Robinhood. Paper trading remains available.</p>}
      {accounts && (
        <table className="t" style={{ marginTop: 12 }}>
          <thead><tr><th>Account</th><th>Type</th><th>Agentic</th><th></th></tr></thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.account_number}>
                <td className="num">{mask(a.account_number)}</td>
                <td>{a.type}</td>
                <td className={a.agentic_allowed ? "v-GO" : "faint"}>{a.agentic_allowed ? "yes" : "read-only"}</td>
                <td className="r">
                  {a.agentic_allowed && (s.rhAccount === a.account_number ? <span className="v-GO">selected</span> : <button className="btn sm" onClick={() => save({ rhAccount: a.account_number, rhRhsAccount: a.rhs_account_number, venue: "paper", autonomy: "observe" })}>Select account</button>)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function EnginePanel({ s, save }: { s: S; save: (x: Partial<S>) => void }) {
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  useEffect(() => {
    if (isDesktop()) secrets.get(ANTHROPIC_KEY).then((k) => setHasKey(!!k), () => setHasKey(false));
  }, []);
  return (
    <Section title="Nosh X engine">
      <div className="row">
        <button className={`btn ${s.engine === "cli" ? "primary" : "ghost"}`} onClick={() => save({ engine: "cli" })}>Your Claude account</button>
        <button className={`btn ${s.engine === "api" ? "primary" : "ghost"}`} onClick={() => save({ engine: "api" })}>Anthropic API key</button>
      </div>
      {s.engine === "api" ? (
        <div className="stack" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: 0 }}>Anthropic API with server-side web search. Billed per token by Anthropic; the key is stored in your OS keychain, never on disk.</p>
          <div className="row">
            <input className="input" type="password" placeholder={hasKey ? "Key saved in keychain" : "sk-ant-…"} value={key} onChange={(e) => setKey(e.target.value)} />
            <button className="btn primary" disabled={!key || !isDesktop()} onClick={async () => { await secrets.set(ANTHROPIC_KEY, key.trim()); setKey(""); setHasKey(true); }}>Save key</button>
            {hasKey && <button className="btn ghost" onClick={async () => { await secrets.remove(ANTHROPIC_KEY); setHasKey(false); }}>Remove</button>}
          </div>
          <div className="row">
            <span className="label">Model</span>
            <select className="input" style={{ width: 220 }} value={s.model} onChange={(e) => save({ model: e.target.value })}>
              <option value="claude-opus-5-5">Claude Opus 5.5</option>
              <option value="claude-sonnet-5-5">Claude Sonnet 5.5</option>
              <option value="claude-haiku-5-5">Claude Haiku 5.5</option>
            </select>
            <span className="label">Effort</span>
            <select className="input" style={{ width: 120 }} value={s.effort} onChange={(e) => save({ effort: e.target.value as S["effort"] })}>
              {["low", "medium", "high", "xhigh"].map((x) => <option key={x}>{x}</option>)}
            </select>
          </div>
        </div>
      ) : (
        <div className="stack" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: 0 }}>
            Nosh X runs on your own Claude subscription through Claude Code, with no API key. The desk starts a private MCP server on this computer (127.0.0.1, a new secret token each launch) and connects Claude Code to it, so Nosh X can read live quotes, quant scores, your account and the ledger, and propose trades through the gate. Shell and file tools are blocked; only the desk tools and web research are allowed. Usage counts against your Claude plan's limits.
          </p>
          <ol className="faint" style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            <li>Install Claude Code from claude.com/claude-code.</li>
            <li>Run <span className="mono">claude</span> once in a terminal and sign in with your Claude account.</li>
            <li>Leave the path below empty if <span className="mono">claude</span> is on your PATH.</li>
          </ol>
          <label className="row"><span className="label" style={{ width: 120 }}>CLI path</span><input className="input" placeholder="claude (on PATH)" value={s.cliPath} onChange={(e) => save({ cliPath: e.target.value })} /></label>
        </div>
      )}
    </Section>
  );
}

export default function Settings() {
  const [s, setS] = useState(store.settings());
  const save = (patch: Partial<S>) => {
    const next = { ...s, ...patch };
    setS(next);
    store.saveSettings(next);
  };
  const [wl, setWl] = useState(s.watchlist.join(", "));
  const [cash, setCash] = useState(String(paper.book().startingCash));
  const [checkoutError, setCheckoutError] = useState("");
  const book = paper.book();

  return (
    <div className="stack" style={{ gap: 30 }}>
      <div className="spread"><h1 className="page-title">Settings</h1>
        <span className="faint mono">{import.meta.env.VITE_BUILD_ID ? "macOS Universal · " + import.meta.env.VITE_BUILD_ID.slice(0, 10) : "Local / preview build"}</span>
      </div>
      {!isDesktop() && <Unfilled why="keychain, ledger and broker features need the desktop app (npm run tauri:dev)" />}

      <RobinhoodPanel s={s} save={save} />
      <Section title="Venue">
        <Seg value={s.venue} options={["paper", "robinhood"] as const} onChange={(v) => save({ venue: v })} />
        <p className="muted">
          {s.venue === "paper"
            ? "Paper: simulated cash, live market prices, the full gate and ledger. Start here."
            : s.rhAccount
              ? `Robinhood agentic account ${"••••" + s.rhAccount.slice(-4)} — real money.`
              : "Robinhood selected, but no agentic account chosen yet (below)."}
        </p>
        <div className="row">
          <span className="label">Paper starting cash</span>
          <input className="input num" style={{ width: 120 }} value={cash} onChange={(e) => setCash(e.target.value)} />
          <button className="btn" onClick={() => { if (confirm("Reset the paper account? Positions and fills are cleared; the ledger keeps its history.")) paper.reset(Math.max(100, Number(cash) || 10_000)); }}>Reset paper account</button>
          <span className="faint">cash {fmt.usd(book.cash)} · {book.positions.length} positions · {book.fills.length} fills</span>
        </div>
      </Section>

      <EnginePanel s={s} save={save} />

      <PolicyEditor />

      <Section title="Research plans" aside={<span className="faint">Pricing preview · USD per month</span>}>
        {[
          ["Starter", "Market watchlists and paper trading", 49, "https://buy.stripe.com/test_bJe4gzfGogidbFA7GGes000"],
          ["Pro", "Nosh X research and backtesting", 149, "https://buy.stripe.com/test_7sYcN565O2rn6lggdces003"],
          ["Elite", "Options analysis and portfolio risk", 349, "https://buy.stripe.com/test_eVqeVdam4fe99xs8KKes001"],
          ["Quant", "Market sweeps and decision history", 799, "https://buy.stripe.com/test_14A28r3XG8PL10W6CCes002"],
        ].map(([name, focus, price, link]) => (
          <div className="spread" key={name} style={{ padding: "12px 0", gap: 16 }}>
            <div><strong>{name}</strong><div className="faint">{focus}</div></div>
            <div className="row"><strong className="num">${price}</strong>
              <button className="btn sm" onClick={() => {
                setCheckoutError("");
                openExternal(String(link)).catch(() => setCheckoutError("Could not open Stripe in your browser."));
              }}>Test checkout ↗</button>
            </div>
          </div>
        ))}
        <p className="faint">Stripe sandbox only. Select Apple Pay in the browser if offered on your device. No real charges, subscriptions or brokerage deposits.</p>
        {checkoutError && <p role="alert">{checkoutError}</p>}
      </Section>
      <Section title="Data & universe">
        <div className="stack">
          <label className="spread"><span>SEC contact email (sent in the User-Agent to SEC EDGAR, as the SEC requires)</span><input className="input" style={{ width: 280 }} value={s.secContact} placeholder="you@example.com" onChange={(e) => save({ secContact: e.target.value.trim() })} /></label>
          <label className="spread"><span>Minimum daily $ volume for market-wide candidates</span><input className="input num" style={{ width: 160 }} type="number" value={s.minAdvDollars} onChange={(e) => save({ minAdvDollars: Number(e.target.value) })} /></label>
          <label className="spread"><span>Include ETFs in the market sweep</span><span className="switch"><input type="checkbox" checked={s.sweepEtfs} onChange={(e) => save({ sweepEtfs: e.target.checked })} /></span></label>
          <label className="spread"><span>Watchlist</span><input className="input num" style={{ width: 420 }} value={wl} onChange={(e) => setWl(e.target.value)} onBlur={() => save({ watchlist: wl.split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean) })} /></label>
          <label className="spread"><span>Theme</span><Seg value={s.theme} options={["dark", "light"] as const} onChange={(v) => save({ theme: v })} /></label>
        </div>
        <p className="faint" style={{ fontSize: 12 }}>
          Sources, all free: Yahoo Finance (quotes, history, futures, news), Cboe delayed options, SEC EDGAR company facts, Nasdaq Trader symbol directory, and Robinhood (quotes, Level 2, orders) when connected.
        </p>
      </Section>
    </div>
  );
}
