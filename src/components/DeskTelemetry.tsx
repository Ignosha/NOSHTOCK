import { Section, Unfilled, useAsync } from "./ui";
import { engineStatus, type EngineStatus } from "../lib/events";
import { isDesktop } from "../lib/native";

const pct = (x: number | null | undefined, d = 2) => (x == null ? "—" : `${x > 0 ? "+" : ""}${(x * 100).toFixed(d)}%`);
const age = (ms: number | null) => (ms == null ? "—" : ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`);
const tone = (r: string | null) => (r === "TRENDING" ? "v-GO" : r === "SHOCK" ? "v-NO-GO" : "faint");
const switchText = (s: EngineStatus) => (s.halted ? "New orders stopped" : "Feeds healthy");

/** One line under the tape: is the engine connected, and what is it seeing? */
export function TelemetryBar({ open }: { open: () => void }) {
  const q = useAsync(engineStatus, [], 1_000);
  if (!isDesktop()) return null;
  const s = q.data;
  const btc = s?.coins[0];
  return (
    <button className="telemetry num" onClick={open} aria-label="Open engine details" title={s?.halted ?? ""}>
      {!s ? <span className="faint">{q.error ? "Engine not answering" : "Engine starting…"}</span> : <>
        <span className={s.halted ? "v-NO-GO" : "v-GO"}>● {switchText(s)}</span>
        {s.feeds.filter((f) => f.primary).map((f) => <span key={f.name}>{f.name} {f.latency_ms == null ? "—" : `${f.latency_ms} ms`}</span>)}
        <span className={tone(btc?.regime ?? null)}>BTC {btc?.regime?.replace("_", " ") ?? "—"}</span>
        <span>buyers {btc?.share == null ? "—" : `${(btc.share * 100).toFixed(0)}%`}</span>
        <span>slippage {s.slippage_robinhood == null ? "—" : `${s.slippage_robinhood.toFixed(1)} bps`}</span>
        <span>{s.running ? (s.live ? "live" : "paper") : "watching only"}</span>
      </>}
    </button>
  );
}

export default function DeskTelemetry() {
  const q = useAsync(engineStatus, [], 1_000);
  const s = q.data;
  if (q.error && !s) return <Section title="Engine"><Unfilled why={String(q.error)} /></Section>;
  if (!s) return <Section title="Engine"><div className="empty">Starting…</div></Section>;
  return (
    <Section title="Engine" aside={<span className={s.halted ? "v-NO-GO" : "v-GO"}>{switchText(s)}</span>}>
      {s.halted && <div className="note">{s.halted}. Resting orders are pulled and nothing new is bought until it recovers. Selling still works.</div>}
      {s.shocks.map((x) => <div className="note" key={x}>{x}</div>)}
      {s.feeds.map((f) => <div className="line" key={f.name}>
        <span>{f.name}{f.primary && <span className="faint"> · required</span>}</span>
        <span className="num">{f.note && <span className="faint">{f.note} · </span>}{f.latency_ms == null ? "" : `${f.latency_ms} ms · `}{age(f.age_ms)} ago</span>
      </div>)}
      {s.coins.map((c) => <div className="line" key={c.coin}>
        <span>{c.coin} <span className={tone(c.regime)}>{c.regime?.replace("_", " ") ?? "—"}</span></span>
        <span className="num">buyers {c.share == null ? "—" : `${(c.share * 100).toFixed(0)}%`} · 10s {pct(c.drift)} · against Robinhood {pct(c.lead)} · volatility {c.volatility == null ? "—" : `${(c.volatility * 100).toFixed(0)}%`}</span>
      </div>)}
      <div className="line"><span>Slippage, last 20 fills</span><span className="num">Robinhood {s.slippage_robinhood?.toFixed(1) ?? "—"} bps · Kalshi {s.slippage_kalshi?.toFixed(1) ?? "—"} bps</span></div>
      <div className="line"><span>Decision to confirmed fill</span><span className="num">Robinhood {s.speed_robinhood == null ? "—" : `${(s.speed_robinhood / 1000).toFixed(1)}s`} · Kalshi {s.speed_kalshi == null ? "—" : `${(s.speed_kalshi / 1000).toFixed(1)}s`}</span></div>
      <div className="line"><span>Brier score</span><span className="num">{s.brier?.toFixed(3) ?? "—"} · {s.resolved} resolved</span></div>
      <div className="line"><span>Bet size</span><span className="num">¼ Kelly, at most 15% of the account</span></div>
    </Section>
  );
}
