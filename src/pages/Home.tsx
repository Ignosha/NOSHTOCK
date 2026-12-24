import { useEffect, useMemo, useState } from "react";
import Scoreboard from "../components/Scoreboard";
import type { Nav } from "../App";
import { LineChart, Spark } from "../components/Chart";
import { Fresh, Reveal, Roll, Section, Stamp, Unfilled, fmt, tone, useAsync } from "../components/ui";
import { readWallet } from "../lib/wallet";
import { getQuotes, getSeries } from "../lib/market/yahoo";
import { nativeLedger, isDesktop } from "../lib/native";
import { store } from "../lib/settings";
import type { RangeKey, Series } from "../lib/market/types";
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
  const q = useAsync(() => getQuotes(STRIP.map((x) => x.s)), [], 20_000);
  return (
    <div className="wl strip-side">
      <div className="head spread"><span className="serif" style={{ fontSize: 22 }}>Markets</span><span className="faint" style={{ fontSize: 12 }}>live</span></div>
      {STRIP.map((x) => {
        const v = q.data?.[x.s];
        const ok = v && !(v instanceof Error);
        return (
          <button key={x.s} className="item mkt" onClick={() => go({ page: "symbol", symbol: x.s })}>
            <span>{x.n}</span>
            <span className="num">{ok ? fmt.num(v.price) : "—"}</span>
            <span className={`chip ${ok ? tone(v.changePct) : ""}`}>{ok ? fmt.pct(v.changePct) : q.loading ? "…" : "unfilled"}</span>
          </button>
        );
      })}
    </div>
  );
}

const RANGES: RangeKey[] = ["1D", "1W", "1M", "3M", "YTD", "1Y", "5Y"];
const RANGE_MS: Record<RangeKey, number> = { "1D": 864e5, "1W": 7 * 864e5, "1M": 30 * 864e5, "3M": 91 * 864e5, YTD: 0, "1Y": 365 * 864e5, "5Y": Infinity };
const RANGE_WORD: Record<RangeKey, string> = { "1D": "today", "1W": "past week", "1M": "past month", "3M": "past 3 months", YTD: "year to date", "1Y": "past year", "5Y": "past 5 years" };

function RangeTabs({ value, onChange, up }: { value: RangeKey; onChange: (r: RangeKey) => void; up: boolean }) {
  return (
    <div className={`ranges ${up ? "up" : "down"}`} role="group" aria-label="Chart range">
      {RANGES.map((r) => (
        <button key={r} aria-pressed={r === value} onClick={() => onChange(r)}>
          {r}
        </button>
      ))}
    </div>
  );
}

const SECTORS = [
  { s: "XLK", n: "Technology" },
  { s: "XLC", n: "Communication" },
  { s: "XLY", n: "Consumer disc." },
  { s: "XLF", n: "Financials" },
  { s: "XLV", n: "Health care" },
  { s: "XLI", n: "Industrials" },
  { s: "XLE", n: "Energy" },
  { s: "XLP", n: "Staples" },
  { s: "XLB", n: "Materials" },
  { s: "XLRE", n: "Real estate" },
  { s: "XLU", n: "Utilities" },
];

/** Sector heat map: the 11 SPDR sector ETFs, tile colour scaled by today's move. */
function SectorHeat({ go }: { go: Nav }) {
  const q = useAsync(() => getQuotes(SECTORS.map((x) => x.s)), [], 20_000);
  const rows = SECTORS.map((x) => {
    const v = q.data?.[x.s];
    return { ...x, pct: v && !(v instanceof Error) ? v.changePct : null };
  }).sort((a, b) => (b.pct ?? -9) - (a.pct ?? -9));
  return (
    <div className="heat">
      {rows.map((r, i) => {
        const a = r.pct == null ? 0 : Math.min(1, Math.abs(r.pct) / 0.025);
        const bg = r.pct == null ? "var(--surface)" : r.pct >= 0 ? `rgba(0,200,5,${0.08 + a * 0.5})` : `rgba(255,80,0,${0.08 + a * 0.5})`;
        return (
          <button key={r.s} className="heat-tile" style={{ background: bg, animationDelay: `${i * 40}ms` }} onClick={() => go({ page: "symbol", symbol: r.s })}>
            <span className="heat-n">{r.n}</span>
            <span className="num heat-p">{r.pct == null ? (q.loading ? "…" : "unfilled") : fmt.pct(r.pct)}</span>
            <span className="faint num" style={{ fontSize: 10 }}>{r.s}</span>
          </button>
        );
      })}
    </div>
  );
}

const sma = (xs: number[], n: number) => (xs.length < n ? null : xs.slice(-n).reduce((a, b) => a + b, 0) / n);

/**
 * Market regime, computed from real data: SPY against its 50- and 200-day
 * averages, and the VIX level. A read of the tape, not a forecast.
 */
function Regime() {
  const r = useAsync(async () => {
    const [spy, vix] = await Promise.all([getSeries("SPY", "1Y"), getQuotes(["^VIX"])]);
    const closes = spy.bars.map((b) => b.c);
    const v = vix["^VIX"];
    return { px: spy.quote.price, s50: sma(closes, 50), s200: sma(closes, 200), vix: v instanceof Error ? null : v.price, hi: Math.max(...closes) };
  }, [], 120_000);
  if (r.error) return <Unfilled why={r.error} />;
  if (!r.data) return <div className="faint mono">reading SPY and VIX…</div>;
  const { px, s50, s200, vix, hi } = r.data;
  const trendUp = s50 != null && s200 != null && px > s50 && s50 > s200;
  const trendDown = s50 != null && s200 != null && px < s50 && s50 < s200;
  const calm = vix != null && vix < 18;
  const stressed = vix != null && vix > 25;
  const label = trendUp && !stressed ? "Risk-on" : trendDown || stressed ? "Risk-off" : "Mixed";
  const cls = label === "Risk-on" ? "v-GO" : label === "Risk-off" ? "v-NO-GO" : "v-HOLD";
  const vixPos = vix == null ? 0 : Math.min(1, Math.max(0, (vix - 10) / 30));
  return (
    <div className="regime">
      <div>
        <div className="label">Regime</div>
        <div className={`regime-word ${cls}`}><Reveal text={label} /></div>
        <div className="faint" style={{ fontSize: 12 }}>
          SPY {fmt.num(px)} · 50d {fmt.num(s50)} · 200d {fmt.num(s200)} · {fmt.pct(px / hi - 1)} from 1-year high
        </div>
      </div>
      <div>
        <div className="spread"><span className="label">VIX</span><span className="num">{fmt.num(vix)}</span></div>
        <div className="gauge"><span style={{ left: `${vixPos * 100}%` }} /></div>
        <div className="spread faint" style={{ fontSize: 10 }}><span>10 calm</span><span>{calm ? "calm" : stressed ? "stressed" : "normal"}</span><span>40 panic</span></div>
      </div>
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
    15_000,
  );
  return (
    <div className="wl">
      <div className="head spread">
        <span className="serif" style={{ fontSize: 22 }}>Lists</span>
        <span className="faint" style={{ fontSize: 12 }}>today</span>
      </div>
      {list.map((s) => {
        const x = series.data?.[s];
        return (
          <button key={s} className="item" style={{ animationDelay: `${list.indexOf(s) * 35}ms` }} onClick={() => go({ page: "symbol", symbol: s })}>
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
  const [extras, setExtras] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setExtras(true), 650);
    return () => window.clearTimeout(timer);
  }, []);
  const whole = useAsync(() => readWallet(), [], 15_000);
  const acct = { data: whole.data?.robinhood, error: whole.error, at: whole.at };
  const kalshi = whole.data?.kalshi ?? null;
  const [range, setRange] = useState<RangeKey>("1D");
  const spy = useAsync(() => getSeries("SPY", range), [range], 15_000);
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
  const [hover, setHover] = useState<{ t: number; v: number } | null>(null);

  const venue = store.settings().venue;
  const equity = kalshi ? whole.data!.total : acct.data?.equity ?? null;
  const curve = kalshi ? "combined" : venue;
  const snaps = useMemo(() => {
    const all = store.snapshots().filter((s) => s.venue === curve);
    const from = range === "YTD" ? new Date(new Date().getFullYear(), 0, 1).getTime() : Date.now() - RANGE_MS[range];
    return all.filter((s) => s.t >= from);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curve, range, acct.at]);
  const useSnaps = snaps.length >= 2;
  const points = useSnaps ? snaps.map((s) => ({ t: s.t, v: s.equity })) : null;
  const startV = points?.[0].v ?? null;
  const shown = hover?.v ?? equity;
  const change = shown != null && startV != null ? shown - startV : null;
  const changeUp = (change ?? 0) >= 0;

  const spyQ = spy.data?.quote;
  const spyStart = spy.data ? (range === "1D" ? spyQ!.prevClose : spy.data.bars[0]?.c) : null;
  const spyShown = hover?.v ?? spyQ?.price ?? null;
  const spyChange = spyShown != null && spyStart ? spyShown / spyStart - 1 : null;
  const lineUp = useSnaps ? changeUp : (spyChange ?? 0) >= 0;

  return (
    <div className="grid cols-main">
      <div className="stack" style={{ gap: 28 }}>
        <div className="hero">
          <div className="aurora soft" aria-hidden />
          <div className="label">{venue === "paper" ? "Paper account · live prices" : kalshi ? "Robinhood and Kalshi together · live" : "Robinhood agentic account · live"}</div>
          {acct.error ? (
            <Unfilled why={acct.error} />
          ) : (
            <>
              <Roll className="hero-value" text={fmt.usd(shown)} />
              <div className={`num hero-change ${tone(change)}`}>
                {change == null ? (
                  <span className="faint" style={{ fontFamily: "var(--font-ui)", fontSize: 13 }}>Your own curve fills in as the desk records readings. Showing the S&P 500 meanwhile.</span>
                ) : (
                  <>
                    {changeUp ? "▲" : "▼"} {fmt.usd(Math.abs(change))} ({fmt.pct(startV ? change / startV : null)}) <span className="faint">{hover ? fmt.time(hover.t) : RANGE_WORD[range]}</span>
                  </>
                )}
              </div>
              {kalshi && (
                <div className="row num" style={{ gap: 18, flexWrap: "wrap", marginTop: 8 }}>
                  <span>Robinhood {fmt.usd(acct.data?.equity ?? null)}</span>
                  <span>Kalshi {fmt.usd(kalshi.total)}</span>
                  <span className="faint">{fmt.usd(kalshi.cash)} cash, {kalshi.bets.length} open bet{kalshi.bets.length === 1 ? "" : "s"} at cost {fmt.usd(kalshi.open)}{kalshi.owed > 0 ? `, ${fmt.usd(kalshi.owed)} won and not paid out yet` : ""}</span>
                </div>
              )}
              {!kalshi && venue === "robinhood" && whole.data?.why && <div className="faint">Kalshi is not included: {whole.data.why}</div>}
              {acct.data && <Fresh at={acct.data.readAt} source={venue === "paper" ? "Marked at Yahoo Finance quotes" : "Robinhood"} staleAfter={90_000} />}
            </>
          )}
          <div style={{ marginTop: 18 }}>
            {points ? (
              <LineChart points={points} height={300} onHover={setHover} intraday={range === "1D"} />
            ) : spy.data ? (
              <>
                <div className="row" style={{ gap: 10, marginBottom: 4 }}>
                  <span className="label">S&P 500 · SPY</span>
                  <span className="num">{fmt.num(spyShown)}</span>
                  <span className={`num ${tone(spyChange)}`}>{fmt.pct(spyChange)}</span>
                </div>
                <LineChart points={spy.data.bars.map((b) => ({ t: b.t, v: b.c }))} baseline={range === "1D" ? spyQ!.prevClose : undefined} height={300} intraday={range === "1D"} onHover={setHover} />
              </>
            ) : (
              <Unfilled why={spy.error ?? "loading SPY"} />
            )}
            <RangeTabs value={range} onChange={setRange} up={lineUp} />
          </div>
        </div>

        <div className="kpis">
          <div className="kpi">
            <span className="label">Buying power</span>
            <Roll className="num kpi-v" text={fmt.usd(acct.data?.cash ?? null)} />
          </div>
          <div className="kpi">
            <span className="label">Positions</span>
            <Roll className="num kpi-v" text={String(acct.data?.positions.length ?? "—")} />
          </div>
          <div className="kpi">
            <span className="label">Gate decisions (recent)</span>
            <Roll className="num kpi-v" text={String(decisions.data?.length ?? "—")} />
          </div>
          <button className="kpi click" onClick={() => go({ page: "transfers" })}>
            <span className="label">Transfers</span>
            <span className="kpi-v" style={{ fontSize: 15 }}>ACH · debit · Apple Pay →</span>
          </button>
        </div>

        {isDesktop() && <Scoreboard />}

        <Section title="Market pulse" aside={<span className="faint" style={{ fontSize: 12 }}>sector ETFs · today</span>}>
          <div className="pulse-grid">
            {extras && <SectorHeat go={go} />}
            {extras && <Regime />}
          </div>
        </Section>

        <Section title="Positions">
          {acct.data && acct.data.positions.length === 0 && <div className="empty">No open positions. Nosh X, the autopilot and the ticket on any symbol page can open one.</div>}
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
      <aside className="side">
        {extras && <Watchlist go={go} />}
        <MarketStrip go={go} />
      </aside>
    </div>
  );
}

function PositionsTable({ positions, go }: { positions: { key: string; symbol: string; instrument: string; quantity: number; avgCost: number | null; occ?: string }[]; go: Nav }) {
  const q = useAsync(() => getQuotes([...new Set(positions.map((p) => p.symbol))]), [positions.map((p) => p.key).join()], 20_000);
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
