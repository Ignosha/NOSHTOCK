import { Section, fmt, useAsync } from "./ui";
import { engineStatus } from "../lib/events";

/** Kalshi liquidity incentives we could qualify for, and the crypto lag window. */
export default function IncentiveTracker() {
  const s = useAsync(engineStatus, [], 5_000).data;
  const lag = s?.opportunities.filter((o) => o.kind === "Crypto lag") ?? [];
  return (
    <div className="grid cols-2">
      <Section title="Liquidity incentives" aside={<span className="faint">{s?.notes.farm ?? "starting…"}</span>}>
        {s && !s.farms.length && <div className="empty">No program fits this account right now.</div>}
        {s?.farms.slice(0, 8).map((f) => <div className="line" key={f.ticker}>
          <span>{f.side} {f.ticker}<br /><span className="faint">{f.contracts} at {fmt.usd(f.price)} · target {f.target}</span></span>
          <span className="num">{(f.share * 100).toFixed(1)}% of that side · pool {fmt.usd(f.reward)}<br /><span className="faint">{f.status}</span></span>
        </div>)}
        <p className="faint">These orders can fill. The most one can lose is its cost, 15% of the account at most.</p>
      </Section>
      <Section title="15-minute crypto lag" aside={<span className="faint">{s?.notes.lag ?? "starting…"}</span>}>
        {!lag.length && <div className="empty">No mispriced contract yet.</div>}
        {lag.slice(0, 8).map((o) => <div className="line" key={o.title}><span>{o.title}<br /><span className="faint">{o.detail}</span></span><span className="num">{o.status}</span></div>)}
      </Section>
    </div>
  );
}
