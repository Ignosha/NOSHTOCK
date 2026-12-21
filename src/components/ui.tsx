import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RuleResult, Verdict } from "../lib/gate/gate";

export const fmt = {
  usd(x: number | null | undefined, d = 2) {
    if (x == null || !Number.isFinite(x)) return "—";
    return x.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: d, maximumFractionDigits: d });
  },
  num(x: number | null | undefined, d = 2) {
    if (x == null || !Number.isFinite(x)) return "—";
    return x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  },
  pct(x: number | null | undefined, d = 2, sign = true) {
    if (x == null || !Number.isFinite(x)) return "—";
    return `${sign && x > 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;
  },
  compact(x: number | null | undefined) {
    if (x == null || !Number.isFinite(x)) return "—";
    return x.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
  },
  time(t: number) {
    return new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  },
  ago(t: number) {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return `${s.toFixed(0)}s ago`;
    if (s < 3600) return `${(s / 60).toFixed(0)}m ago`;
    if (s < 86400) return `${(s / 3600).toFixed(1)}h ago`;
    return `${(s / 86400).toFixed(0)}d ago`;
  },
};

export const tone = (x: number | null | undefined) => (x == null ? "" : x >= 0 ? "up" : "down");

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], refreshMs?: number) {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean; at: number }>({ data: null, error: null, loading: true, at: 0 });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => alive && setState({ data, error: null, loading: false, at: Date.now() }),
      (e) => alive && setState((s) => ({ data: s.data, error: (e as Error).message ?? String(e), loading: false, at: Date.now() })),
    );
    const id = refreshMs ? setInterval(() => setNonce((n) => n + 1), refreshMs) : null;
    return () => {
      alive = false;
      if (id) clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);
  return { ...state, reload: () => setNonce((n) => n + 1) };
}

export function useTick(subscribe: (fn: () => void) => () => void) {
  const [, set] = useState(0);
  useEffect(() => subscribe(() => set((n) => n + 1)), [subscribe]);
}

export function Fresh({ at, source, staleAfter = 120_000 }: { at: number; source: string; staleAfter?: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 10_000);
    return () => clearInterval(id);
  }, []);
  const stale = Date.now() - at > staleAfter;
  return (
    <span className={`fresh ${stale ? "stale" : ""}`} title={new Date(at).toISOString()}>
      <span className="dot" />
      {source} · read {fmt.ago(at)}
    </span>
  );
}

export function Unfilled({ why }: { why: string }) {
  return <div className="unfilled">unfilled — {why}</div>;
}

export function Stamp({ v }: { v: Verdict }) {
  return <span className={`stamp v-${v} glyph-${v}`}>{v}</span>;
}

export function RuleTable({ rules }: { rules: RuleResult[] }) {
  return (
    <table className="t">
      <thead>
        <tr>
          <th>Rule</th>
          <th className="r">Reading</th>
          <th className="r">Limit</th>
          <th>Result</th>
        </tr>
      </thead>
      <tbody>
        {rules.map((r) => (
          <tr key={r.id}>
            <td>
              {r.label}
              <div className="faint" style={{ fontSize: 12 }}>{r.reason}</div>
            </td>
            <td className="r num">{r.value}</td>
            <td className="r num faint">{r.limit}</td>
            <td className={`num v-${r.result} glyph-${r.result}`}>{r.result}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Seg<T extends string>({ value, options, onChange, toneClass }: { value: T; options: readonly T[]; onChange: (v: T) => void; toneClass?: string }) {
  return (
    <div className={`seg ${toneClass ?? ""}`} role="group">
      {options.map((o) => (
        <button key={o} aria-pressed={o === value} onClick={() => onChange(o)}>
          {o}
        </button>
      ))}
    </div>
  );
}

export function Toast({ text, onDone }: { text: string; onDone: () => void }) {
  const t = useRef(onDone);
  t.current = onDone;
  useEffect(() => {
    const id = setTimeout(() => t.current(), 6000);
    return () => clearTimeout(id);
  }, [text]);
  return <div className="toast" role="status">{text}</div>;
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel">
      <div className="spread">
        <h3>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function ScoreBar({ score }: { score: number | null }) {
  if (score == null) return <span className="faint num">—</span>;
  const w = Math.abs(score) * 50;
  return (
    <div className="score-bar" style={{ width: 120 }} title={score.toFixed(2)}>
      <span style={{ left: score >= 0 ? "50%" : `${50 - w}%`, width: `${w}%`, background: score >= 0 ? "var(--up)" : "var(--down)" }} />
    </div>
  );
}
