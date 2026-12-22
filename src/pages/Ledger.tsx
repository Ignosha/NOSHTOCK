import { Fragment, useState } from "react";
import { RuleTable, Stamp, Unfilled, fmt, useAsync } from "../components/ui";
import TrackRecordPanel from "../components/TrackRecordPanel";
import { verifyReceipt, type Decision } from "../lib/gate/gate";
import { isDesktop, nativeLedger, type LedgerRecord, type VerifyReport } from "../lib/native";

function summary(r: LedgerRecord): { kind: string; text: string; decision?: Decision } {
  try {
    const p = JSON.parse(r.payload);
    switch (p.kind) {
      case "decision":
        return { kind: "decision", text: `${p.decision.verdict} · ${p.decision.intent.side} ${p.decision.intent.quantity} ${p.decision.intent.option?.occ ?? p.decision.intent.symbol} · ${p.decision.intent.origin}`, decision: p.decision };
      case "execution":
        return { kind: "execution", text: `${p.result.ok ? "sent" : "failed"} · ${p.result.message}${p.override ? " · HOLD overridden by a person" : ""}` };
      case "research":
        return { kind: "research", text: `${p.engine} · ${p.symbols.join(", ")} · ${p.proposals.proposals.map((x: any) => `${x.symbol} ${x.action}`).join(", ")}` };
      case "rejection":
        return { kind: "rejection", text: `rejected by a person · ${p.receipt.slice(0, 12)}…` };
      default:
        return { kind: p.kind ?? "entry", text: r.payload.slice(0, 120) };
    }
  } catch {
    return { kind: "unreadable", text: r.payload.slice(0, 120) };
  }
}

export default function Ledger() {
  const recs = useAsync(() => (isDesktop() ? nativeLedger.read(500) : Promise.reject(new Error("the ledger lives in the desktop app"))), [], 20_000);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [rcpt, setRcpt] = useState<Record<number, boolean>>({});

  async function exportAll() {
    const raw = await nativeLedger.exportRaw();
    const url = URL.createObjectURL(new Blob([raw], { type: "application/x-ndjson" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `noshtock-ledger-${new Date().toISOString().slice(0, 10)}.jsonl`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="stack" style={{ gap: 24 }}>
      <div>
        <h1 className="page-title">Ledger</h1>
        <p className="page-sub">Every decision, research run and execution, appended to a SHA-256 hash chain by the native layer. Each record links to the one before it; editing any record breaks every link after it. Each gate decision also carries its own receipt over the rules, policy hash and inputs.</p>
      </div>
      <div className="row">
        <button className="btn primary" disabled={!isDesktop()} onClick={async () => setReport(await nativeLedger.verify())}>Verify chain</button>
        <button className="btn" disabled={!isDesktop()} onClick={exportAll}>Export JSONL</button>
        {report && (
          <span className={report.ok ? "v-GO" : "v-NO-GO"}>
            {report.ok ? `✓ ${report.records} records intact · head ${report.head.slice(0, 16)}…` : `✕ broken at #${report.broken_at}: ${report.reason}`}
          </span>
        )}
      </div>
      <TrackRecordPanel />
      {recs.error && <Unfilled why={recs.error} />}
      <table className="t">
        <thead>
          <tr>
            <th className="r">#</th>
            <th>Time</th>
            <th>Kind</th>
            <th>Entry</th>
            <th>Hash</th>
          </tr>
        </thead>
        <tbody>
          {recs.data
            ?.slice()
            .reverse()
            .map((r) => {
              const s = summary(r);
              return (
                <Fragment key={r.seq}>
                  <tr className="click" onClick={() => setOpen(open === r.seq ? null : r.seq)}>
                    <td className="r num faint">{r.seq}</td>
                    <td className="num faint" style={{ whiteSpace: "nowrap" }}>{fmt.time(r.ts)}</td>
                    <td>{s.decision ? <Stamp v={s.decision.verdict} /> : <span className="label">{s.kind}</span>}</td>
                    <td>{s.text}</td>
                    <td className="receipt">{r.hash.slice(0, 20)}…</td>
                  </tr>
                  {open === r.seq && (
                    <tr>
                      <td colSpan={5}>
                        <div className="stack">
                          <div className="receipt">prev {r.prev}<br />hash {r.hash}</div>
                          {s.decision && (
                            <>
                              <div className="row">
                                <span className="receipt">receipt {s.decision.receipt}</span>
                                <button className="btn sm" onClick={async () => setRcpt({ ...rcpt, [r.seq]: await verifyReceipt(s.decision!) })}>Re-verify receipt</button>
                                {rcpt[r.seq] != null && <span className={rcpt[r.seq] ? "v-GO" : "v-NO-GO"}>{rcpt[r.seq] ? "✓ matches" : "✕ does not match"}</span>}
                              </div>
                              <RuleTable rules={s.decision.rules} />
                            </>
                          )}
                          <details>
                            <summary>Raw payload</summary>
                            <pre className="mono" style={{ whiteSpace: "pre-wrap", fontSize: 11 }}>{JSON.stringify(JSON.parse(r.payload), null, 2)}</pre>
                          </details>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
        </tbody>
      </table>
    </div>
  );
}
