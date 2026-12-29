import { Section, fmt, useAsync } from "./ui";
import { engineStatus, eventsState, type Grade } from "../lib/events";
import { NAMES } from "../lib/agent/report";
import { paperRecords } from "../lib/agent/paperDesk";
import { tested } from "../lib/agent/ideaDesk";
import { store } from "../lib/settings";
import { useState } from "react";
import { readWallet } from "../lib/wallet";
import { realTrades, saveTrades, versus } from "../lib/records";

const STAGE: Record<Grade["stage"], { word: string; cls: string }> = {
  proven: { word: "Real money, sized by results", cls: "v-GO" },
  trial: { word: "Real money, $1 bets", cls: "v-HOLD" },
  paper: { word: "Paper only", cls: "" },
  stopped: { word: "Real money stopped", cls: "v-NO-GO" },
};

/** Every strategy with its real and its paper results. The rules are in src-tauri/src/grades.rs. */
export default function Scoreboard() {
  const s = useAsync(() => eventsState(), [], 15_000);
  const e = useAsync(engineStatus, [], 15_000).data;
  const desk = paperRecords();
  const ideas = tested();
  const grades = s.data?.grades ?? [];
  const trying = store.policy().unprovenLive && store.policy().eventsLive;
  return (
    <>
    <Money />
    <Section title="Real and paper, side by side">
      <p className="muted">Paper runs beside the real account on the same live prices. A Kalshi strategy earns $1 real bets with clear paper profits, and bigger ones with 20 real results. Losing real money ends it.</p>
      <div className="line faint"><span>Strategy</span><span style={{ display: "flex", gap: 24 }}><span style={{ width: 130, textAlign: "right" }}>Real</span><span style={{ width: 130, textAlign: "right" }}>Paper</span></span></div>
      {s.error && <div className="faint">Kalshi results: {s.error}</div>}
      {grades.map((g) => (
        <Row key={g.kind} name={NAMES[g.kind] ?? g.kind} tag={trying && g.stage === "paper" ? { word: "Unproven · $1 real bets, your choice", cls: "v-HOLD" } : STAGE[g.stage]} why={g.why}
          real={g.real_bets ? `${fmt.usd(g.real_pnl)} · ${g.real_won}/${g.real_bets} won` : g.stage === "paper" && !trying ? "off" : "none yet"}
          paper={g.paper_bets ? `${g.paper_won}/${g.paper_bets} won` : "none yet"} />
      ))}
      {desk.map((d) => (
        <Row key={d.kind} name={d.name} tag={STAGE.paper}
          why={d.closed ? `${fmt.pct(d.average)} a trade, ${fmt.pct(d.overSpy)} ${d.kind === "breakout" ? "against holding cash" : "against holding SPY"}` : "Must win clearly over 30 trades"}
          real="off" paper={d.open + d.closed ? `${fmt.usd(d.pnl)} · ${d.won}/${d.closed} won, ${d.open} open` : "none yet"} />
      ))}
    </Section>
    {e?.pair_record && <Section title="Same bet, two exchanges" aside={<span className="faint">paper only</span>}>
      <p className="muted">When Yes at one exchange and No at the other cost less than the $1 one of them must pay, buying both locks in the difference. Compared live between Kalshi and Polymarket US. Orders count as filled only if the price is still there a second later.</p>
      <div className="line"><span><strong>{e.pair_record.seen} gaps ordered</strong><br /><span className="faint">{e.pair_record.both} bought on both sides, {e.pair_record.one_side} left with one side and sold at a loss, {e.pair_record.gone} gone in time</span></span>
        <span className="num">{fmt.usd(e.pair_record.pnl)}<br /><span className="faint">{e.pair_record.settled} settled{e.pair_record.mismatched ? `, ${e.pair_record.mismatched} where the exchanges disagreed` : ""}</span></span></div>
      {e.pairs.map((p) => <div className="line" key={p.id}><span>{p.title}<br /><span className="faint">{p.yes_here ? "Yes" : "No"} at Kalshi {(p.here * 100).toFixed(0)}¢, {p.yes_here ? "No" : "Yes"} at Polymarket US {(p.there * 100).toFixed(0)}¢ · {p.note}</span></span><span className="num">{p.contracts}× · {p.state}{p.pnl == null ? "" : ` · ${fmt.usd(p.pnl)}`}</span></div>)}
    </Section>}
    <Section title="Idea tester">
      {!ideas ? <div className="faint">The first test runs at the next check.</div> : (
        <>
          <p className="muted">Last run {ideas.day}: {ideas.tried} ideas on ten years of real prices, {ideas.ideas.length} held up on days they were not chosen on. Those run on paper.</p>
          {ideas.ideas.map((x) => (
            <div className="line" key={x.symbol}><span><strong>{x.symbol}</strong> {x.words}<br /><span className="faint">Held {x.last.days.toFixed(0)} days on average</span></span><span className="num">chosen on {x.first.won}/{x.first.trades} · then {x.last.won}/{x.last.trades} won, {fmt.pct(x.last.average)} a trade</span></div>
          ))}
        </>
      )}
    </Section>
    </>
  );
}

/** You against simply holding SPY, what trading has cost, and the file for taxes. */
function Money() {
  const m = useAsync(async () => {
    const [w, trades] = await Promise.all([readWallet(), realTrades()]);
    return { against: await versus(w.total), trades };
  }, [], 60_000);
  const [msg, setMsg] = useState("");
  const a = m.data?.against;
  const known = (m.data?.trades ?? []).filter((t) => t.cost != null);
  const cost = known.reduce((x, t) => x + t.cost!, 0);
  return (
    <Section title="Is it working?">
      {m.error && <div className="faint">{m.error}</div>}
      {a ? (
        <div className="line"><span><strong>{a.you >= a.spy ? "Ahead of" : "Behind"} just holding SPY by {fmt.usd(Math.abs(a.you - a.spy))}</strong><br /><span className="faint">Since {new Date(a.since).toLocaleDateString()}, counting money you added on the day you added it.</span></span><span className="num">you {fmt.usd(a.you)} · SPY {fmt.usd(a.spy)}</span></div>
      ) : <div className="faint">The comparison with SPY starts at the next check.</div>}
      {m.data && <div className="line"><span><strong>Trading costs so far</strong><br /><span className="faint">Fees and price gaps on {known.length} of {m.data.trades.length} real trades; the rest have no confirmed price.</span></span><span className="num">{fmt.usd(cost)}</span></div>}
      <div className="row"><button className="btn sm" onClick={() => { setMsg("Saving…"); saveTrades().then((p) => setMsg(`Saved to ${p}`), (e) => setMsg(String(e instanceof Error ? e.message : e))); }}>Save every real trade as a spreadsheet file</button>{msg && <span role="status" className="faint">{msg}</span>}</div>
    </Section>
  );
}

function Row({ name, tag, why, real, paper }: { name: string; tag: { word: string; cls: string }; why: string; real: string; paper: string }) {
  return (
    <div className="line">
      <span><strong>{name}</strong> <span className={tag.cls}>{tag.word}</span><br /><span className="faint">{why}</span></span>
      <span className="num" style={{ display: "flex", gap: 24, textAlign: "right" }}><span style={{ width: 130 }}>{real}</span><span style={{ width: 130 }}>{paper}</span></span>
    </div>
  );
}
