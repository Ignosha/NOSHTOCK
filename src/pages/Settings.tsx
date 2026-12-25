import { useCallback, useEffect, useState } from "react";
import { Section, Seg, Unfilled, fmt, useAsync, useTick } from "../components/ui";
import { ANTHROPIC_KEY, explainClaude } from "../lib/agent/key";
import { netFetch } from "../lib/http";
import { getQuotes } from "../lib/market/yahoo";
import { freeModels, isOpenCode } from "../lib/agent/local";
import { readOtherAccounts } from "../lib/desk";
import { kalshiBalance } from "../lib/events";
import { paper } from "../lib/broker/paper";
import { robinhood, rhPortfolio, rhAccounts, ROBINHOOD_MCP_URL, type RhAccount } from "../lib/broker/robinhood";
import { DEFAULT_POLICY, SMALL_ACCOUNT_LIMITS, type Policy } from "../lib/gate/policy";
import { claudeCli, isDesktop, openExternal, secrets } from "../lib/native";
import { store, type Settings as S } from "../lib/settings";
import { updater } from "../lib/updater";
import { newTopic, tellPhone } from "../lib/phone";
import { autopilot } from "../lib/agent/autopilot";

type Field = { k: keyof Policy; label: string; kind: "pct" | "usd" | "num" | "bool" | "list"; help?: string };

const POLICY_FIELDS: { group: string; fields: Field[] }[] = [
  {
    group: "Growth plan",
    fields: [
      { k: "shortTerm", label: "Short-term plan: hold for days, not months", kind: "bool", help: "Buys QQQ when it is near the day's low just before the close and sells near a later day's high. Owns Bitcoin through the IBIT fund while it is above a rising 10-day average. Replaces the SPY core and the Bitcoin settings below." },
      { k: "swingLeverage", label: "Short-term plan: use the three-times Nasdaq fund (TQQQ)", kind: "bool", help: "About three times the gain and the loss. Worst fall in testing: 47%, against 36% for QQQ." },
      { k: "corePct", label: "Growth core: hold in SPY", kind: "pct", help: "Bought and held through falls. The desk never sells this part." },
      { k: "parkIdle", label: "Keep Bitcoin's money in SPY while its trend is down", kind: "bool", help: "Off keeps it in cash. SPY can fall too, and often falls when Bitcoin does." },
      { k: "moonshotPct", label: "Moonshot: most in one high-risk stock", kind: "pct", help: "0 turns moonshots off. Expect to lose most of this money most of the time." },
      { k: "cryptoPct", label: "Bitcoin: most of the account", kind: "pct", help: "Held only while its trend is up. Robinhood charges about 0.95% each way." },
      { k: "earlyBitcoin", label: "Bitcoin: buy early rises", kind: "bool", help: "On: buys 3% above a rising 20-day average. Catches recoveries sooner, with more false starts. Off: waits for the 100-day average." },
      { k: "cryptoFocus", label: "Crypto first: no stock research, moonshots or news buys", kind: "bool" },
      { k: "cryptoBreakouts", label: "Buy five-minute crypto jumps", kind: "bool", help: "Off for a reason: over 12 months of real prices these lost about 1.9% per trade, nearly all of it fees." },
      { k: "maxOrderPct", label: "Order cap as a share of the account (0 = fixed)", kind: "pct" },
      { k: "edges", label: "Arbitrage, lag, tail, spread and incentive orders", kind: "bool" },
      { k: "futures", label: "Trade Bitcoin futures automatically, long or short", kind: "bool" },
      { k: "futuresLive", label: "Send real futures orders (needs Kalshi's futures approval)", kind: "bool" },
      { k: "events", label: "Predict event contracts", kind: "bool" },
      { k: "eventsLive", label: "Send real Kalshi orders (needs your key below)", kind: "bool" },
      { k: "unprovenLive", label: "Let unproven predictions place $1 real bets", kind: "bool", help: "Off: a strategy bets real money only after clear paper profits. On: every prediction strategy may, though most lost money when tested on past markets. Each one stops for good after losing $4." },
      { k: "newsBuys", label: "Buy on confirmed good news", kind: "bool", help: "Two publishers, a 1% rise and a LONG model reading, then every gate rule." },
      { k: "maxPortfolioRiskPct", label: "Most the account can lose if every stop hits", kind: "pct", help: "Shared by all positions except the growth core. Prices can gap past stops." },
      { k: "earningsBlackoutDays", label: "No buys this many days before earnings", kind: "num" },
      { k: "buyWindow", label: "Buy stocks only away from the open and close", kind: "bool" },
      { k: "newsGuard", label: "Sell on severe news or a crash", kind: "bool" },
    ],
  },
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
        <button className="btn ghost" onClick={() => { setP({ ...p, ...SMALL_ACCOUNT_LIMITS }); setSaved("Small-account limits loaded: 50% held in SPY, up to 20% in one moonshot, up to 15% in crypto, up to 25% in one other stock, $3 per order, and new buys stop after a 10% down day. Review, then Save policy."); }}>Load small-account limits</button>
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
        if (!current) return;
        const list = rhAccounts(r).filter(a => a.account_number && !["undefined","null"].includes(a.account_number));
        setAccounts(list);
        const eligible = list.filter(a => a.agentic_allowed);
        const now = store.settings();
        if (eligible.length === 1 && !now.rhAccount && now.venue === "paper") {
          save({ rhAccount: eligible[0].account_number, rhRhsAccount: eligible[0].rhs_account_number, autonomy: "observe" });
        }
      }).catch(e => { if (current) setErr(e.message); });
    }
    return () => { current = false; };
  }, [robinhood.state]);
  const selected = accounts?.find(a => a.agentic_allowed && a.account_number === s.rhAccount);
  const mask = (a: string) => `••••${a.slice(-4)}`;

  return (
    <Section title="Robinhood" aside={<span className="faint mono">{ROBINHOOD_MCP_URL}</span>}>
      <p className="muted">
        Connects the desk — not the analyst — to Robinhood's agentic Trading MCP with OAuth in your browser. Orders can only reach the account Robinhood marks as agentic; you create that account in Robinhood on desktop first. Futures orders are not available through it.
      </p>
      {selected && robinhood.state === "connected" && <LiveBalance key={selected.account_number} s={s} save={save} />}
      <p>Choose an eligible account to see cash and buying power. Paper keeps simulated money separate.</p>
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
      <OtherAccounts />
    </Section>
  );
}

function LiveBalance({s,save}: {s:S;save:(x:Partial<S>)=>void}) {
  const balance = useAsync(async () => rhPortfolio(await robinhood.portfolio(s.rhAccount)),[s.rhAccount],15_000);
  const p = balance.error ? null : balance.data;
  const symbols = [...new Set([...s.watchlist.slice(0,6),"BTC-USD","XRP-USD"])];
  const ready = (p?.buyingPower ?? 0)>0;
  const scan = useAsync(async () => ready ? getQuotes(symbols) : null,[ready,symbols.join()],30_000);
  return <div className="panel stack">
    <div className="spread"><strong>Live account · ••••{s.rhAccount.slice(-4)}</strong>
      <button className="btn sm" onClick={balance.reload}>Refresh balance</button></div>
    {balance.error ? <Unfilled why={balance.error}/> : p ? <>
      <div className="row num">Cash {fmt.usd(p.cash)} · Buying power {fmt.usd(p.buyingPower)} · Pending {fmt.usd(p.pendingDeposits)}</div>
      {s.venue==="paper" ? <button className="btn primary" onClick={()=>save({venue:"robinhood",autonomy:"observe"})}>Use this account for my own trades</button> :
        <button className="btn" onClick={()=>save({venue:"paper",autonomy:"observe"})}>Switch to Paper</button>}
      <span className="faint">{ready ? "Monitoring watchlist and crypto · Yahoo Finance · quotes may be delayed" : "Waiting for buying power · Account → Transfers"}</span>
      {ready && scan.data && <div className="row" style={{flexWrap:"wrap"}}>{symbols.map(symbol=>{
        const q=scan.data?.[symbol];
        return <span className="num" key={symbol}>{symbol} {q && !(q instanceof Error) ? fmt.usd(q.price) : "—"}</span>;
      })}</div>}
      <span className="faint">This only picks the account. For automatic trading, open Autopilot and press “Start real trading”.</span>
    </> : "Reading Robinhood balances…"}
  </div>;
}

function KalshiPanel() {
  const [id, setId] = useState("");
  const [pem, setPem] = useState("");
  const [saved, setSaved] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => { if (isDesktop()) secrets.get("kalshi.key_id").then((v) => setSaved(!!v), () => undefined); }, []);
  const check = () => { setMsg("Checking…"); return kalshiBalance().then((b) => setMsg(`✓ Connected · ${fmt.usd(b)} available`), (e) => setMsg(String(e))); };
  return <Section title="Kalshi">
    <p className="muted">Only for real event contracts. Robinhood does not let agents trade them, so this needs your own verified Kalshi account and an RSA API key. Both stay in the macOS keychain. Predictions run on paper without it.</p>
    <div className="stack">
      <input className="input" placeholder={saved ? "Key ID saved" : "API key ID"} value={id} onChange={(e) => setId(e.target.value)} />
      <textarea className="input" style={{ height: 80 }} spellCheck={false} placeholder={saved ? "Private key saved" : "-----BEGIN RSA PRIVATE KEY-----"} value={pem} onChange={(e) => setPem(e.target.value)} />
      <div className="row">
        <button className="btn primary" disabled={!isDesktop() || !id.trim() || !pem.trim()} onClick={async () => {
          try { await secrets.set("kalshi.key_id", id.trim()); await secrets.set("kalshi.private_key", pem.trim()); setId(""); setPem(""); setSaved(true); await check(); } catch { setMsg("Could not save to the keychain."); }
        }}>Save and check</button>
        {saved && <><button className="btn" onClick={check}>Check connection</button>
          <button className="btn ghost" onClick={async () => { await secrets.remove("kalshi.private_key"); await secrets.remove("kalshi.key_id"); store.savePolicy({ ...store.policy(), eventsLive: false, futuresLive: false }); setSaved(false); setMsg("Removed. Predictions are paper only."); }}>Remove</button></>}
        <span role="status">{msg}</span>
      </div>
    </div>
  </Section>;
}

function OtherAccounts() {
  const r = useAsync(readOtherAccounts, [robinhood.state], 60_000);
  if (robinhood.state !== "connected" || (!r.error && !r.data?.length)) return null;
  return <div className="stack" style={{ marginTop: 12 }}>
    <div className="label">Your other Robinhood accounts · read-only</div>
    {r.error ? <Unfilled why={String(r.error)} /> : r.data!.map((a) => <div className="line" key={a.account}>
      <span className="num">{a.account} · {a.type}</span>
      <span className="faint">{"unfilled" in a ? a.unfilled : `${fmt.usd(a.value)} · ${a.holdings.length} holdings`}</span>
    </div>)}
    <span className="faint">Nosh X can see these when it weighs a trade. Robinhood only lets agents trade the agentic account.</span>
  </div>;
}

/** Runs one short prompt, which proves the sign-in works and uses a little of the plan. */
function ClaudeCheck({ path }: { path: string }) {
  const [state, setState] = useState("");
  return <div className="row">
    <button className="btn" disabled={!isDesktop() || state === "Checking…"} onClick={async () => {
      setState("Checking…");
      try {
        const env = JSON.parse(await claudeCli("Reply with the word OK.", path || undefined));
        store.setClaudeOk(!env.is_error);
        setState(env.is_error ? explainClaude(new Error(String(env.result ?? "Claude Code reported an error"))).message : "✓ Connected to your Claude account");
      } catch (e) { setState(explainClaude(e).message); }
    }}>Test my Claude account</button>
    <span role="status">{state}</span>
  </div>;
}

function LocalAi({ s, save }: { s: S; save: (x: Partial<S>) => void }) {
  const [models, setModels] = useState<string[] | null>(null);
  const [err, setErr] = useState("");
  const load = () => freeModels().then(({ models: m, notes }) => {
    setModels(m);
    setErr(m.length ? "" : notes.join(" ") || "No free model found.");
    if (m.length && !m.includes(store.settings().localModel)) save({ localModel: m[0] });
  }, (e) => { setModels(null); setErr((e as Error).message); });
  useEffect(() => { if (isDesktop()) load(); }, []);
  return <div className="stack" style={{ marginTop: 16 }}>
    <div className="label">Free AI · no key, no account</div>
    <div className="row">
      <select className="input" style={{ width: 240 }} value={s.localModel} disabled={!models?.length} onChange={(e) => save({ localModel: e.target.value })}>
        {!models?.length && <option value={s.localModel}>{s.localModel || "No model found"}</option>}
        {models?.map((m) => <option key={m}>{m}</option>)}
      </select>
      <button className="btn" disabled={!isDesktop()} onClick={load}>Find free models</button>
      <span className="faint">{err || (models ? `${models.length} available` : "")}</span>
    </div>
    {s.engine !== "local" && <label className="row"><input type="checkbox" checked={s.localHelper} disabled={!s.localModel} onChange={(e) => save({ localHelper: e.target.checked })} />
      <span>Second opinion and backup: it reviews every buy, can only lower conviction, and takes over research if Claude is unavailable.</span></label>}
    <span className="faint">{isOpenCode(s.localModel) ? "Runs on OpenCode's servers. It gets market data and your policy limits, never your account or balance. Daily limits apply, and some free models keep or train on prompts." : "Ollama runs on this computer and can be very slow on an Intel Mac. OpenCode's free models are faster."} No web search.</span>
  </div>;
}

function EnginePanel({ s, save }: { s: S; save: (x: Partial<S>) => void }) {
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [status,setStatus] = useState("");
  const [checking,setChecking] = useState(false);
  async function checkKey() {
    setChecking(true);
    setStatus("Checking model access…");
    try {
      const value = await secrets.get(ANTHROPIC_KEY);
      if (!value) {setStatus("Save a key first.");return;}
      const reply=await netFetch("https://api.anthropic.com/v1/models/"+encodeURIComponent(s.model),{
        headers:{"x-api-key":value,"anthropic-version":"2023-06-01"}
      });
      const model = reply.ok ? await reply.json() : null;
      setStatus(model?.id ? "Connected · "+model.id+" · model lookup only" :
        reply.status===401 ? "Invalid key. Replace it and save again." :
        [403,404].includes(reply.status) ? "Model unavailable for this key. Choose another model." :
        "Model check failed · HTTP "+reply.status);
    } catch {setStatus("Could not read the keychain or reach Anthropic.");}
    finally {setChecking(false);}
  }
  const [key, setKey] = useState("");
  useEffect(() => {
    if (isDesktop()) secrets.get(ANTHROPIC_KEY).then((k) => setHasKey(!!k), () => setHasKey(false));
  }, []);
  return (
    <Section title="Nosh X engine">
      <div className="row">
        <button className={`btn ${s.engine === "cli" ? "primary" : "ghost"}`} onClick={() => save({ engine: "cli" })}>Your Claude account</button>
        <button className={`btn ${s.engine === "api" ? "primary" : "ghost"}`} onClick={() => save({ engine: "api" })}>Anthropic API key</button>
        <button className={`btn ${s.engine === "local" ? "primary" : "ghost"}`} onClick={() => save({ engine: "local" })}>Free AI</button>
      </div>
      {s.engine === "api" ? (
        <div className="stack" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: 0 }}>Anthropic API with server-side web search. Billed per token by Anthropic; the key is stored in your OS keychain, never on disk.</p>
          <div className="row">
            <input className="input" type="password" placeholder={hasKey ? "Key saved in keychain" : "sk-ant-…"} value={key} onChange={(e) => setKey(e.target.value)} />
            <button className="btn primary" disabled={!key.trim() || checking || !isDesktop()} onClick={async () => { try { await secrets.set(ANTHROPIC_KEY, key.trim()); setKey(""); setHasKey(true); await checkKey(); } catch {setStatus("Keychain save failed.");} }}>Save key</button>
            {hasKey && <button className="btn" disabled={checking} onClick={checkKey}>Check saved key</button>}
            <span role="status">{status}</span>
            {hasKey && <button className="btn ghost" onClick={async () => { await secrets.remove(ANTHROPIC_KEY); setHasKey(false); setStatus(""); }}>Remove</button>}
          </div>
          <div className="row">
            <span className="label">Model</span>
            <select className="input" style={{ width: 220 }} value={s.model} disabled={checking} onChange={(e) => {setStatus("");save({ model: e.target.value });}}>
              <option value="claude-opus-5-6">Claude Opus 5.6</option>
              <option value="claude-sonnet-5-6">Claude Sonnet 5.6</option>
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
      ) : s.engine === "local" ? (
        <p className="muted">Autopilot research uses the free model below. The gate still decides every order. Chat needs Claude.</p>
      ) : (
        <div className="stack" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: 0 }}>
            Nosh X runs on your own Claude subscription through Claude Code, with no API key. The desk starts a private MCP server on this computer (127.0.0.1, a new secret token each launch) and connects Claude Code to it, so Nosh X can read live quotes, quant scores, your account and the ledger, and propose trades through the gate. Shell and file tools are blocked; only the desk tools and web research are allowed. Usage counts against your Claude plan's limits.
          </p>
          <ol className="faint" style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            <li>Install Claude Code from claude.com/claude-code.</li>
            <li>Run <span className="mono">claude</span> once in a terminal and sign in with your Claude account.</li>
            <li>Leave the path below empty. The desk checks the usual install folders; set a path only if it still can't find <span className="mono">claude</span>.</li>
          </ol>
          <label className="row"><span className="label" style={{ width: 120 }}>CLI path</span><input className="input" placeholder="found automatically" value={s.cliPath} onChange={(e) => save({ cliPath: e.target.value })} /></label>
          <ClaudeCheck path={s.cliPath} />
        </div>
      )}
      <LocalAi s={s} save={save} />
    </Section>
  );
}

function UpdatesPanel({ s, save }: { s: S; save: (p: Partial<S>) => void }) {
  useTick(useCallback((f: () => void) => updater.onChange(f) as () => void, []));
  const u = updater.view();
  const working = u.phase === "checking" || u.phase === "downloading" || u.phase === "installing";
  return (
    <Section title="Updates" aside={u.current && <span className="faint mono">version {u.current}</span>}>
      <p className="muted" role="status">{u.say}</p>
      <label className="switch">
        <input type="checkbox" checked={s.autoUpdate} onChange={(e) => save({ autoUpdate: e.target.checked })} />
        <span>Install new versions by itself</span>
      </label>
      <p className="faint">It restarts only when nothing is trading and you haven't touched the app for three minutes. Your sign-ins and settings stay. If a new version won't open, the old one comes back.</p>
      <div className="row">
        <button className="btn sm" disabled={!isDesktop() || working} onClick={() => void updater.check(true)}>Check now</button>
        {u.phase === "ready" && <button className="btn sm primary" onClick={() => void updater.install()}>Restart and update</button>}
      </div>
    </Section>
  );
}

function ChatPanel({ s, save }: { s: S; save: (p: Partial<S>) => void }) {
  const [owner, setOwner] = useState(store.owner());
  const change = (f: () => void) => { f(); setOwner(store.owner()); void autopilot.ownerChanged("The owner changed what Autopilot may do."); };
  const paused = owner.pausedUntil > Date.now();
  return (
    <Section title="Claude chats">
      <label className="switch">
        <input type="checkbox" checked={s.chatLink} onChange={(e) => save({ chatLink: e.target.checked })} />
        <span>Let my Claude chats talk to NOSHTOCK</span>
      </label>
      <p className="faint">A chat can see your balance, holdings and activity, pause buying, stop all trading, protect a holding, and put a trade up for approval. It can't send an order or turn trading on. It needs the NOSHTOCK Connect extension in the Claude app, and both apps open on this computer.</p>
      {paused && <div className="spread"><span>Buying is paused until {new Date(owner.pausedUntil).toLocaleString()}.</span><button className="btn sm" onClick={() => change(() => store.saveOwner({ ...store.owner(), pausedUntil: 0 }))}>End the pause</button></div>}
      {owner.keep.map((x) => <div className="spread" key={x}><span>{x} is never sold automatically, not even at its stop.</span><button className="btn sm" onClick={() => change(() => store.keep(x, false))}>Let the rules manage it</button></div>)}
    </Section>
  );
}

function PhonePanel({ s, save }: { s: S; save: (p: Partial<S>) => void }) {
  const [msg, setMsg] = useState("");
  const test = () => { setMsg("Sending…"); tellPhone("NOSHTOCK", "Your phone is connected.").then(() => setMsg("Sent. It should be on your phone now."), (e) => setMsg(String((e as Error).message ?? e))); };
  return (
    <Section title="Phone">
      {s.phoneTopic ? (
        <>
          <ol className="muted">
            <li>Install the free app <strong>ntfy</strong> on your phone. It needs no account.</li>
            <li>In it, add a subscription with this exact name: <strong className="mono" style={{ userSelect: "text" }}>{s.phoneTopic}</strong></li>
            <li>Press Send a test here.</li>
          </ol>
          <p className="faint">Keep that name to yourself: anyone who has it can read these messages and press Approve. Messages pass through ntfy.sh. They hold trades and results, never account numbers or sign-ins.</p>
          <div className="row">
            <button className="btn sm" onClick={test}>Send a test</button>
            <button className="btn sm" onClick={() => save({ phoneTopic: newTopic() })}>New name</button>
            <button className="btn sm" onClick={() => save({ phoneTopic: "" })}>Turn off</button>
          </div>
          {msg && <p role="status">{msg}</p>}
        </>
      ) : (
        <>
          <p className="muted">Get the daily report on your phone, and approve suggested trades from there.</p>
          <button className="btn sm" disabled={!isDesktop()} onClick={() => save({ phoneTopic: newTopic() })}>Connect my phone</button>
        </>
      )}
    </Section>
  );
}

export default function Settings() {
  const [s, setS] = useState(store.settings());
  const save = (patch: Partial<S>) => {
    const next = { ...store.settings(), ...patch };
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
      <UpdatesPanel s={s} save={save} />
      <ChatPanel s={s} save={save} />
      <PhonePanel s={s} save={save} />
      <Section title="Venue">
        <strong>{s.venue==="paper" ? "Paper" : "Live · Robinhood"}</strong>
        {s.venue==="robinhood" && <button className="btn sm" onClick={()=>save({venue:"paper",autonomy:"observe"})}>Switch to Paper</button>}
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

      <KalshiPanel />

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
