import { Section, fmt } from "./ui";
import type { Grade } from "../lib/events";
import { NAMES } from "../lib/agent/report";
import { smallRecord } from "../lib/agent/smallPaper";

const STAGE: Record<Grade["stage"], { word: string; cls: string }> = {
  proven: { word: "Proven · real money", cls: "v-GO" },
  trial: { word: "Trial · $1 real bets", cls: "v-HOLD" },
  paper: { word: "Paper only", cls: "" },
  stopped: { word: "Stopped", cls: "v-NO-GO" },
};

/** Which strategies have earned real money. The rules are in src-tauri/src/grades.rs. */
export default function Scoreboard({ grades }: { grades: Grade[] }) {
  const small = smallRecord();
  return (
    <Section title="Which strategies earn real money">
      <p className="muted">Every strategy runs on paper beside the real one. Paper counts a bet only if the price was still there a second later. Clear paper profits earn $1 real bets. Twenty real results with a clear profit earn bigger ones. Losing real money ends it.</p>
      {!grades.length && <div className="empty">No results yet.</div>}
      {grades.map((g) => (
        <div className="line" key={g.kind}>
          <span><strong>{NAMES[g.kind] ?? g.kind}</strong> <span className={STAGE[g.stage].cls}>{STAGE[g.stage].word}</span><br /><span className="faint">{g.why}{g.stage === "proven" ? ` · up to ${(g.fraction * 100).toFixed(0)}% of the account a bet` : ""}</span></span>
          <span className="num">real {g.real_won}/{g.real_bets} {fmt.usd(g.real_pnl)} · paper {g.paper_won}/{g.paper_bets} · {(g.average * 100).toFixed(0)}% a bet</span>
        </div>
      ))}
      {small.open + small.closed > 0 && (
        <div className="line">
          <span><strong>Small companies</strong> Paper only<br /><span className="faint">{small.proven ? "Beating SPY clearly on paper" : "Must beat holding SPY over 30 trades"}</span></span>
          <span className="num">{small.open} open · paper {small.won}/{small.closed} · {fmt.pct(small.average)} a trade · {fmt.pct(small.overSpy)} against SPY</span>
        </div>
      )}
    </Section>
  );
}
