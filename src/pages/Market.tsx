import { getQuotes } from "../lib/market/yahoo";
import Discovery from "../components/Discovery";
import WhaleWatch from "../components/WhaleWatch";
import Institutions from "../components/Institutions";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Nav } from "../App";
import { Seg, Unfilled, fmt, tone, useAsync, useTick } from "../components/ui";
import { isCommonLike, loadUniverse } from "../lib/market/universe";
import { sweep, type SweepRow } from "../lib/agent/sweep";
import { store } from "../lib/settings";

type SortKey = "symbol" | "composite" | "changePct" | "advDollars" | "price" | "rsi14" | "vol20";
const PAGE = 15;

export default function Market({ go }: { go: Nav }) {
  const settings = store.settings();
  const uni = useAsync(() => loadUniverse(settings.secContact), []);
  const sub = useCallback((f: () => void) => sweep.onChange(f) as () => void, []);
  useTick(sub);
  const st = sweep.state();

  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"All" | "Stocks" | "ETFs">("All");
  const [stance, setStance] = useState<"Any" | "LONG" | "NEUTRAL" | "AVOID" | "Scored">("Any");
  const [sort, setSort] = useState<{ k: SortKey; dir: 1 | -1 }>({ k: "symbol", dir: 1 });
  const [page, setPage] = useState(0);
  const [minAdv, setMinAdv] = useState(0);

  const rows = useMemo(() => {
    if (!uni.data) return [];
    const term = q.trim().toUpperCase();
    let list = uni.data.listings.filter(isCommonLike);
    if (kind === "Stocks") list = list.filter((l) => !l.etf);
    if (kind === "ETFs") list = list.filter((l) => l.etf);
    if (term) list = list.filter((l) => l.symbol.startsWith(term) || l.name.toUpperCase().includes(term));
    const joined = list.map((l) => ({ l, r: sweep.row(l.symbol) as SweepRow | null }));
    let out = joined;
    if (stance === "Scored") out = out.filter((x) => x.r?.composite != null);
    else if (stance !== "Any") out = out.filter((x) => x.r?.stance === stance);
    if (minAdv > 0) out = out.filter((x) => (x.r?.advDollars ?? 0) >= minAdv);
    const val = (x: (typeof joined)[number]) => (sort.k === "symbol" ? x.l.symbol : (x.r?.[sort.k] as number | null | undefined) ?? null);
    out.sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (va < vb ? -1 : va > vb ? 1 : 0) * sort.dir;
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uni.data, q, kind, stance, sort, minAdv, st.cursor, st.running]);

  const th = (k: SortKey, label: string, right = true) => (
    <th className={right ? "r" : ""} style={{ cursor: "pointer" }} onClick={() => setSort((s) => ({ k, dir: s.k === k ? ((-s.dir) as 1 | -1) : k === "symbol" ? 1 : -1 }))}>
      {label}
      {sort.k === k ? (sort.dir === 1 ? " ↑" : " ↓") : ""}
    </th>
  );

  const visible = rows.slice(page * PAGE, (page+1) * PAGE);
  const tickers = visible.map(x=>x.l.symbol);
  const [batch,setBatch] = useState<string[]>([]);
  const ids = tickers.join(",");
  useEffect(()=>{
    const id=setTimeout(()=>setBatch(ids ? ids.split(",") : []),500);
    return ()=>clearTimeout(id);
  },[ids]);
  const prices = useAsync(()=>getQuotes(batch), [batch], 30_000);
  const scored = sweep.rows().length;
  const pct = st.total ? st.cursor / st.total : 0;

  return (
    <div>
      <h1 className="page-title">All stocks</h1>
      <p className="page-sub">
        Every US-listed stock and ETF from the official Nasdaq Trader symbol directory, scored by the desk's factor model in a full-market sweep. The autopilot researches the best-ranked liquid names from here.
      </p>

      <WhaleWatch/>
      <Institutions />
      <Discovery go={go}/>
      <div className="card spread" style={{ marginBottom: 20 }}>
        <div>
          <div className="label">Market sweep</div>
          <div className="num" style={{ fontSize: 20 }}>
            {scored.toLocaleString()} scored{uni.data ? ` / ${uni.data.listings.filter(isCommonLike).length.toLocaleString()} listed` : ""}
          </div>
          <div className="faint" style={{ fontSize: 12 }}>
            {st.running ? `${st.message} · ${(pct * 100).toFixed(1)}% · ${st.errors} unreadable` : st.message || "Not started"}
            {st.lastPassCompletedAt ? ` · last full pass ${fmt.ago(st.lastPassCompletedAt)}` : ""}
          </div>
          {st.running && (
            <div className="bar" style={{ width: 360, marginTop: 8 }}>
              <span style={{ left: 0, width: `${pct * 100}%`, background: "var(--telemetry)" }} />
            </div>
          )}
        </div>
        <div className="row">
          {st.running ? (
            <button className="btn" onClick={() => sweep.stop()}>Pause sweep</button>
          ) : (
            <button className="btn primary" onClick={() => sweep.start(settings.secContact, { etfs: settings.sweepEtfs })}>
              {st.cursor > 0 ? "Resume sweep" : "Start full-market sweep"}
            </button>
          )}
        </div>
      </div>

      <div className="row wrap" style={{ marginBottom: 14, gap: 18 }}>
        <input className="input" style={{ width: 260 }} placeholder="Filter by ticker or name" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        <Seg value={kind} options={["All", "Stocks", "ETFs"] as const} onChange={(v) => { setKind(v); setPage(0); }} />
        <Seg value={stance} options={["Any", "Scored", "LONG", "NEUTRAL", "AVOID"] as const} onChange={(v) => { setStance(v); setPage(0); }} />
        <label className="row faint">
          Min $ volume
          <select className="input" style={{ width: 110 }} value={minAdv} onChange={(e) => { setMinAdv(Number(e.target.value)); setPage(0); }}>
            <option value={0}>any</option>
            <option value={1e6}>$1M</option>
            <option value={1e7}>$10M</option>
            <option value={5e7}>$50M</option>
            <option value={2.5e8}>$250M</option>
          </select>
        </label>
        <span className="faint">{rows.length.toLocaleString()} rows</span>
      </div>

      {uni.error && <Unfilled why={uni.error} />}
      {uni.data && (
        <>
          <p className="faint">Visible prices refresh every 30s · Yahoo Finance may be delayed. Sorting and scores use the last sweep.</p>
          <table className="t">
            <thead>
              <tr>
                {th("symbol", "Symbol", false)}
                <th>Name</th>
                <th>Exchange</th>
                {th("price", "Last")}
                {th("changePct", "Day")}
                {th("composite", "Composite")}
                <th>Stance</th>
                {th("rsi14", "RSI")}
                {th("vol20", "Vol 20d")}
                {th("advDollars", "$ Vol 20d")}
                <th className="r">Read</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ l, r }) => {
                const item = prices.data?.[l.symbol];
                const quote = item && !(item instanceof Error) ? item : null;
                return (
                <tr key={l.symbol} className="click" onClick={() => go({ page: "symbol", symbol: l.symbol })}>
                  <td className="num">{l.symbol}{l.etf && <span className="faint"> ETF</span>}</td>
                  <td style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{l.name}</td>
                  <td className="faint">{l.exchange}</td>
                  <td className="r num">{quote ? fmt.num(quote.price) : "—"}</td>
                  <td className={`r num ${quote ? tone(quote.changePct) : ""}`}>{quote ? fmt.pct(quote.changePct) : "—"}</td>
                  <td className="r num">{r?.composite ?? "—"}</td>
                  <td className={r?.stance === "LONG" ? "up" : r?.stance === "AVOID" ? "down" : "faint"}>{r?.stance ?? "—"}</td>
                  <td className="r num">{r?.rsi14 != null ? r.rsi14.toFixed(0) : "—"}</td>
                  <td className="r num">{r?.vol20 != null ? fmt.pct(r.vol20, 0, false) : "—"}</td>
                  <td className="r num">{r?.advDollars != null ? `$${fmt.compact(r.advDollars)}` : "—"}</td>
                  <td className="r faint" style={{ fontSize: 11 }}>{quote?.asOf ? fmt.ago(quote.asOf) : "—"}</td>
                </tr>
              );})}
            </tbody>
          </table>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>← Prev</button>
            <span className="faint num">
              {page + 1} / {Math.max(1, Math.ceil(rows.length / PAGE))}
            </span>
            <button className="btn sm" disabled={(page + 1) * PAGE >= rows.length} onClick={() => setPage((p) => p + 1)}>Next →</button>
            <span className="faint" style={{ marginLeft: "auto", fontSize: 12 }}>Directory: {uni.data.source}, read {fmt.ago(uni.data.readAt)}</span>
          </div>
        </>
      )}
    </div>
  );
}
