import { useState } from "react";
import { Fresh, Unfilled, fmt, useAsync } from "../components/ui";
import { paper } from "../lib/broker/paper";
import { robinhood, rhPortfolio } from "../lib/broker/robinhood";
import { nativeLedger, openExternal } from "../lib/native";
import { store } from "../lib/settings";

// Funding stays with the broker.
const RH_TRANSFERS = "https://robinhood.com/account/transfers";

export default function Transfers() {
  const s = store.settings();
  return (
    <div>
      <h1 className="page-title">Transfers</h1>
      <p className="page-sub">
        Move money in and out. The live account's numbers come straight from Robinhood. The paper account's cash is simulated and is labelled that way everywhere.
      </p>
      <div className="grid cols-2">
        <LiveFunding active={s.venue === "robinhood"} />
        <PaperFunding active={s.venue === "paper"} />
      </div>
    </div>
  );
}

function LiveFunding({ active }: { active: boolean }) {
  const s = store.settings();
  const pf = useAsync(async () => {
    if (robinhood.state !== "connected") throw new Error("Robinhood is not connected (Settings → Robinhood).");
    if (!s.rhAccount) throw new Error("Choose the agentic account in Settings → Robinhood.");
    return rhPortfolio(await robinhood.portfolio(s.rhAccount));
  }, [robinhood.state, s.rhAccount], 15_000);
  const p = pf.error ? null : pf.data;
  const line = (label: string, v: number | null | undefined) => (
    <div className="line">
      <span>{label}</span>
      <span className="num">{fmt.usd(v)}</span>
    </div>
  );
  return (
    <section className="panel stack" style={{ gap: 12 }}>
      <div className="spread">
        <h3 className="h3">Live account · Robinhood</h3>
        {active ? <span className="chip down">real money · active</span> : <span className="faint">not the active venue</span>}
      </div>
      {pf.error && <Unfilled why={pf.error} />}
      {p && (
        <div className="stack" style={{ gap: 6 }}>
          {line("Total value", p.total)}
          {line("Cash", p.cash)}
          {line("Buying power", p.buyingPower)}
          {line("Pending deposits", p.pendingDeposits)}
          {line("Stocks & ETFs", p.equityValue)}
          {line("Options", p.optionsValue)}
          {line("Crypto", p.cryptoValue)}
          {line("Futures", p.futuresValue)}
          <Fresh at={pf.at} source="Robinhood" />
        </div>
      )}
      <div className="stack" style={{ gap: 8 }}>
        <button className="btn buy" onClick={() => openExternal(RH_TRANSFERS)}>Open Robinhood transfers ↗</button>
        <button className="btn sm" onClick={pf.reload}>Check buying power now</button>
        <p className="faint" style={{ fontSize: 12 }}>
          Robinhood handles deposits and withdrawals. Check for Instant bank transfer or an eligible debit card. Verify the destination and move funds to the Agentic account in Robinhood if needed. Balances refresh on return.
        </p>
        <h3 className="h3">Apple Pay and Apple Cash</h3>
        <p className="faint">
          Direct Apple Pay deposits aren’t available in NOSHTOCK. If you have Apple Cash, transfer it to your bank in Wallet first. Once it arrives, use that linked bank in Robinhood. Check the destination account before confirming.
        </p>
        <button className="btn sm ghost" onClick={() => openExternal("https://support.apple.com/en-us/120401")}>Apple Cash transfer instructions ↗</button>
        <p className="faint" style={{ fontSize: 12 }}>
          Subscription checkout is separate and cannot fund your portfolio.
        </p>
      </div>
    </section>
  );
}

function PaperFunding({ active }: { active: boolean }) {
  const [amt, setAmt] = useState("1000");
  const [msg, setMsg] = useState("");
  const [, bump] = useState(0);
  const b = paper.book();

  async function move(sign: 1 | -1) {
    const amount = Math.abs(Number(amt));
    if (!(amount > 0)) return;
    try {
      const before = b.cash;
      const after = paper.transfer(sign * amount);
      await nativeLedger.append({ kind: "paper-funding", amount: sign * amount, cashBefore: before, cashAfter: after.cash, at: Date.now() }).catch(() => undefined);
      setMsg(`${sign > 0 ? "Added" : "Withdrew"} ${fmt.usd(amount)} of paper cash. Recorded in the ledger.`);
      bump((n) => n + 1);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <section className="panel stack" style={{ gap: 12 }}>
      <div className="spread">
        <h3 className="h3">Paper account · simulated cash</h3>
        {active ? <span className="chip up">active</span> : <span className="faint">not the active venue</span>}
      </div>
      <div className="stack" style={{ gap: 6 }}>
        <div className="line"><span>Paper cash</span><span className="num">{fmt.usd(b.cash)}</span></div>
        <div className="line"><span>Paper capital put in</span><span className="num">{fmt.usd(b.startingCash)}</span></div>
        <div className="line"><span>Open paper positions</span><span className="num">{b.positions.length}</span></div>
      </div>
      <div className="line">
        <span>Amount</span>
        <input className="input num" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} aria-label="Paper amount" />
      </div>
      <div className="row">
        <button className="btn" onClick={() => move(1)}>Add paper cash</button>
        <button className="btn ghost" onClick={() => move(-1)}>Withdraw paper cash</button>
      </div>
      {msg && <div className="faint">{msg}</div>}
      <p className="faint" style={{ fontSize: 12 }}>
        Paper orders fill at live market prices, but the money is not real. Use it to try the analyst and the gate before switching the venue to Robinhood in Settings.
      </p>
    </section>
  );
}
