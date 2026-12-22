import { useEffect, useMemo, useState } from "react";
import type { Nav } from "../App";
import { Payoff } from "../components/Chart";
import { RuleTable, Stamp, Unfilled, fmt, useAsync } from "../components/ui";
import { atmIv, daysToExpiry, expectedMove, getChain, type OptionContract } from "../lib/market/cboe";
import { execute, prepare, type PreparedOrder } from "../lib/desk";
import { store } from "../lib/settings";

export default function Options({ initial, go }: { initial?: string; go: Nav }) {
  const [sym, setSym] = useState((initial ?? "SPY").toUpperCase());
  const [input, setInput] = useState(sym);
  const chain = useAsync(() => getChain(sym), [sym], 30_000);
  const [exp, setExp] = useState<string>("");
  const [width, setWidth] = useState(12);
  const [pick, setPick] = useState<OptionContract | null>(null);

  useEffect(() => {
    if (chain.data && (!exp || !chain.data.expirations.includes(exp))) {
      setExp(chain.data.expirations.find((e) => daysToExpiry(e) >= 7) ?? chain.data.expirations[0] ?? "");
    }
  }, [chain.data, exp]);

  const rows = useMemo(() => {
    if (!chain.data || !exp) return [];
    const legs = chain.data.contracts.filter((c) => c.expiration === exp);
    const strikes = [...new Set(legs.map((c) => c.strike))].sort((a, b) => a - b);
    const spot = chain.data.underlyingPrice;
    const atmIdx = strikes.reduce((bi, s, i) => (Math.abs(s - spot) < Math.abs(strikes[bi] - spot) ? i : bi), 0);
    return strikes.slice(Math.max(0, atmIdx - width), atmIdx + width + 1).map((k) => ({
      strike: k,
      call: legs.find((c) => c.strike === k && c.type === "call") ?? null,
      put: legs.find((c) => c.strike === k && c.type === "put") ?? null,
      atm: k === strikes[atmIdx],
    }));
  }, [chain.data, exp, width]);

  const em = chain.data && exp ? expectedMove(chain.data, exp) : null;
  const iv = chain.data && exp ? atmIv(chain.data, exp) : null;
  const cell = (c: OptionContract | null, side: "call" | "put") =>
    c ? (
      <>
        <td className="r num">{fmt.num(c.bid)}</td>
        <td className="r num">{fmt.num(c.ask)}</td>
        <td className="r num faint">{c.iv != null ? (c.iv * 100).toFixed(0) + "%" : "—"}</td>
        <td className="r num faint">{c.delta != null ? c.delta.toFixed(2) : "—"}</td>
        <td className="r num faint">{fmt.compact(c.openInterest)}</td>
      </>
    ) : (
      <td colSpan={5} className="faint" aria-label={`no ${side}`}>—</td>
    );

  return (
    <div className="grid cols-main">
      <div>
        <h1 className="page-title">Options</h1>
        <p className="page-sub">Full chains with greeks from Cboe's free delayed feed. Orders route through the gate and Robinhood's option tools; the desk only buys calls and puts to open (defined risk), and only when policy enables options.</p>
        <div className="row" style={{ marginBottom: 16 }}>
          <input className="input num" style={{ width: 120 }} value={input} onChange={(e) => setInput(e.target.value.toUpperCase())} onKeyDown={(e) => e.key === "Enter" && setSym(input.trim())} aria-label="Underlying" />
          <button className="btn" onClick={() => setSym(input.trim())}>Load chain</button>
          <button className="btn ghost" onClick={() => go({ page: "symbol", symbol: sym })}>{sym} chart →</button>
        </div>
        {chain.error && <Unfilled why={chain.error} />}
        {chain.data && (
          <>
            <div className="row wrap" style={{ gap: 24, marginBottom: 12 }}>
              <div><div className="label">Underlying</div><div className="num" style={{ fontSize: 22 }}>{fmt.usd(chain.data.underlyingPrice)}</div></div>
              <div><div className="label">ATM IV</div><div className="num" style={{ fontSize: 22 }}>{iv != null ? fmt.pct(iv, 1, false) : "—"}</div></div>
              <div><div className="label">Expected move</div><div className="num" style={{ fontSize: 22 }}>{em ? `±${fmt.usd(em.move)} (${fmt.pct(em.pct, 1, false)})` : "—"}</div></div>
              <div><div className="label">As of</div><div className="num faint">{fmt.time(chain.data.asOf)} · delayed {chain.data.delayedMinutes}m</div></div>
            </div>
            <div className="row wrap" style={{ marginBottom: 12 }}>
              <select className="input" style={{ width: 220 }} value={exp} onChange={(e) => setExp(e.target.value)} aria-label="Expiration">
                {chain.data.expirations.map((e) => (
                  <option key={e} value={e}>{e} · {daysToExpiry(e).toFixed(0)}d</option>
                ))}
              </select>
              <select className="input" style={{ width: 140 }} value={width} onChange={(e) => setWidth(Number(e.target.value))} aria-label="Strikes shown">
                <option value={6}>±6 strikes</option>
                <option value={12}>±12 strikes</option>
                <option value={25}>±25 strikes</option>
                <option value={500}>all strikes</option>
              </select>
            </div>
            <table className="t">
              <thead>
                <tr>
                  <th colSpan={5} style={{ textAlign: "center" }}>Calls</th>
                  <th className="r">Strike</th>
                  <th colSpan={5} style={{ textAlign: "center" }}>Puts</th>
                </tr>
                <tr>
                  <th className="r">Bid</th><th className="r">Ask</th><th className="r">IV</th><th className="r">Δ</th><th className="r">OI</th>
                  <th></th>
                  <th className="r">Bid</th><th className="r">Ask</th><th className="r">IV</th><th className="r">Δ</th><th className="r">OI</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.strike} className={r.atm ? "atm" : ""}>
                    <ClickCells c={r.call} onPick={setPick} active={pick?.occ === r.call?.occ}>{cell(r.call, "call")}</ClickCells>
                    <td className="r num" style={{ fontWeight: 600, background: r.strike <= chain.data!.underlyingPrice ? "var(--surface)" : undefined }}>{r.strike.toFixed(r.strike % 1 ? 1 : 0)}</td>
                    <ClickCells c={r.put} onPick={setPick} active={pick?.occ === r.put?.occ}>{cell(r.put, "put")}</ClickCells>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
      <aside>{pick && chain.data ? <OptionTicket c={pick} spot={chain.data.underlyingPrice} symbol={sym} /> : <div className="ticket faint">Pick a contract (click its bid/ask) to open a ticket.</div>}</aside>
    </div>
  );
}

function ClickCells({ c, onPick, active, children }: { c: OptionContract | null; onPick: (c: OptionContract) => void; active: boolean; children: React.ReactNode }) {
  return (
    <td colSpan={5} style={{ padding: 0, cursor: c ? "pointer" : "default", background: active ? "var(--hover)" : undefined }} onClick={() => c && onPick(c)}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <tbody>
          <tr>{children}</tr>
        </tbody>
      </table>
    </td>
  );
}

function OptionTicket({ c, spot, symbol }: { c: OptionContract; spot: number; symbol: string }) {
  const [qty, setQty] = useState("1");
  const [limit, setLimit] = useState(((c.bid + c.ask) / 2).toFixed(2));
  const [effect, setEffect] = useState<"open" | "close">("open");
  const [prep, setPrep] = useState<PreparedOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const settings = store.settings();
  useEffect(() => {
    setLimit(((c.bid + c.ask) / 2).toFixed(2));
    setPrep(null);
    setMsg("");
  }, [c.occ, c.bid, c.ask]);
  const premium = Number(limit);
  const n = Number(qty);

  return (
    <div className="ticket stack" style={{ gap: 10 }}>
      <div className="label">{symbol} {c.expiration} {c.strike} {c.type.toUpperCase()}</div>
      <div className="num receipt">{c.occ}</div>
      <div className="line"><span>Bid / Ask</span><span className="num">{fmt.num(c.bid)} / {fmt.num(c.ask)}</span></div>
      <div className="line"><span>Δ Γ Θ ν</span><span className="num faint">{[c.delta, c.gamma, c.theta, c.vega].map((x) => (x == null ? "—" : x.toFixed(3))).join("  ")}</span></div>
      <div className="line"><span>Action</span>
        <select className="input" style={{ width: 150 }} value={effect} onChange={(e) => { setEffect(e.target.value as "open" | "close"); setPrep(null); }}>
          <option value="open">Buy to open</option>
          <option value="close">Sell to close</option>
        </select>
      </div>
      <div className="line"><span>Contracts</span><input className="input num" value={qty} onChange={(e) => { setQty(e.target.value); setPrep(null); }} /></div>
      <div className="line"><span>Limit (per share)</span><input className="input num" value={limit} onChange={(e) => { setLimit(e.target.value); setPrep(null); }} /></div>
      <div className="line"><span className="serif" style={{ fontSize: 18 }}>{effect === "open" ? "Max loss" : "Est. credit"}</span><span className="num">{fmt.usd(premium * 100 * (n || 0))}</span></div>
      {effect === "open" && premium > 0 && <Payoff type={c.type} strike={c.strike} premium={premium} spot={spot} />}
      {!prep ? (
        <button
          className={`btn ${effect === "open" ? "buy" : "sell"}`}
          disabled={busy || !(n >= 1) || !(premium > 0)}
          onClick={async () => {
            setBusy(true);
            setMsg("");
            try {
              setPrep(
                await prepare({
                  id: crypto.randomUUID(),
                  createdAt: Date.now(),
                  origin: "person",
                  venue: settings.venue,
                  instrument: "option",
                  symbol,
                  side: effect === "open" ? "buy" : "sell",
                  quantity: Math.floor(n),
                  orderType: "limit",
                  limitPrice: premium,
                  estPrice: premium,
                  option: { occ: c.occ, type: c.type, strike: c.strike, expiration: c.expiration, positionEffect: effect },
                }),
              );
            } catch (e) {
              setMsg((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Reading…" : "Review with the gate"}
        </button>
      ) : (
        <div className="stack">
          <Stamp v={prep.decision.verdict} />
          <RuleTable rules={prep.decision.rules} />
          <div className="receipt">receipt {prep.decision.receipt}</div>
          {prep.decision.verdict !== "NO-GO" && (
            <button
              className="btn primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const r = await execute(prep, { override: prep.decision.verdict === "HOLD", by: "person" });
                setMsg(r.message);
                setPrep(null);
                setBusy(false);
              }}
            >
              {prep.decision.verdict === "HOLD" ? "Override HOLD and submit" : "Submit"}
            </button>
          )}
          <button className="btn ghost sm" onClick={() => setPrep(null)}>Edit</button>
        </div>
      )}
      {msg && <div className="note">{msg}</div>}
    </div>
  );
}
