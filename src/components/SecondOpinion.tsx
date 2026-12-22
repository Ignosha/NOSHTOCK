import { useState } from "react";
import { Section } from "./ui";
import { polymarketOdds, type Odds } from "../lib/events";

/** What Polymarket's crowd thinks, to compare with a Kalshi price. Read only. */
export default function SecondOpinion() {
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Odds[] | null>(null);
  const [msg, setMsg] = useState("");
  const look = () => {
    setMsg("Searching…");
    setRows(null);
    polymarketOdds(text).then((r) => { setRows(r); setMsg(r.length ? "" : "No open Yes/No question matches."); }, (e) => setMsg(String(e)));
  };
  return (
    <Section title="Polymarket odds" aside={<span className="faint">to compare, never traded</span>}>
      <form className="row" onSubmit={(e) => { e.preventDefault(); look(); }}>
        <input className="input" placeholder="Fed rate cut, bitcoin…" aria-label="Search Polymarket" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn" disabled={!text.trim()}>Search</button>
      </form>
      {msg && <div className="faint" role="status">{msg}</div>}
      {rows?.slice(0, 15).map((o) => <div className="line" key={o.event + o.question}><span>{o.question}<br /><span className="faint">ends {o.ends}</span></span><span className="num">{(o.yes * 100).toFixed(1)}% yes</span></div>)}
    </Section>
  );
}
