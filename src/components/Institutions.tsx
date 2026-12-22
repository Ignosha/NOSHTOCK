import { useState } from "react";
import { Section, fmt } from "./ui";
import { institutions, type Ownership } from "../lib/events";
import { cikFor } from "../lib/market/sec";
import { store } from "../lib/settings";

const big = (x: number) => (x >= 1e12 ? `${(x / 1e12).toFixed(2)}T` : x >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : fmt.num(x));

/** Every large institution that reported holding a stock last quarter. */
export default function Institutions() {
  const [ticker, setTicker] = useState("NVDA");
  const [data, setData] = useState<Ownership | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    setData(null);
    setMsg("Reading the SEC's filings. The first look each quarter downloads about 100 MB.");
    try {
      const contact = store.settings().secContact;
      setData(await institutions((await cikFor(ticker.trim(), contact)).title, contact));
      setMsg("");
    } catch (e) {
      setMsg(String((e as Error).message ?? e));
    }
    setBusy(false);
  };
  return (
    <Section title="Who owns it" aside={<span className="faint">SEC Form 13F · up to 45 days after each quarter</span>}>
      <form className="row" onSubmit={(e) => { e.preventDefault(); void look(); }}>
        <input className="input mono" style={{ width: 110 }} aria-label="Ticker" value={ticker} onChange={(e) => setTicker(e.target.value.toUpperCase())} />
        <button className="btn primary" disabled={busy || !ticker.trim()}>{busy ? "Reading…" : "Look up"}</button>
      </form>
      {msg && <div className="note" role="status">{msg}</div>}
      {data && <>
        <div className="line"><strong>{data.issuer}</strong><span className="num">{fmt.num(data.holders)} institutions · {big(data.shares)} shares · ${big(data.value)}</span></div>
        <div className="line"><span className="faint">Quarter ending {data.period}</span><span className="faint num">options: calls ${big(data.calls)} · puts ${big(data.puts)}</span></div>
        {data.top.map((h, i) => <div className="line" key={h.manager + i}><span>{h.manager}</span><span className="num">{big(h.shares)} shares · ${big(h.value)}</span></div>)}
      </>}
    </Section>
  );
}
