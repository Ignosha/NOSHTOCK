import { useCallback, useEffect, useRef, useState } from "react";
import type { Nav } from "../App";
import { Section, Stamp, Unfilled, fmt, tone, useAsync, useTick } from "../components/ui";
import { autopilot, runCycle } from "../lib/agent/autopilot";
import { isDesktop } from "../lib/native";
import { isHostedPreview } from "../lib/preview";
import type { ChatTurn } from "../lib/noshx/agent";
import { loadMemory, scorecard } from "../lib/noshx/memory";
import { store } from "../lib/settings";

const LOG_KEY = "noshtock.noshx.chat";
const SUGGEST = [
  "What's the market doing today?",
  "Find me the three best setups from the latest sweep.",
  "Should I buy NVDA here? Check everything first.",
  "How is my portfolio positioned?",
  "Review your track record and save any lessons.",
];

const TOOL_WORDS: Record<string, string> = {
  get_quote: "reading a live quote",
  search_symbols: "looking up tickers",
  get_quant: "scoring the quant factors",
  get_dossier: "building a full dossier",
  get_news: "reading headlines",
  get_options: "reading the options chain",
  get_crypto_market: "reading the crypto market",
  get_market_candidates: "checking the market sweep",
  get_account: "reading your account",
  get_policy: "reading your policy",
  read_ledger: "reading the ledger",
  get_track_record: "measuring its track record",
  remember_lesson: "saving a lesson",
  propose_trade: "sending a proposal to the gate",
};

function loadLog(): ChatTurn[] {
  try {
    const rows = JSON.parse(localStorage.getItem(LOG_KEY) ?? "[]");
    return Array.isArray(rows) ? rows.filter(r => r && typeof r.text === "string" && Array.isArray(r.sources ?? [])) : [];
  } catch {
    return [];
  }
}

export default function NoshX({ go }: { go: Nav }) {
  const s = store.settings();
  const [log, setLog] = useState<ChatTurn[]>(loadLog);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const logBox = useRef<HTMLDivElement>(null);
  const mem = useAsync(() => (isDesktop() ? loadMemory(true) : Promise.reject(new Error("The track record is read from the ledger in the desktop app."))), [log.length]);

  useEffect(() => {
    try { localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-120))); }
    catch { setErr("Chat history could not be saved locally."); }
    const el = logBox.current; // scroll the conversation only, never the page around it
    if (el) el.scrollTop = el.scrollHeight;
  }, [log, activity]);

  async function send(text: string) {
    const msg = text.trim();
    if (!msg || busy) return;
    setDraft("");
    setErr("");
    setActivity([]);
    setLog((l) => [...l, { role: "user", text: msg, at: Date.now() }]);
    setBusy(true);
    let off: (() => void) | undefined;
    try {
      const { noshx, onToolUse } = await import("../lib/noshx/agent");
      off = onToolUse((name) => setActivity((a) => [...a, TOOL_WORDS[name] ?? name].slice(-6)));
      const turn = await noshx.send(msg);
      setLog((l) => [...l, turn]);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      off?.();
      setBusy(false);
      setActivity([]);
    }
  }

  const sc = mem.data ? scorecard(mem.data) : null;

  return (
    <div className="stack" style={{ gap: 20 }}>
      <div className="spread">
        <div>
          <div className="nx-mark">Nosh <b>X</b></div>
          <p className="page-sub" style={{ marginTop: 6 }}>
            The desk's AI, running on Claude. It reads live data with the desk's tools, proposes trades only through the gate, and learns from its measured record.
          </p>
        </div>
        <div className="stack" style={{ gap: 6, alignItems: "flex-end" }}>
          <span className="faint">{isHostedPreview() ? "On your Claude account · web preview" : <>{s.engine === "cli" ? "On your Claude account" : s.engine === "local" ? "Free local AI (Autopilot only)" : "On your API key"} · <button className="btn sm ghost" onClick={() => go({ page: "settings" })}>change</button></>}</span>
          {s.venue === "paper" ? <span className="chip up">Paper · simulated cash</span> : <span className="chip down">Live · Robinhood · real money</span>}
          <span className="faint">autonomy: {s.autonomy}</span>
        </div>
      </div>

      <div className="nx">
        <div className="stack" style={{ gap: 12 }}>
          <div className="nx-log" ref={logBox}>
            {!log.length && (
              <div className="faint" style={{ padding: "24px 0" }}>
                Ask about any stock, coin, option or your account. Nosh X checks live data before it answers, and anything it wants to buy or sell goes to the gate.
              </div>
            )}
            {log.map((t, i) => (
              <div key={i} className={`nx-turn ${t.role}`}>
                {t.role === "noshx" && <div className="nx-who">Nosh X{t.meta ? ` · ${t.meta}` : ""}</div>}
                {t.text}
                {t.sources && t.sources.length > 0 && (
                  <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>
                    Sources:{" "}
                    {t.sources.slice(0, 8).map((x, j) => (
                      <a key={j} href={x.url} target="_blank" rel="noreferrer" style={{ marginRight: 10 }}>
                        {x.title || new URL(x.url).hostname}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {busy && (
              <div className="nx-turn noshx">
                <div className="nx-who">Nosh X</div>
                <span className="faint">{activity.length ? activity.map((a, i) => <div key={i}>· {a}</div>) : "thinking…"}</span>
              </div>
            )}
          </div>
          {err && <Unfilled why={err} />}
          {!log.length && (
            <div className="nx-suggest">
              {SUGGEST.map((q) => (
                <button key={q} className="btn sm ghost" onClick={() => send(q)} disabled={busy}>
                  {q}
                </button>
              ))}
            </div>
          )}
          <div className="nx-compose">
            <textarea
              className="input"
              placeholder="Message Nosh X"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send(draft);
                }
              }}
            />
            <div className="stack" style={{ gap: 6 }}>
              <button className="btn buy" disabled={busy || !draft.trim()} onClick={() => send(draft)}>
                {busy ? "Working…" : "Send"}
              </button>
              <button
                className="btn sm ghost"
                disabled={busy}
                onClick={() => {
                  void import("../lib/noshx/agent").then(({ noshx }) => noshx.reset()).catch(() => setErr("Could not reset the AI session."));
                  setLog([]);
                }}
              >
                New chat
              </button>
            </div>
          </div>
        </div>

        <aside className="stack" style={{ gap: 20 }}>
          {isHostedPreview() ? (
            <Section title="Auto-trading">
              <div className="faint">Auto-trading runs in the desktop app, where Nosh X has the desk tools, the gate, the ledger and your broker. In this preview, chat with it: answers use live web search with sources.</div>
            </Section>
          ) : (
            <AutoTrade go={go} />
          )}
          <Section title="Track record" aside={<button className="btn sm ghost" disabled={busy} onClick={() => send("Review your track record and save any lessons the record supports.")}>Review</button>}>
            {mem.error && <div className="faint">{mem.error}</div>}
            {mem.loading && !mem.data && <div className="faint">Measuring from the ledger…</div>}
            {sc && (
              <div className="stack" style={{ gap: 6 }}>
                <div className="line"><span>Calls scored vs SPY</span><span className="num">{sc.scoredCalls}</span></div>
                <div className="line"><span>Hit rate</span><span className="num">{fmt.pct(sc.hitRate, 0, false)}</span></div>
                <div className="line"><span>BUY calls vs SPY</span><span className={`num ${tone(sc.avgExcessBuys)}`}>{fmt.pct(sc.avgExcessBuys)}</span></div>
                <div className="line"><span>High-conviction hit rate</span><span className="num">{fmt.pct(sc.highConvHit, 0, false)}</span></div>
                <div className="line"><span>Trades (closed)</span><span className="num">{sc.trades} ({sc.closedTrades})</span></div>
                <div className="line"><span>Trade win rate</span><span className="num">{fmt.pct(sc.tradeWinRate, 0, false)}</span></div>
                <div className="line"><span>P&amp;L</span><span className={`num ${tone(sc.totalPnl)}`}>{fmt.usd(sc.totalPnl)}</span></div>
                {sc.scoredCalls === 0 && sc.trades === 0 && <div className="faint">No record yet. Calls are scored after three days; trades are marked to the live price.</div>}
              </div>
            )}
          </Section>

          {mem.data && mem.data.calls.length > 0 && (
            <Section title="Recent calls">
              <table className="t">
                <tbody>
                  {mem.data.calls.slice(-8).reverse().map((c, i) => (
                    <tr key={i} className="click" onClick={() => go({ page: "symbol", symbol: c.symbol })}>
                      <td className="num">{c.symbol}</td>
                      <td className="faint">{c.action} {c.conviction}</td>
                      <td className={`r num ${tone(c.excess)}`}>{fmt.pct(c.excess, 1)}</td>
                      <td className="r">{c.right == null ? <span className="faint">—</span> : c.right ? <span className="up">✓</span> : <span className="down">✗</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="faint" style={{ fontSize: 11 }}>Return vs SPY since the call.</div>
            </Section>
          )}

          <Section title="Lessons">
            {mem.data && !mem.data.lessons.length && <div className="faint">None saved yet. Nosh X writes lessons when you ask it to review its record.</div>}
            {mem.data?.lessons.slice(-10).reverse().map((l, i) => (
              <div key={i} style={{ marginBottom: 8 }}>
                <div className="faint num" style={{ fontSize: 11 }}>{fmt.time(l.at)}</div>
                <div>{l.text}</div>
              </div>
            ))}
          </Section>
        </aside>
      </div>
    </div>
  );
}

function AutoTrade({ go }: { go: Nav }) {
  const sub = useCallback((f: () => void) => autopilot.onChange(f) as () => void, []);
  useTick(sub);
  const [s, setS] = useState(store.settings());
  const [confirm, setConfirm] = useState(false);
  const save = (patch: Partial<typeof s>) => {
    const next = { ...s, ...patch };
    store.saveSettings(next);
    setS(next);
  };
  const on = autopilot.running() && s.autonomy === "autopilot" && s.driver === "noshx";
  const live = s.venue === "robinhood";
  const nxOrders = autopilot.queue().filter((q) => q.proposal).slice(0, 6);
  const log = autopilot.log().slice(-6).reverse();

  function start() {
    save({ autonomy: "autopilot", driver: "noshx" });
    autopilot.start();
    setConfirm(false);
  }
  function stop() {
    autopilot.stop();
    save({ autonomy: "propose" });
  }

  return (
    <Section title="Auto-trading" aside={on ? <span className="chip up">on</span> : <span className="faint">off</span>}>
      <div className="stack" style={{ gap: 10 }}>
        <div className="faint">
          Every {s.cycleMinutes} min Nosh X checks exits, scans {s.universe === "market" ? "the full-market sweep" : "your watchlist"}, researches the best names and proposes up to {s.maxResearchPerCycle} entries. The gate decides; GO orders are sent, HOLD waits for you, NO-GO never goes.
        </div>
        <div className="line">
          <span>Venue</span>
          {live ? <span className="chip down">Live · real money</span> : <span className="chip up">Paper · simulated</span>}
        </div>
        <div className="line">
          <span>Every</span>
          <select className="input" style={{ width: 110 }} value={s.cycleMinutes} onChange={(e) => save({ cycleMinutes: Number(e.target.value) })} disabled={on}>
            {[5, 15, 30, 60, 120, 240].map((m) => <option key={m} value={m}>{m} min</option>)}
          </select>
        </div>
        {!on && !confirm && (
          <button className="btn buy" onClick={() => setConfirm(true)}>Let Nosh X trade automatically</button>
        )}
        {confirm && (
          <div className="stack card" style={{ gap: 8 }}>
            <div>
              Nosh X will send GO orders on the <b>{live ? "live Robinhood account with real money" : "paper account (simulated cash)"}</b> without asking, within your policy. The kill switch stops it at once.
            </div>
            <div className="row">
              <button className={`btn ${live ? "sell" : "buy"}`} onClick={start}>Start auto-trading</button>
              <button className="btn ghost" onClick={() => setConfirm(false)}>Cancel</button>
            </div>
            <button className="btn sm ghost" onClick={() => go({ page: "settings" })}>Review policy first</button>
          </div>
        )}
        {on && <button className="btn" onClick={stop}>Stop auto-trading</button>}
        <button
          className="btn ghost"
          disabled={autopilot.busy()}
          onClick={() => {
            save({ driver: "noshx" });
            runCycle();
          }}
        >
          {autopilot.busy() ? "Cycle running…" : `Run one test cycle now (${s.autonomy})`}
        </button>
        <div className="faint" style={{ fontSize: 12 }}>
          A test cycle uses the current autonomy: observe records only, propose queues orders for your approval on the Autopilot page, autopilot sends GO orders.
        </div>
        {log.length > 0 && (
          <div className="stack" style={{ gap: 2, fontSize: 12 }}>
            {log.map((l, i) => (
              <div key={i} className={l.level === "error" ? "down" : l.level === "warn" ? "faint" : ""}>
                <span className="faint num">{fmt.time(l.t)}</span> {l.text}
              </div>
            ))}
          </div>
        )}
        {nxOrders.length > 0 && (
          <table className="t">
            <tbody>
              {nxOrders.map((q) => {
                const i = q.prepared.decision.intent;
                return (
                  <tr key={q.id} className="click" onClick={() => go({ page: "analyst" })}>
                    <td className="num">{i.side.toUpperCase()} {i.symbol}</td>
                    <td className="r num">{Number(i.quantity.toFixed(4))}</td>
                    <td><Stamp v={q.prepared.decision.verdict} /></td>
                    <td className="faint">{q.status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Section>
  );
}
