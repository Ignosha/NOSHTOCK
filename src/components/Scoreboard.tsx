import { Section, fmt, useAsync } from "./ui";
import { eventsState, type Grade } from "../lib/events";
import { NAMES } from "../lib/agent/report";
import { paperRecords } from "../lib/agent/paperDesk";
import { store } from "../lib/settings";

const STAGE: Record<Grade["stage"], { word: string; cls: string }> = {
  proven: { word: "Real money, sized by results", cls: "v-GO" },
  trial: { word: "Real money, $1 bets", cls: "v-HOLD" },
  paper: { word: "Paper only", cls: "" },
  stopped: { word: "Real money stopped", cls: "v-NO-GO" },
};

/** Every strategy with its real and its paper results. The rules are in src-tauri/src/grades.rs. */
export default function Scoreboard() {
  const s = useAsync(() => eventsState(), [], 15_000);
  const desk = paperRecords();
  const grades = s.data?.grades ?? [];
  const trying = store.policy().unprovenLive && store.policy().eventsLive;
  return (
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
