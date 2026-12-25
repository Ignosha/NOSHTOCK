import { useState } from "react";
import type { Nav } from "../App";
import { engineStatus, futuresClose, futuresOpen } from "../lib/events";
import { store } from "../lib/settings";
import { Spark } from "../components/Chart";
import { Section, Unfilled, fmt, tone, useAsync } from "../components/ui";
import { getSeries } from "../lib/market/yahoo";
import type { Series } from "../lib/market/types";

const GROUPS: { name: string; items: { s: string; n: string }[] }[] = [
  { name: "Equity indexes", items: [{ s: "ES=F", n: "E-mini S&P 500" }, { s: "NQ=F", n: "E-mini Nasdaq 100" }, { s: "YM=F", n: "E-mini Dow" }, { s: "RTY=F", n: "E-mini Russell 2000" }] },
  { name: "Rates", items: [{ s: "ZT=F", n: "2-Year Note" }, { s: "ZF=F", n: "5-Year Note" }, { s: "ZN=F", n: "10-Year Note" }, { s: "ZB=F", n: "30-Year Bond" }] },
  { name: "Energy", items: [{ s: "CL=F", n: "WTI Crude" }, { s: "BZ=F", n: "Brent Crude" }, { s: "NG=F", n: "Natural Gas" }, { s: "RB=F", n: "RBOB Gasoline" }] },
  { name: "Metals", items: [{ s: "GC=F", n: "Gold" }, { s: "SI=F", n: "Silver" }, { s: "HG=F", n: "Copper" }, { s: "PL=F", n: "Platinum" }] },
  { name: "Agriculture", items: [{ s: "ZC=F", n: "Corn" }, { s: "ZS=F", n: "Soybeans" }, { s: "ZW=F", n: "Wheat" }, { s: "KC=F", n: "Coffee" }] },
  { name: "Currencies & crypto", items: [{ s: "6E=F", n: "Euro FX" }, { s: "6J=F", n: "Japanese Yen" }, { s: "DX-Y.NYB", n: "US Dollar Index" }, { s: "BTC=F", n: "Bitcoin (CME)" }] },
];

export default function Futures({ go }: { go: Nav }) {
  const all = GROUPS.flatMap((g) => g.items.map((i) => i.s));
  const data = useAsync(
    async () => {
      const out: Record<string, Series | Error> = {};
      await Promise.all(all.map(async (s) => (out[s] = await getSeries(s, "1D").catch((e) => e as Error))));
      return out;
    },
    [],
    20_000,
  );
  return (
    <div>
      <h1 className="page-title">Futures</h1>
      <p className="page-sub">
        Trade perpetual futures on Kalshi below, by hand or automatically. Under that, live prices for the big front-month contracts.
      </p>
      <TradeFutures />
      {data.error && <Unfilled why={data.error} />}
      <div className="grid cols-3">
        {GROUPS.map((g) => (
          <section key={g.name} className="panel">
            <h3>{g.name}</h3>
            {g.items.map((i) => {
              const x = data.data?.[i.s];
              const ok = x && !(x instanceof Error);
              return (
                <button key={i.s} className="row" onClick={() => go({ page: "symbol", symbol: i.s })} style={{ width: "100%", border: 0, borderBottom: "1px solid var(--rule-soft)", background: "transparent", padding: "10px 0", cursor: "pointer", textAlign: "left" }}>
                  <div style={{ flex: 1 }}>
                    <div>{i.n}</div>
                    <div className="faint num" style={{ fontSize: 11 }}>{i.s}</div>
                  </div>
                  {ok ? <Spark values={x.bars.map((b) => b.c)} up={x.quote.change >= 0} /> : null}
                  <div style={{ textAlign: "right", minWidth: 96 }}>
                    <div className="num">{ok ? fmt.num(x.quote.price) : "—"}</div>
                    <span className={`chip ${ok ? tone(x.quote.changePct) : ""}`}>{ok ? fmt.pct(x.quote.changePct) : data.loading ? "…" : "unfilled"}</span>
                  </div>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

function TradeFutures() {
  const q = useAsync(engineStatus, [], 1_500);
  const s = q.data;
  const [ticker, setTicker] = useState("KXBTCPERP");
  const [dollars, setDollars] = useState("5");
  const [sure, setSure] = useState<boolean | null>(null); // the side waiting for a second press
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const live = store.policy().futuresLive;
  const m = s?.perps.find((p) => p.ticker === ticker);
  const amount = Number(dollars);
  const run = async (f: () => Promise<string>) => {
    setBusy(true);
    setMsg("Sending…");
    await f().then(setMsg, (e) => setMsg(String(e)));
    setSure(null);
    setBusy(false);
  };
  if (q.error && !s) return <Section title="Trade futures"><Unfilled why={String(q.error)} /></Section>;
  const open = s?.futures.filter((p) => ["open", "sending", "unknown"].includes(p.state)) ?? [];
  const done = s?.futures.filter((p) => p.state === "closed") ?? [];
  return (
    <Section title="Trade futures" aside={<span className={live ? "v-NO-GO" : "faint"}>{live ? "REAL MONEY" : `paper · ${fmt.usd(s?.futures_paper ?? null)}`}</span>}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <select className="input" aria-label="Market" value={ticker} onChange={(e) => { setTicker(e.target.value); setSure(null); }}>
          {!m && <option value={ticker}>{s ? "Choose a market" : "Loading markets…"}</option>}
          {s?.perps.map((p) => <option key={p.ticker} value={p.ticker}>{p.title || p.ticker}{p.open ? "" : " (closed)"}</option>)}
        </select>
        <label>$ <input className="input num" style={{ width: 90 }} value={dollars} onChange={(e) => { setDollars(e.target.value); setSure(null); }} aria-label="Amount in dollars" /></label>
        {sure == null ? <>
          <button className="btn buy" disabled={busy || !m?.open || !(amount > 0)} onClick={() => (live ? setSure(true) : run(() => futuresOpen(ticker, true, amount, false)))}>Long (price rises)</button>
          <button className="btn sell" disabled={busy || !m?.open || !(amount > 0)} onClick={() => (live ? setSure(false) : run(() => futuresOpen(ticker, false, amount, false)))}>Short (price falls)</button>
        </> : <>
          <button className="btn danger" disabled={busy} onClick={() => run(() => futuresOpen(ticker, sure, amount, true))}>Send real {sure ? "LONG" : "SHORT"} for {fmt.usd(amount)}</button>
          <button className="btn ghost" onClick={() => setSure(null)}>Cancel</button>
        </>}
      </div>
      <p className="faint">{m ? `Bid $${m.bid} · ask $${m.ask} per contract. ` : ""}Yours get a 3% stop and a 6% target, watched every second while the app is open. Positions never use borrowed money.</p>
      {msg && <div className="note" role="status">{msg}</div>}
      <p className="faint">Automatic futures trade Bitcoin only: long while its trend is up, short while it is down, by the same averages as the Bitcoin plan, with half the futures balance and no borrowed money. A short loses when Bitcoin rises, and there is no close stop, so a sudden jump hurts.</p>
      <div className="line"><span>Automatic futures</span><span className="faint">{s?.notes.futures ?? "starting…"}</span></div>
      {open.map((p) => {
        const now = s?.perps.find((x) => x.ticker === p.ticker);
        const price = now ? (p.long ? now.bid : now.ask) : null;
        const gain = price == null ? null : (price - p.entry) * p.contracts * (p.long ? 1 : -1) - p.fees;
        return <div className="line" key={p.id}>
          <span><strong>{p.live ? "LIVE" : "PAPER"} · {p.long ? "LONG" : "SHORT"}</strong> {p.contracts} {p.ticker}<br /><span className="faint">{p.why} · in at ${p.entry.toFixed(4)} {p.why.includes("-day trend") ? " · closes when the trend turns" : ` · stop $${p.stop.toFixed(4)} · target $${p.target.toFixed(4)}`}{p.state !== "open" ? ` · ${p.state} ${p.note}` : ""}</span></span>
          <span className="row"><span className={`num ${gain == null ? "" : gain >= 0 ? "up" : "down"}`}>{fmt.usd(gain)}</span><button className="btn sm" disabled={busy} onClick={() => run(() => futuresClose(p.id))}>Close</button></span>
        </div>;
      })}
      {done.slice(0, 10).map((p) => <div className="line" key={p.id}>
        <span>{p.live ? "LIVE" : "PAPER"} · {p.long ? "LONG" : "SHORT"} {p.ticker}<br /><span className="faint">{p.note}</span></span>
        <span className={`num ${(p.pnl ?? 0) >= 0 ? "up" : "down"}`}>{fmt.usd(p.pnl)}</span>
      </div>)}
    </Section>
  );
}
