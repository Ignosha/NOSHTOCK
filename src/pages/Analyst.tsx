import { observations } from "../lib/shadow";
import { radar } from "../lib/newsRadar";
import { useEffect, useCallback, useState } from "react";
import type { Nav } from "../App";
import { RuleTable, Seg, Stamp, fmt, useAsync, useTick } from "../components/ui";
import { autopilot, policySummary, runCycle } from "../lib/agent/autopilot";
import { tradableProducts } from "../lib/broker/products";
import { robinhood } from "../lib/broker/robinhood";
import { isDesktop, secrets } from "../lib/native";
import { mode, readiness } from "../lib/agent/readiness";
import { openAtLogin } from "../lib/events";
import { startTrading } from "../lib/agent/golive";
import { TestTrade } from "../components/LiveStrip";
import { readTrend } from "../lib/market/trendFeed";
import { trendWords } from "../lib/quant/trend";
import { readAccount } from "../lib/desk";
import { sweep } from "../lib/agent/sweep";
import { blocks, unblock } from "../lib/agent/newsGuard";
import { CORE_SYMBOL, marks } from "../lib/agent/sleeves";
import { heldLimits, type HeldLimits, type HeldMode } from "../lib/agent/heldOrders";
import { store, type Autonomy } from "../lib/settings";

const MODE_COPY: Record<Autonomy, string> = {
  observe: "Research and judge only. Every proposal and verdict is recorded; nothing is sent.",
  propose: "Research and judge, then queue each order for you. GO and HOLD wait for your approval; approval re-reads live inputs first.",
  autopilot: "Research, judge and send GO orders automatically within your policy. HOLD waits for you; NO-GO is never sent. Exits by stop, trail and target run every cycle.",
};

function WillItTrade({ s }: { s: ReturnType<typeof store.settings> }) {
  const sub = useCallback((f: () => void) => robinhood.onChange(f) as () => void, []);
  useTick(sub);
  const live = s.venue === "robinhood" && robinhood.state === "connected" && !!s.rhAccount;
  const acct = useAsync(async () => (live ? readAccount() : null), [live, s.rhAccount], 30_000);
  const checks = readiness({
    settings: s,
    policy: store.policy(),
    killSwitch: store.killSwitch(),
    schedulerOn: autopilot.running(),
    broker: { state: robinhood.state, canPlaceEquity: robinhood.has("place_equity_order") },
    account: acct.data && !acct.error ? { equity: acct.data.equity, buyingPower: acct.data.detail?.buyingPower ?? null } : null,
    accountError: acct.error ? String(acct.error) : "",
  });
  const open = checks.filter((c) => c.state !== "ok").length;
  return (
    <section className="panel stack">
      <h3>Will it trade? {open ? `${open} thing${open > 1 ? "s" : ""} in the way` : "Ready to send live orders"}</h3>
      {checks.map((c) => (
        <div key={c.label} className="line">
          <span className={c.state === "ok" ? "v-GO" : c.state === "blocked" ? "v-NO-GO" : "v-HOLD"}>{c.state === "ok" ? "✓" : c.state === "blocked" ? "✕" : "?"} {c.label}</span>
          <span className="faint">{c.detail}</span>
        </div>
      ))}
      {robinhood.state === "connected" && <div className="row"><span className="label">Robinhood lets agents trade</span>{tradableProducts(robinhood.tools).map((p) => <span key={p.label} className={p.ok ? "v-GO" : "faint"}>{p.ok ? "✓" : "✕"} {p.label}</span>)}</div>}
      <span className="faint">Ready means orders can be sent, not that one will be. The market must be open for stocks, a name must score LONG, and every gate rule must pass.</span>
    </section>
  );
}

function AtLogin() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { if (isDesktop()) openAtLogin(null).then(setOn, () => undefined); }, []);
  if (on == null) return null;
  return <label className="row"><input type="checkbox" checked={on} onChange={(e) => openAtLogin(e.target.checked).then(setOn, () => undefined)} /> Open at login, so it carries on after a restart</label>;
}

/** One confirmed step from set-up to running. It never starts live trading without the person pressing the second button. */
function RunEverything({ s, save, saved }: { s: ReturnType<typeof store.settings>; save: (p: Partial<ReturnType<typeof store.settings>>) => void; saved: () => void }) {
  const [step, setStep] = useState<"idle" | "confirm" | "starting">("idle");
  const [err, setErr] = useState("");
  useTick(useCallback((f: () => void) => robinhood.onChange(f) as () => void, []));
  const connected = robinhood.state === "connected";
  const signingIn = robinhood.state === "connecting" || robinhood.state === "awaiting-browser";
  const now = mode({ running: autopilot.running(), settings: s, connected });
  const policy = store.policy();
  const trend = useAsync(async () => { const t = await readTrend(); if (!t) throw new Error("not enough recent daily prices"); return t; }, [], 15 * 60_000);
  const [hasKey, setHasKey] = useState(false);
  const [contracts, setContracts] = useState(store.policy().eventsLive);
  const [futures, setFutures] = useState(store.policy().futuresLive);
  useEffect(() => { if (step === "confirm" && isDesktop()) secrets.get("kalshi.key_id").then((k) => setHasKey(!!k), () => setHasKey(false)); }, [step]);
  async function go(real: boolean) {
    setStep("starting");
    setErr("");
    try {
      await startTrading({ live: real, contracts: hasKey && contracts, futures: hasKey && futures });
      saved();
      setStep("idle");
    } catch (e) {
      setErr((e as Error).message);
      setStep("idle");
    }
  }
  return (
    <section className="panel stack">
      <h3>{now.mode === "live" ? "Trading by itself" : now.mode === "paper" ? "You are on paper money" : "Start trading"}</h3>
      <p className={now.mode === "live" ? "v-GO" : "v-HOLD"} style={{ margin: 0 }} role="status">{now.say}</p>
      <p className="muted" style={{ margin: 0 }}>{now.mode === "live" ? "It starts again by itself when you reopen the app, and reconnects if Robinhood drops." : "One press connects Robinhood, picks your agent account, sets limits for your balance and starts trading."}</p>
      {policy.shortTerm && <div className="note"><b>Short-term plan.</b> {autopilot.cryptoNote() || "It reports here after the next check."}</div>}
      {!policy.shortTerm && policy.cryptoPct > 0 && <div className="note"><b>Crypto plan.</b> Up to {fmt.pct(policy.cryptoPct, 0, false)} of the account in Bitcoin, only while {policy.earlyBitcoin ? "it is rising above its 20-day average or is above its 100-day one" : "it is above its 100-day average"}. Otherwise that money {policy.parkIdle ? "waits in SPY" : "stays in cash"}. {autopilot.cryptoNote() ? autopilot.cryptoNote() : trend.data ? trendWords(trend.data, false, policy.parkIdle, policy.earlyBitcoin) : trend.error ? `Bitcoin's prices could not be read: ${trend.error}` : "Reading Bitcoin's prices…"}</div>}
      {err && <div className="note">{err}</div>}
      {now.mode === "live" && step === "idle" ? <><TestTrade /><div className="row"><button className="btn danger" onClick={() => { autopilot.stop(); save({ autonomy: "observe" }); }}>Stop everything</button></div></>
        : step === "idle" ? <div className="row">
            <button className="btn danger" disabled={!isDesktop() || signingIn} onClick={() => setStep("confirm")}>Start real trading…</button>
            {now.mode === "paper" ? <button className="btn ghost" onClick={() => { autopilot.stop(); save({ autonomy: "observe" }); }}>Stop paper trading</button>
              : <button className="btn ghost" onClick={() => go(false)}>Run on paper instead</button>}
          </div>
        : <div className="note stack">
            <div>This trades <b>real money</b> in your Robinhood agent account{s.rhAccount ? ` ••••${s.rhAccount.slice(-4)}` : ""} without asking you first. You could lose all of it. {connected ? "" : "Robinhood opens in your browser first, so you can sign in."}</div>
            {hasKey ? <>
              <label className="row"><input type="checkbox" checked={contracts} onChange={(e) => setContracts(e.target.checked)} /> Real money on Kalshi contracts too</label>
              <label className="row"><input type="checkbox" checked={futures} onChange={(e) => setFutures(e.target.checked)} /> Real money on Kalshi futures too (needs their futures approval)</label>
            </> : <div className="faint">Contracts and futures run by themselves on paper. For real money, add your Kalshi key in Settings first.</div>}
            <div className="row">
              <button className="btn danger" disabled={step === "starting"} onClick={() => go(true)}>{robinhood.state === "awaiting-browser" ? "Finish sign-in in your browser…" : step === "starting" ? "Starting…" : "Start with real money"}</button>
              <button className="btn ghost" onClick={() => setStep("idle")}>Cancel</button>
            </div>
          </div>}
      <AtLogin />
      <span className="faint">While it runs, closing the window only hides it and the Mac will not idle to sleep. Closing the lid still sleeps. Cmd+Q stops it and pulls resting Kalshi orders.</span>
    </section>
  );
}

const HELD_COPY: Record<HeldMode, string> = {
  off: "A held buy waits until you approve or reject it.",
  watch: "Nothing changes for your orders. The log shows what it would have sent or expired, so you can judge it first.",
  on: "Each held buy is checked again every minute. It is sent only if every rule says GO and it is inside these limits. Otherwise it expires.",
};

/** Autopilot's own buys that the gate put on HOLD. Turning it on takes a second press. */
function HeldOrders({ s, save }: { s: ReturnType<typeof store.settings>; save: (p: Partial<ReturnType<typeof store.settings>>) => void }) {
  const [ask, setAsk] = useState(false);
  const l = heldLimits(s.held);
  const set = (p: Partial<HeldLimits>) => save({ held: heldLimits({ ...l, ...p }) });
  return (
    <section className="panel stack">
      <h3>Buys on hold</h3>
      <Seg value={l.mode} options={["off", "watch", "on"] as const} onChange={(v) => { if (v === "on" && l.mode !== "on") setAsk(true); else { setAsk(false); set({ mode: v }); } }} />
      <p className="muted" style={{ margin: 0 }}>{HELD_COPY[l.mode]}</p>
      {ask && (
        <div className="note stack">
          <div>Held buys that clear every rule will be sent without asking you, on the <b>{s.venue === "paper" ? "paper venue" : "Robinhood account with real money"}</b>. Orders can lose money.</div>
          <div className="row">
            <button className="btn danger" onClick={() => { set({ mode: "on" }); setAsk(false); }}>Turn on</button>
            <button className="btn ghost" onClick={() => setAsk(false)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="row">
        <span className="label">Most per order $</span>
        <input className="input num" style={{ width: 70 }} type="number" min={1} step={0.5} value={l.maxDollars} onChange={(e) => set({ maxDollars: Number(e.target.value) })} />
        <span className="label">Stop when down today $</span>
        <input className="input num" style={{ width: 70 }} type="number" min={0.5} step={0.5} value={l.maxDayLoss} onChange={(e) => set({ maxDayLoss: Number(e.target.value) })} />
      </div>
      <span className="faint">Also: at most {fmt.pct(l.maxPct, 0, false)} of the account, volatility up to {fmt.pct(l.maxVol, 0, false)}, price within {fmt.pct(l.maxDrift, 1, false)} of when it was held, and {l.maxMinutes} minutes old at most. Sells, options and trades suggested in a chat always wait for you.</span>
    </section>
  );
}

export default function Analyst({ go }: { go: Nav }) {
  const sub = useCallback((f: () => void) => autopilot.onChange(f) as () => void, []);
  useTick(sub);
  const [s, setS] = useState(store.settings());
  const save = (patch: Partial<typeof s>) => {
    const next = { ...store.settings(), ...patch };
    setS(next);
    store.saveSettings(next);
  };
  const [confirmAuto, setConfirmAuto] = useState(false);
  const queue = autopilot.queue();
  const log = autopilot.log();
  const policy = store.policy();
  const [, refresh] = useState(0);
  useEffect(() => {
    const id = setInterval(() => refresh(n => n+1), 5000);
    return () => clearInterval(id);
  }, []);
  const report = radar();
  const history = observations().sort((a,b)=>b.at-a.at);
  const swept = sweep.rows().length;

  return (
    <div className="stack" style={{ gap: 28 }}>
      <div>
        <h1 className="page-title">Nosh X · Autopilot</h1>
        <p className="page-sub">Nosh X researches the strongest names the quant model finds across the whole market, proposes trades with a thesis and sources, and the gate decides. It learns from its measured track record each cycle, and never holds the order tools.</p>
      </div>

      <RunEverything s={s} save={save} saved={() => setS(store.settings())} />
      <WillItTrade s={s} />
      <HeldOrders s={s} save={save} />

      <section className="panel stack">
        <h3>Growth plan</h3>
        <div className="line"><span>Growth core</span><span className="faint">{policy.corePct > 0 ? `${fmt.pct(policy.corePct, 0, false)} of the account in ${CORE_SYMBOL}, bought and held` : "Off. Settings → Policy → Growth plan"}</span></div>
        <div className="line"><span>Bitcoin</span><span className="faint">{policy.cryptoPct > 0 ? `Up to ${fmt.pct(policy.cryptoPct, 0, false)} while its trend is up` : "Off"}</span></div>
        <div className="line"><span>Moonshot</span><span className="faint">{policy.moonshotPct > 0 ? `Up to ${fmt.pct(policy.moonshotPct, 0, false)} in one stock · ${marks.moonshots(store.accountScope(s)).join(", ") || "looking"}` : "Off"}</span></div>
        <div className="line"><span>News and crash guard</span><span className="faint">{policy.newsGuard ? "On · every 5 min while the scheduler runs and the market is open" : "Off"}</span></div>
        {Object.entries(blocks()).map(([sym, b]) => <div className="line" key={sym}><span className="v-NO-GO">{sym} blocked</span><span className="faint">{b.reason} <button className="btn sm ghost" onClick={() => { unblock(sym); refresh((n) => n + 1); }}>Allow again</button></span></div>)}
        <span className="faint">Selling after bad news limits the damage; the price has often already dropped. Options positions are not covered.</span>
      </section>

      <section className="panel stack">
        <h3>News radar · research only</h3>
        <p>Checks selected Yahoo headlines every minute while signed in on desktop. Signals require two publisher names within an hour, matching model direction and a 1% daily move. SELL requires a holding. No orders are sent.</p>
        {!report ? "Waiting for a current scan…" : <>
          <div>Checked {fmt.time(report.at)} · {report.account ?? "account unavailable"} · {report.failed} feed errors</div>
          {!report.rows.length && <div>No matching single-stock headlines in the sampled feeds.</div>}
          {report.rows.map(r => <button key={r.symbol} className="btn ghost" style={{textAlign:"left",whiteSpace:"normal",height:"auto"}} onClick={()=>go({page:"symbol",symbol:r.symbol})}>
            <strong>{r.action} · {r.symbol}</strong> {r.title} · {r.publisher} · {fmt.time(r.at)} · {r.reason}
          </button>)}
        </>}
      </section>
      <section className="panel stack">
        <h3>Shadow journal · {history.length} observations</h3>
        <p className="faint">Records the first directional signal per stock every 24 hours. Compares with the next available regular-session quote after 24 hours while the desk runs. Price moves only, no fills or fees.</p>
        {history.slice(0,8).map(r=><div className="line num" key={r.symbol+r.at}>
          <span>{fmt.time(r.at)} · {r.symbol} · {r.action}</span><span>{fmt.usd(r.entry)}</span>
          <span>{r.mark ? fmt.pct(r.mark/r.entry-1) : "Pending"}</span>
        </div>)}
      </section>
      <div className="grid cols-2">
        <div className="stack">
          <div className="label">Autonomy</div>
          <Seg
            value={s.autonomy}
            options={["observe", "propose", "autopilot"] as const}
            onChange={(v) => {
              if (v === "autopilot" && s.autonomy !== "autopilot") setConfirmAuto(true);
              else save({ autonomy: v });
            }}
          />
          <p className="muted" style={{ margin: 0 }}>{MODE_COPY[s.autonomy]}</p>
          {confirmAuto && (
            <div className="note stack">
              <div>
                Autopilot sends orders without asking, on the <b>{s.venue === "paper" ? "paper venue" : "Robinhood agentic account with real money"}</b>, within policy v{policy.version}. Trading involves risk of loss, and Claude's research can be wrong.
              </div>
              <div className="row">
                <button className="btn danger" onClick={() => { save({ autonomy: "autopilot" }); setConfirmAuto(false); }}>Enable autopilot</button>
                <button className="btn ghost" onClick={() => setConfirmAuto(false)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
        <div className="stack">
          <div className="label">Who runs each cycle</div>
          <div className="row">
            <button className={`btn sm ${s.driver === "noshx" ? "primary" : "ghost"}`} onClick={() => save({ driver: "noshx" })}>Nosh X agent</button>
            <button className={`btn sm ${s.driver === "pipeline" ? "primary" : "ghost"}`} onClick={() => save({ driver: "pipeline" })}>Fixed pipeline</button>
            <button className={`btn sm ${s.driver === "rules" ? "primary" : "ghost"}`} onClick={() => save({ driver: "rules" })}>Free rules (no AI)</button>
          </div>
          <p className="muted" style={{ margin: 0 }}>
            {s.driver === "rules"
              ? "No AI and no usage cost. The desk buys names its quant model rates LONG and exits by stop, trail, target or an AVOID reading. This model trailed buy-and-hold in the NVDA test."
              : s.driver === "noshx"
              ? "Nosh X decides what to research with the desk tools and proposes through the gate, using its track record."
              : "The desk builds dossiers for the top candidates and Nosh X returns one structured proposal per symbol."}
          </p>
          <div className="label">Universe</div>
          <Seg value={s.universe} options={["market", "watchlist"] as const} onChange={(v) => save({ universe: v })} />
          <p className="muted" style={{ margin: 0 }}>
            {s.universe === "market"
              ? `Every listed stock and ETF; ${swept.toLocaleString()} scored by the sweep. Candidates need ≥ $${fmt.compact(s.minAdvDollars)} daily volume and composite ≥ ${policy.minCompositeScore}.`
              : `Your watchlist: ${s.watchlist.join(", ")}.`}{" "}
            {s.universe === "market" && <button className="btn sm ghost" onClick={() => go({ page: "market" })}>Sweep →</button>}
          </p>
          <div className="row">
            <span className="label">Research per cycle</span>
            <input className="input num" style={{ width: 60 }} type="number" min={1} max={10} value={s.maxResearchPerCycle} onChange={(e) => save({ maxResearchPerCycle: Math.max(1, Math.min(10, Number(e.target.value))) })} />
            <span className="label">Every</span>
            <input className="input num" style={{ width: 70 }} type="number" min={5} value={s.cycleMinutes} onChange={(e) => save({ cycleMinutes: Math.max(5, Number(e.target.value)) })} />
            <span className="faint">min</span>
          </div>
        </div>
      </div>

      <div className="row">
        <button className="btn primary" disabled={autopilot.busy()} onClick={() => runCycle()}>{autopilot.busy() ? "Cycle running…" : "Run one cycle now"}</button>
        {autopilot.running() ? (
          <button className="btn" onClick={() => autopilot.stop()}>Stop scheduler</button>
        ) : (
          <button className="btn" onClick={() => autopilot.start()}>Start scheduler (every {s.cycleMinutes} min)</button>
        )}
        <span className="faint">Engine: {s.driver === "rules" ? "free rules, no AI" : s.engine === "api" ? `Anthropic API · ${s.model} · effort ${s.effort}` : s.engine === "local" ? `free AI · ${s.localModel || "no model chosen"}` : "your Claude account"}{s.localHelper && s.engine !== "local" && s.driver !== "rules" ? " + free AI reviewer" : ""} · venue {s.venue}</span>
      </div>

      <section className="panel">
        <h3>Queue</h3>
        {queue.length === 0 && <div className="empty">No proposals yet. Run a cycle.</div>}
        <div className="stack" style={{ gap: 18 }}>
          {queue.map((q) => {
            const d = q.prepared.decision;
            return (
              <div key={q.id} className="card stack">
                <div className="spread">
                  <div className="row">
                    <Stamp v={d.verdict} />
                    <button className="btn ghost" onClick={() => go({ page: "symbol", symbol: d.intent.symbol })}>
                      <span className="num" style={{ fontSize: 15 }}>{d.intent.side.toUpperCase()} {d.intent.quantity} {d.intent.option?.occ ?? d.intent.symbol}</span>
                    </button>
                    <span className="faint">{d.intent.origin}{q.proposal ? ` · conviction ${q.proposal.conviction} · ${q.proposal.horizon_days}d` : ""}</span>
                  </div>
                  <span className={`label ${q.status === "sent" ? "v-GO" : q.status === "pending" ? "v-HOLD" : ""}`}>{q.status}</span>
                </div>
                {q.proposal && (
                  <>
                    <div>{q.proposal.thesis}</div>
                    <div className="grid cols-2" style={{ gap: 16 }}>
                      <div><div className="label">Risks</div><ul style={{ margin: 0, paddingLeft: 18 }}>{q.proposal.risks.map((r, i) => <li key={i}>{r}</li>)}</ul></div>
                      <div><div className="label">Catalysts</div><ul style={{ margin: 0, paddingLeft: 18 }}>{q.proposal.catalysts.map((r, i) => <li key={i}>{r}</li>)}</ul></div>
                    </div>
                    {q.proposal.disagrees_with_model && <div className="note">The analyst disagrees with the quant model here.</div>}
                    {q.proposal.sources.length > 0 && (
                      <details>
                        <summary>{q.proposal.sources.length} sources</summary>
                        {q.proposal.sources.map((u) => <div key={u} className="receipt"><a href={u} target="_blank" rel="noreferrer">{u}</a></div>)}
                      </details>
                    )}
                  </>
                )}
                {!q.proposal && d.intent.thesis && <div>{d.intent.thesis}</div>}
                <details>
                  <summary>Gate: {d.rules.length} rules · policy v{d.policyVersion}</summary>
                  <RuleTable rules={d.rules} />
                </details>
                <div className="receipt">receipt {d.receipt}</div>
                <div className="spread">
                  <span className="faint">{q.note}</span>
                  {q.status === "pending" && (
                    <div className="row">
                      {d.verdict === "GO" && <button className="btn buy" onClick={() => autopilot.approve(q.id, false)}>Approve</button>}
                      {d.verdict === "HOLD" && <button className="btn" onClick={() => autopilot.approve(q.id, true)}>Override HOLD</button>}
                      <button className="btn ghost" onClick={() => autopilot.reject(q.id)}>Reject</button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="grid cols-2">
        <section className="panel">
          <h3>Activity</h3>
          <div className="log">
            {log.length === 0 && <div className="faint">Quiet.</div>}
            {[...log].reverse().map((l, i) => (
              <div key={i} className={l.level}>
                <span className="faint">{new Date(l.t).toLocaleTimeString()}</span> {l.text}
              </div>
            ))}
          </div>
        </section>
        <section className="panel">
          <h3>Policy the analyst is told</h3>
          <pre className="mono faint" style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0 }}>{policySummary(policy)}</pre>
          {autopilot.memo() && (
            <details style={{ marginTop: 12 }}>
              <summary>Last research memo</summary>
              <div className="memo">{autopilot.memo()}</div>
            </details>
          )}
        </section>
      </div>
    </div>
  );
}
