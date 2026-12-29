import { Section, useAsync } from "./ui";
import { engineStatus } from "../lib/events";

const NOTES: [string, string][] = [["arb", "Arbitrage"], ["pairs", "Kalshi against Polymarket US"], ["lag", "Crypto lag"], ["poly", "Polymarket"], ["post", "Offers"], ["news", "Reports"], ["hot", "Reaction time"], ["tail", "Tail bets"], ["breakout", "Breakouts"], ["futures", "Futures"], ["maker", "Spreads"], ["farm", "Incentives"]];

/** What the engine has found, newest first. Each row opens to its history. */
export default function OpportunityRadar() {
  const s = useAsync(engineStatus, [], 2_000).data;
  return (
    <Section title="Opportunity radar" aside={<span className="faint">{s?.running ? (s.live ? "trading live" : "trading on paper") : "watching only"}</span>}>
      {NOTES.map(([k, name]) => <div className="line" key={k}><span>{name}</span><span className="faint">{s?.notes[k] ?? "starting…"}</span></div>)}
      {s && !s.opportunities.length && <div className="empty">Nothing has met the rules yet.</div>}
      {s?.opportunities.slice(0, 25).map((o) => <details key={o.kind + o.title}>
        <summary className="line"><span><strong>{o.kind}</strong> {o.title}<br /><span className="faint">{o.detail}</span></span><span className="num">{o.status}<br /><span className="faint">{new Date(o.at * 1000).toLocaleTimeString()}</span></span></summary>
        {o.audit.map((a, i) => { const [t, ...rest] = a.split(" · "); return <div className="faint" key={i}>{new Date(Number(t) * 1000).toLocaleString()} · {rest.join(" · ")}</div>; })}
      </details>)}
    </Section>
  );
}
