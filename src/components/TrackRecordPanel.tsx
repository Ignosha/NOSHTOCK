import { useState } from "react";
import { Section, Unfilled, fmt, useAsync } from "./ui";
import { saveTrackRecord, trackRecord } from "../lib/events";

/** The numbers a prop firm asks for, and a file that can be checked. */
export default function TrackRecordPanel() {
  const [live, setLive] = useState(false);
  const [msg, setMsg] = useState("");
  const q = useAsync(() => trackRecord(live), [live], 30_000);
  const s = q.data?.summary;
  const rows: [string, string][] = s ? [
    ["Closed trades", `${s.trades}${s.trades ? ` over ${s.days} days` : ""}`],
    ["Net result", fmt.usd(s.net)],
    ["Winning trades", s.win_rate == null ? "—" : `${(s.win_rate * 100).toFixed(0)}%`],
    ["Average trade", s.average == null ? "—" : fmt.usd(s.average)],
    ["Won for each $1 lost", s.profit_factor == null ? "—" : fmt.usd(s.profit_factor)],
    ["Largest fall from a high", fmt.usd(s.drawdown)],
  ] : [];
  return (
    <Section title="Track record" aside={<label className="row"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Real money only</label>}>
      {q.error && <Unfilled why={q.error} />}
      {rows.map(([k, v]) => <div className="line" key={k}><span>{k}</span><span className="num">{v}</span></div>)}
      <div className="row"><button className="btn" disabled={!q.data} onClick={() => saveTrackRecord(live).then((p) => setMsg(`Saved to ${p}`), (e) => setMsg(String(e)))}>Save report to Downloads</button><span className="faint" role="status">{msg}</span></div>
      <p className="faint">Kalshi contracts and futures. The report includes the ledger's fingerprint, so anyone can check it was not edited.</p>
    </Section>
  );
}
