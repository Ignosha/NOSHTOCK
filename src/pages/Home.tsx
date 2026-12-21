import { useEffect, useState } from "react";
import type { Nav } from "../App";
import { LineChart, Spark } from "../components/Chart";
import { Fresh, Section, Stamp, Unfilled, fmt, tone, useAsync } from "../components/ui";
import { readAccount } from "../lib/desk";
import { getQuotes, getSeries } from "../lib/market/yahoo";
import { nativeLedger, isDesktop } from "../lib/native";
import { store } from "../lib/settings";
import type { Series } from "../lib/market/types";
import type { Decision } from "../lib/gate/gate";

const STRIP = [
  { s: "SPY", n: "S&P 500" },
  { s: "QQQ", n: "Nasdaq 100" },
  { s: "DIA", n: "Dow" },
  { s: "IWM", n: "Russell 2000" },
  { s: "^VIX", n: "VIX" },
  { s: "ES=F", n: "S&P fut" },
  { s: "CL=F", n: "Crude" },
  { s: "BTC-USD", n: "Bitcoin" },
];

function MarketStrip({ go }: { go: Nav }) {
  const q = useAsync(() => getQuotes(STRIP.map((x) => x.s)), [], 30_000);
  return (
    <div className="strip">
      {STRIP.map((x) => {
        const v = q.data?.[x.s];
        const ok = v && !(v instanceof Error);
        return (
          <button key={x.s} onClick={() => go({ page: "symbol", symbol: x.s })}>
            <div className="label">{x.n}</div>
            <div className="num">{ok ? fmt.num(v.price) : "—"}</div>
            <div className={`num ${ok ? tone(v.changePct) : "faint"}`} style={{ fontSize: 12 }}>
              {ok ? fmt.pct(v.changePct) : q.loading ? "…" : "unfilled"}
            </div>
          </button>
        );
      })}
    </div>
  );
}

function Watchlist({ go }: { go: Nav }) {
  const [list, setList] = useState(store.settings().watchlist);
  useEffect(() => {
    const f = () => setList(store.settings().watchlist);
    window.addEventListener("noshtock:settings", f);
    return () => window.removeEventListener("noshtock:settings", f);
  }, []);
  const series = useAsync(
    async () => {
      const out: Record<string, Series | null> = {};
      await Promise.all(list.map(async (s) => (out[s] = await getSeries(s, "1D").catch(() => null))));
      return out;
    },
    [list.join(",")],
    60_000,
  );
  return (
    <div className="wl">
      <div className="head spread">
        <span className="serif" style={{ fontSize: 22 }}>Watchlist</span>
        <span className="faint" style={{ fontSize: 12 }}>today</span>
      </div>
      {list.map((s) => {
        const x = series.data?.[s];
        return (
          <button key={s} className="item" onClick={() => go({ page: "symbol", symbol: s })}>
            <div>
              <div className="num" style={{ fontWeight: 500 }}>{s}</div>
              <div className="faint" style={{ fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 120 }}>{x?.quote.name ?? ""}</div>
            </div>
            {x ? <Spark values={x.bars.map((b) => b.c)} up={x.quote.change >= 0} /> : <span />}
            <div style={{ textAlign: "right" }}>
              <div className="num">{x ? fmt.num(x.quote.price) : "—"}</div>
              <span className={`chip ${x ? tone(x.quote.changePct) : ""}`}>{x ? fmt.pct(x.quote.changePct) : series.loading ? "…" : "unfilled"}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export default function Home({ go }: { go: Nav }) {
  const acct = useAsync(() => readAccount(), [], 60_000);
  const spy = useAsync(() => getSeries("SPY", "1D"), [], 60_000);
  const decisions = useAsync(
    async () =>
      isDesktop()
        ? (await nativeLedger.read(40))
            .map((r) => JSON.parse(r.payload))
            .filter((p) => p.kind === "decision")
            .map((p) => p.decision as Decision)
            .reverse()
            .slice(0, 6)
        : [],
    [],
    30_000,
  );
  const [hover, setHover] = useState<number | null>(null);

  const venue = store.settings().venue;
  const snaps = store.snapshots().filter((s) => s.venue === venue);
  const day = store.day();
  const equity = acct.data?.equity ?? null;
  const dayChange = equity != null && day.startEquity ? equity - day.startEquity : null;
  const useSnaps = snaps.length >= 2;

  return (
    <div>
      <MarketStrip go={go} />
      <div className="grid cols-main">
        <div className="stack" style={{ gap: 24 }}>
          <div>
            <div className="label">{venue === "paper" ? "Paper account (live prices)" : "Robinhood agentic account"}</div>
            {acct.error ? (
              <Unfilled why={acct.error} />
            ) : (
              <>
                <div className="big">{fmt.usd(hover ?? equity)}</div>
                <div className={`num ${tone(dayChange)}`}>
                  {dayChange == null ? <span className="faint">today's change fills after the first reading of the day</span> : `${dayChange >= 0 ? "+" : ""}${fmt.usd(dayChange)} (${fmt.pct(dayChange / (day.startEquity as number))}) today`}
                </div>
                {acct.data && <Fresh at={acct.data.readAt} source={venue === "paper" ? "Marked at Yahoo Finance quotes" : "Robinhood"} staleAfter={90_000} />}
              </>
            )}
          </div>
          {useSnaps ? (
            <div>
              <LineChart points={snaps.map((s) => ({ t: s.t, v: s.equity }))} onHover={(p) => setHover(p?.v ?? null)} />
              <div className="faint" style={{ fontSize: 12 }}>Equity curve from {snaps.length} recorded readings since {fmt.time(snaps[0].t)}.</div>
            </div>
          ) : spy.data ? (
            <div>
              <LineChart points={spy.data.bars.map((b) => ({ t: b.t, v: b.c }))} baseline={spy.data.quote.prevClose} intraday />
              <div className="faint" style={{ fontSize: 12 }}>
                S&P 500 (SPY) today, dotted line at yesterday's close. Your own equity curve replaces this once the desk has recorded two readings.
              </div>
            </div>
          ) : (
            <Unfilled why={spy.error ?? "loading SPY"} />
          )}

          <Section title="Positions">
            {acct.data && acct.data.positions.length === 0 && <div className="empty">No open positions. The analyst queue and the ticket on any symbol page can open one.</div>}
            {acct.data && acct.data.positions.length > 0 && <PositionsTable positions={acct.data.positions} go={go} />}
          </Section>

          <Section title="Latest gate decisions" aside={<button className="btn sm ghost" onClick={() => go({ page: "ledger" })}>Ledger →</button>}>
            {!isDesktop() && <Unfilled why="the ledger lives in the desktop app" />}
            {decisions.data?.length === 0 && <div className="empty">No decisions yet.</div>}
            <table className="t">
              <tbody>
                {decisions.data?.map((d) => (
                  <tr key={d.receipt}>
                    <td style={{ width: 110 }}><Stamp v={d.verdict} /></td>
                    <td>
                      <span className="num">{d.intent.side.toUpperCase()} {d.intent.quantity} {d.intent.option?.occ ?? d.intent.symbol}</span>
                      <div className="faint" style={{ fontSize: 12 }}>{d.intent.origin} · {d.intent.venue} · {fmt.time(d.decidedAt)}</div>
                    </td>
                    <td className="receipt" style={{ width: 160 }}>{d.receipt.slice(0, 16)}…</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        </div>
        <aside>
          <Watchlist go={go} />
        </aside>
      </div>
    </div>
  );
}

function PositionsTable({ positions, go }: { positions: { key: string; symbol: string; instrument: string; quantity: number; avgCost: number | null; occ?: string }[]; go: Nav }) {
  const q = useAsync(() => getQuotes([...new Set(positions.map((p) => p.symbol))]), [positions.map((p) => p.key).join()], 30_000);
  return (
    <table className="t">
      <thead>
        <tr>
          <th>Symbol</th>
          <th className="r">Qty</th>
          <th className="r">Avg cost</th>
          <th className="r">Price</th>
          <th className="r">Market value</th>
          <th className="r">Total return</th>
        </tr>
      </thead>
      <tbody>
        {positions.map((p) => {
          const v = q.data?.[p.symbol];
          const px = v && !(v instanceof Error) && p.instrument === "equity" ? v.price : null;
          const mv = px != null ? px * p.quantity : null;
          const ret = px != null && p.avgCost ? (px - p.avgCost) * p.quantity : null;
          return (
            <tr key={p.key} className="click" onClick={() => go(p.instrument === "option" ? { page: "options", symbol: p.symbol } : { page: "symbol", symbol: p.symbol })}>
              <td className="num">{p.occ ?? p.symbol}</td>
              <td className="r num">{fmt.num(p.quantity, p.quantity % 1 ? 3 : 0)}</td>
              <td className="r num">{fmt.usd(p.avgCost)}</td>
              <td className="r num">{p.instrument === "option" ? <span className="faint">see chain</span> : fmt.usd(px)}</td>
              <td className="r num">{fmt.usd(mv)}</td>
              <td className={`r num ${tone(ret)}`}>{ret == null ? "—" : `${fmt.usd(ret)} (${fmt.pct(px! / p.avgCost! - 1)})`}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
