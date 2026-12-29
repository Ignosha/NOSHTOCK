import { Section, Unfilled, fmt, useAsync } from "../components/ui";
import { eventsLive, eventsState, macroData } from "../lib/events";
import { store } from "../lib/settings";
import DeskTelemetry from "../components/DeskTelemetry";
import SecondOpinion from "../components/SecondOpinion";
import OpportunityRadar from "../components/OpportunityRadar";
import Scoreboard from "../components/Scoreboard";
import Forecasts from "../components/Forecasts";

const pct = (x: number | null | undefined) => (x == null ? "—" : `${(x * 100).toFixed(0)}%`);

/** Predictions, how good they have been, and where the account is exposed. */
export default function Predictions() {
  const st = useAsync(eventsState, [], 30_000);
  const macro = useAsync(macroData, [], 600_000);
  const s = st.data;
  const policy = store.policy();
  const open = s?.bets.filter((b) => b.won == null && b.state !== "cancelled" && b.state !== "closed") ?? [];
  const done = s?.bets.filter((b) => b.won != null) ?? [];
  return (
    <div className="stack" style={{ gap: 24 }}>
      <div>
        <h1 className="page-title">Predictions</h1>
        <p className="page-sub">Kalshi event contracts, priced from official data and by Nosh X. {eventsLive() ? "Live: real orders on your Kalshi account." : "Paper: real market prices, simulated money."}</p>
      </div>
      {st.error && <Unfilled why={String(st.error)} />}
      <OpportunityRadar />
      <Scoreboard />
      <Forecasts />
      <DeskTelemetry />
      <div className="grid cols-2">
        <Section title="Calibration" aside={<span className="faint">{s?.resolved ?? 0} resolved</span>}>
          <div className="line"><span>Brier score, last 30</span><span className="num">{s?.brier?.toFixed(3) ?? "—"}</span></div>
          <div className="line"><span>Trust in its own estimates</span><span className="num">{s && s.resolved >= 30 ? pct(s.trust) : "needs 30 results"}</span></div>
          <p className="faint">0 is perfect and 0.25 is a coin flip. Below 100% trust, estimates are pulled toward 50% before sizing.</p>
        </Section>
        <Section title="Risk across venues">
          <div className="line"><span>Prediction paper cash</span><span className="num">{fmt.usd(s?.paper_cash ?? null)}</span></div>
          <div className="line"><span>Live prediction result</span><span className="num">{fmt.usd(s?.live_pnl ?? null)}</span></div>
          <div className="line"><span>At risk in open predictions</span><span className="num">{fmt.usd(open.reduce((a, b) => a + b.price * b.contracts, 0))}</span></div>
          <div className="line"><span>Most in crypto</span><span className="num">{pct(policy.cryptoPct)}</span></div>
          <p className="faint">A coin held at Robinhood blocks predictions on the same coin.</p>
        </Section>
      </div>
      <Section title="Open predictions">
        {!open.length && <div className="empty">None yet. They are added while Autopilot runs, only with an edge above 15 points.</div>}
        {open.map((b) => <div className="line" key={b.id}>
          <span><strong>{b.live ? "LIVE" : "PAPER"} · {b.yes ? "YES" : "NO"}</strong> {b.title}<br /><span className="faint">{b.source}</span></span>
          <span className="num">{b.contracts} at {fmt.usd(b.price)} · estimate {pct(b.p_used)} · {b.state}</span>
        </div>)}
      </Section>
      <Section title="Results">
        {!done.length && <div className="empty">Nothing has resolved yet.</div>}
        {done.slice(0, 40).map((b) => <div className="line" key={b.id}>
          <span>{b.live ? "LIVE" : "PAPER"} · {b.yes ? "YES" : "NO"} {b.title}</span>
          <span className={`num ${b.won ? "up" : "down"}`}>{b.won ? "right" : "wrong"} · said {pct(b.p_raw)} · {b.filled ? fmt.usd(b.pnl) : "not filled"}</span>
        </div>)}
      </Section>
      <SecondOpinion />
      <Section title="Official economic data">
        {macro.error ? <Unfilled why={String(macro.error)} /> : ([["Inflation, year over year", macro.data?.cpi_yoy, 100], ["Fed funds rate", macro.data?.fed_funds, 1], ["Unemployment", macro.data?.unemployment, 1]] as const).map(([name, v, k]) =>
          <div className="line" key={name}><span>{name}</span><span className="num">{v ? `${(v[1] * k).toFixed(1)}% · ${v[0].slice(0, 7)}` : "—"}</span></div>)}
      </Section>
    </div>
  );
}
