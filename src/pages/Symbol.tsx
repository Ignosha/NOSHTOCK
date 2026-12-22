import { coinBudget } from "../lib/market/intelligence";
import { TradeResearch, type Draft } from "../components/TradeResearch";
import { radar } from "../lib/newsRadar";
import { budgetShares } from "../lib/broker/budget";
import { useState } from "react";
import type { Nav } from "../App";
import { LineChart } from "../components/Chart";
import { Fresh, RuleTable, ScoreBar, Section, Seg, Stamp, Unfilled, fmt, tone, useAsync } from "../components/ui";
import { buildDossier, forAnalyst, type Dossier } from "../lib/agent/dossier";

import { execute, prepare, readAccount, type PreparedOrder } from "../lib/desk";
import { getSeries } from "../lib/market/yahoo";
import { store } from "../lib/settings";
import type { RangeKey } from "../lib/market/types";

const RANGES: RangeKey[] = ["1D", "1W", "1M", "3M", "YTD", "1Y", "5Y"];

export const notTradable = (s: string) => /=F$|^\^|=X$/.test(s) || /\.(L|T|TO|V|NE|CN|HK|AX|NZ|DE|F|BE|DU|HM|MU|SG|PA|AS|BR|LS|MI|MC|SW|VI|ST|OL|CO|HE|IR|IC|WA|PR|BD|AT|IS|TA|JO|SA|MX|BA|SN|KS|KQ|SS|SZ|TW|TWO|NS|BO|JK|KL|BK|SI|SR|QA|KW|CA)$/.test(s);
const isCrypto = (s: string) => /^[A-Z0-9]{2,12}-USD$/.test(s);

export default function SymbolPage({ symbol, go }: { symbol: string; go: Nav }) {
  const [range, setRange] = useState<RangeKey>("1D");
  const [hover, setHover] = useState<number | null>(null);
  const series = useAsync(() => getSeries(symbol, range), [symbol, range], range === "1D" ? 5_000 : 30_000);
  const policy = store.policy();
  const settings = store.settings();
  const dossier = useAsync(
    async () => {
      const acct = await readAccount().catch(() => null);
      return buildDossier(symbol, { policy, equity: acct?.equity ?? null, secContact: settings.secContact, withOptions: true });
    },
    [symbol],
  );

  const q = series.data?.range === range ? series.data.quote : undefined;
  const shown = hover ?? q?.price ?? null;
  const base = q ? (range === "1D" ? q.prevClose : series.data!.bars[0]?.c ?? q.prevClose) : null;
  const chg = shown != null && base ? shown - base : null;

  return (
    <div className="grid cols-main">
      <div className="stack" style={{ gap: 26 }}>
        <div>
          <div className="label">{symbol}{q ? ` · ${q.exchange}` : ""}</div>
          <h1 className="hero-name">{q?.name ?? symbol}</h1>
          {series.error && !q ? (
            <Unfilled why={series.error} />
          ) : (
            <>
              <div className="big">{fmt.usd(shown)}</div>
              <div className={`num ${tone(chg)}`}>
                {chg == null ? "…" : `${chg >= 0 ? "+" : ""}${fmt.usd(chg)} (${fmt.pct(chg / (base as number))})`} <span className="faint">{range === "1D" ? "today" : range}</span>
              </div>
              {q && <Fresh at={q.asOf || q.readAt} source={q.source + (q.asOf ? " · price timestamp" : " · timestamp unavailable")} />}
              {series.error && <div className="down">Last update failed · showing previous data</div>}
            </>
          )}
        </div>
        {series.data && (
          <LineChart
            points={series.data.bars.map((b) => ({ t: b.t, v: b.c })).concat(
              q && range==="1D" && q.asOf > (series.data.bars[series.data.bars.length-1]?.t ?? Infinity) ? [{t:q.asOf,v:q.price}] : []
            )}
            baseline={range === "1D" ? q?.prevClose : null}
            intraday={range === "1D" || range === "1W"}
            onHover={(p) => setHover(p?.v ?? null)}
          />
        )}
        <Seg value={range} options={RANGES} onChange={setRange} toneClass={chg != null && chg < 0 ? "tone-down" : "tone-up"} />

        {dossier.loading && !dossier.data && <div className="faint">Reading 5 years of history, SEC filings, news and the options chain…</div>}
        {dossier.data && <DossierView d={dossier.data} />}
        {dossier.data && <AskAnalyst d={dossier.data} />}
      </div>
      <aside>
        {notTradable(symbol) ? (
          <div className="ticket">
            <h3 className="h3">Trade</h3>
            <p className="muted">
              {symbol.endsWith("=F")
                ? "Futures are read-only here: Robinhood's agent MCP does not expose futures order tools yet. The desk still charts, scores and researches them."
                : "Indexes, currency pairs and non-US listings are research-only: Robinhood trades US-listed stocks, ETFs, options and crypto."}
            </p>
            {symbol.startsWith("^") && <button className="btn" onClick={() => go({ page: "options", symbol: symbol.slice(1) })}>Index options chain →</button>}
          </div>
        ) : (
          <Ticket symbol={symbol} price={q?.price ?? null} dossier={dossier.data} go={go} />
        )}
      </aside>
    </div>
  );
}

function DossierView({ d }: { d: Dossier }) {
  const s = d.signal;
  const bt = d.backtest.ok ? d.backtest.value : null;
  return (
    <>
      <Section title="Quant reading" aside={s && <span className="num">composite <b className={tone(s.composite)}>{s.composite ?? "—"}</b> · <span className={s.stance === "LONG" ? "up" : s.stance === "AVOID" ? "down" : "faint"}>{s.stance}</span></span>}>
        {!s ? (
          <Unfilled why="no price history" />
        ) : (
          <table className="t">
            <thead>
              <tr>
                <th>Factor</th>
                <th>Question</th>
                <th className="r">Reading</th>
                <th>Score</th>
                <th className="r">Weight</th>
              </tr>
            </thead>
            <tbody>
              {s.factors.map((f) => (
                <tr key={f.id}>
                  <td>{f.label}</td>
                  <td className="faint">{f.question}</td>
                  <td className="r num">{f.display}</td>
                  <td><ScoreBar score={f.score} /></td>
                  <td className="r num faint">{(f.weight * 100).toFixed(0)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {s && (
          <div className="grid cols-4" style={{ marginTop: 14, gap: 16 }}>
            <Stat k="ATR 14" v={fmt.num(s.atr)} />
            <Stat k="1y max drawdown" v={fmt.pct(s.drawdown1y, 1)} />
            <Stat k="Beta vs SPY" v={fmt.num(s.beta)} />
            <Stat k="$ volume 20d" v={`$${fmt.compact(d.advDollars)}`} />
          </div>
        )}
      </Section>

      <Section title="Does the signal work here?" aside={<span className="faint">walk-forward, {bt ? `${bt.costBps} bps per switch` : ""}</span>}>
        {!d.backtest.ok ? (
          <Unfilled why={d.backtest.unfilled} />
        ) : !bt ? (
          <Unfilled why="under 1.2 years of history" />
        ) : (
          <>
            <LineChart
              points={bt.equity.map((e) => ({ t: e.t, v: e.strat }))}
              secondary={bt.equity.map((e) => ({ t: e.t, v: e.hold }))}
              height={170}
              color={bt.strategyReturn >= bt.buyHoldReturn ? "var(--up)" : "var(--down)"}
            />
            <div className="faint" style={{ fontSize: 12, marginBottom: 10 }}>Solid: the desk's LONG/flat rule. Dashed: buy and hold. Scored only with bars known on each day.</div>
            <div className="grid cols-4" style={{ gap: 16 }}>
              <Stat k="Strategy CAGR" v={fmt.pct(bt.cagr, 1)} tone={tone(bt.cagr - bt.buyHoldCagr)} />
              <Stat k="Buy & hold CAGR" v={fmt.pct(bt.buyHoldCagr, 1)} />
              <Stat k="Sharpe" v={fmt.num(bt.sharpe)} />
              <Stat k="Max drawdown" v={fmt.pct(bt.maxDrawdown, 1)} />
              <Stat k="Time in market" v={fmt.pct(bt.exposure, 0, false)} />
              <Stat k="Round trips" v={String(bt.trades)} />
              <Stat k="Hit rate" v={fmt.pct(bt.hitRate, 0, false)} />
              <Stat k="Window" v={`${new Date(bt.from).getFullYear()}–${new Date(bt.to).getFullYear()}`} />
            </div>
          </>
        )}
      </Section>

      <Section title="Issuer authority" aside={<span className="faint">SEC EDGAR</span>}>
        {!d.issuer.ok ? (
          <Unfilled why={d.issuer.unfilled} />
        ) : (
          <div className="grid cols-4" style={{ gap: 16 }}>
            <Stat k="Shares outstanding" v={fmt.compact(d.issuer.value.sharesNow?.val)} sub={d.issuer.value.sharesNow?.end} />
            <Stat k="Dilution YoY" v={fmt.pct(d.issuer.value.dilutionYoY, 1)} tone={d.issuer.value.dilutionYoY != null && d.issuer.value.dilutionYoY > 0.05 ? "down" : ""} />
            <Stat k="Cash" v={`$${fmt.compact(d.issuer.value.cash?.val)}`} sub={d.issuer.value.cash?.end} />
            <Stat k="Runway" v={d.issuer.value.runwayYears == null ? (d.issuer.value.operatingCashFlowTTM != null && d.issuer.value.operatingCashFlowTTM >= 0 ? "cash-generative" : "—") : `${d.issuer.value.runwayYears.toFixed(1)} yrs`} />
          </div>
        )}
      </Section>

      <Section title="Options read" aside={<span className="faint">Cboe, 15-min delayed</span>}>
        {!d.options.ok ? (
          <Unfilled why={d.options.unfilled} />
        ) : !d.options.value ? (
          <Unfilled why="no listed expiration past the minimum DTE" />
        ) : (
          <div className="grid cols-4" style={{ gap: 16 }}>
            <Stat k="Expiration" v={d.options.value.expiration} sub={`${d.options.value.dte.toFixed(0)} days`} />
            <Stat k="ATM implied vol" v={fmt.pct(d.options.value.atmIv, 1, false)} />
            <Stat k="Expected move" v={d.options.value.expectedMove ? `±${fmt.usd(d.options.value.expectedMove.move)}` : "—"} sub={d.options.value.expectedMove ? `±${fmt.pct(d.options.value.expectedMove.pct, 1, false)}` : undefined} />
            <Stat k="vs realised 20d" v={d.signal?.vol20 && d.options.value.atmIv ? `${(d.options.value.atmIv / d.signal.vol20).toFixed(2)}×` : "—"} />
          </div>
        )}
      </Section>

      <Section title="Headlines" aside={<span className="faint">Yahoo Finance</span>}>
        {!d.news.ok ? (
          <Unfilled why={d.news.unfilled} />
        ) : d.news.value.length === 0 ? (
          <div className="faint">No recent headlines.</div>
        ) : (
          <div className="stack">
            {d.news.value.map((n) => (
              <div key={n.url}>
                <a href={n.url} target="_blank" rel="noreferrer">{n.title}</a>
                <div className="faint" style={{ fontSize: 12 }}>{n.publisher} · {fmt.time(n.publishedAt)}</div>
              </div>
            ))}
          </div>
        )}
      </Section>
    </>
  );
}

function Stat({ k, v, sub, tone: t }: { k: string; v: string; sub?: string; tone?: string }) {
  return (
    <div>
      <div className="label">{k}</div>
      <div className={`num ${t ?? ""}`} style={{ fontSize: 17 }}>{v}</div>
      {sub && <div className="faint num" style={{ fontSize: 11 }}>{sub}</div>}
    </div>
  );
}

function AskAnalyst({ d }: { d: Dossier }) {
  const [q, setQ] = useState("");
  const [a, setA] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Section title="Ask the analyst" aside={<span className="faint">Claude reads this dossier and the web</span>}>
      <div className="row">
        <input className="input" placeholder={`e.g. What would break the bull case on ${d.symbol}?`} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && q && !busy && document.getElementById("ask-btn")?.click()} />
        <button
          id="ask-btn"
          className="btn primary"
          disabled={!q || busy}
          onClick={async () => {
            setBusy(true);
            setA("");
            try {
              const { ask } = await import("../lib/agent/analyst");
              setA(await ask(q, forAnalyst(d), store.settings()));
            } catch (e) {
              setA(`⚠ ${(e as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Researching…" : "Ask"}
        </button>
      </div>
      {a && <div className="memo card" style={{ marginTop: 12 }}>{a}</div>}
    </Section>
  );
}

function Ticket({ symbol, price, dossier, go }: { symbol: string; price: number | null; dossier: Dossier | null; go: Nav }) {
  const [side, setSide] = useState<"Buy" | "Sell">("Buy");
  const [type, setType] = useState<"Market" | "Limit">("Market");
  const [qty, setQty] = useState("1");
  const [limit, setLimit] = useState("");
  const [prep, setPrep] = useState<PreparedOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const settings = store.settings();
  const [budget, setBudget] = useState("");
  const canBudget = side === "Buy" && type === "Limit";
  const dollars = canBudget && budget !== "";
  const [approved,setApproved]=useState(false);
  const [draft,setDraft]=useState<Draft>();
  const current = (d:Draft) => d.symbol===symbol && d.scope===store.accountScope(store.settings()) &&
    Date.now()>=d.at && Date.now()-d.at<=120000 && (d.source==="breakout" || radar()?.rows.some(r=>r.symbol===symbol&&r.action===d.side.toUpperCase()));
  const quantity = dollars ? (isCrypto(symbol)?coinBudget:budgetShares)(budget, limit) : Number(qty);
  const est = price != null && quantity > 0 ? quantity * (type === "Limit" && limit ? Number(limit) : price) : null;
  const sizing = dossier?.sizing;

  async function review() {
    if(draft && (!current(draft)||side!==draft.side||type!=="Limit")){
      setMsg("Signal changed or expired. Clear the draft and reanalyze.");return;
    }
    setBusy(true);
    setMsg("");
    try {
      const p = await prepare({
        id: crypto.randomUUID(),
        createdAt: Date.now(),
        origin: "person",
        venue: settings.venue,
        instrument: isCrypto(symbol) ? "crypto" : "equity",
        symbol,
        side: side === "Buy" ? "buy" : "sell",
        quantity,
        orderType: type === "Market" ? "market" : "limit",
        limitPrice: type === "Limit" ? Number(limit) : null,
        estPrice: price ?? 0,
      });
      if(draft && !current(draft)) throw Error("Research expired during review.");
      setApproved(false);setPrep(p);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(override: boolean) {
    if (!prep || busy) return;
    if(draft&&!current(draft)){setPrep(null);setMsg("Research expired. Reanalyze.");return;}
    const order=prep.decision.intent;
    if(order.venue==="robinhood" && !approved)return;
    if(draft&&!current(draft)){setPrep(null);setMsg("Signal expired during confirmation.");return;}
    setBusy(true);
    try {
    const r = await execute(prep, { override, by: "person", stop: sizing?.stop ?? null, target: sizing?.target ?? null });
    setMsg(r.message);
    if(draft){setDraft(undefined);setQty("");setBudget("");setLimit("");}
    } catch {
      setMsg("Order status unknown. Check the account before placing another order.");
    }
    setPrep(null);
    setBusy(false);
  }

  return (
    <div className="ticket stack" style={{ gap: 12 }}>
      <div className="spread"><h3 className="h3">Trade</h3>{settings.venue === "paper" ? <span className="chip up">Paper · simulated cash</span> : <span className="chip down">Live · Robinhood · real money</span>}</div>
      {draft ? <div className="note">Research draft · {draft.side} {symbol} · enter size and limit. Expires within two minutes.
        <button className="btn sm" disabled={busy} onClick={()=>{setDraft(undefined);setQty("");setBudget("");setPrep(null);setMsg("");}}>Clear draft</button>
      </div> : <TradeResearch symbol={symbol} locked={busy||!!prep} open={d=>{
        if(!current(d)){setMsg("Signal expired. Analyze again.");return;}
        setDraft(d);setSide(d.side);setType("Limit");setQty("");setBudget("");setLimit("");setMsg("");
      }}/>}
      <fieldset disabled={busy || !!prep} className="stack" style={{border:0, margin:0, padding:0, minWidth:0}}>
      {!draft && <Seg value={side} options={["Buy", "Sell"] as const} onChange={(v) => { setSide(v); setPrep(null); }} toneClass={side === "Buy" ? "tone-up" : "tone-down"} />}
      {!draft && <div className="line"><span>Order type</span><Seg value={type} options={["Market", "Limit"] as const} onChange={(v) => { setType(v); setPrep(null); }} /></div>}
      {side === "Buy" && <button className="btn sm" onClick={() => {
        if (dollars) { setBudget(""); setQty(""); }
        else { setType("Limit"); setBudget("0"); setQty(""); }
      }}>{dollars ? "Switch to shares" : "Buy by dollar budget · limit order"}</button>}
      {dollars && <label className="line">Budget (USD)
        <input className="input num" inputMode="decimal" value={budget} onFocus={e => e.target.select()} onChange={e => setBudget(e.target.value || "0")} />
      </label>}
      <div className="line">
        <span>{isCrypto(symbol) ? "Coins" : "Shares"}</span>
        <input className="input num" inputMode="decimal" readOnly={dollars} value={dollars ? String(quantity) : qty} onChange={(e) => { setQty(e.target.value); setPrep(null); }} aria-label="Shares" />
      </div>
      {type === "Limit" && (
        <div className="line">
          <span>Limit price</span>
          <input className="input num" inputMode="decimal" value={limit} placeholder={price?.toFixed(2)} onChange={(e) => { setLimit(e.target.value); setPrep(null); }} aria-label="Limit price" />
        </div>
      )}
      </fieldset>
      {dollars && <div className="faint">Limit precision · {isCrypto(symbol)?"up to eight decimals":"up to two decimals"}. Quantity rounds down. Fees excluded. Fractional orders require broker support.</div>}
      <div className="line"><span>Market price</span><span className="num">{fmt.usd(price)}</span></div>
      <div className="line"><span className="serif" style={{ fontSize: 18 }}>Estimated {side === "Buy" ? "cost" : "credit"}</span><span className="num" style={{ fontSize: 16 }}>{fmt.usd(est)}</span></div>
      <div className="line"><span>Order cap</span><span>{fmt.usd(store.policy().maxOrderNotional)}</span></div>
      {est != null && est > store.policy().maxOrderNotional && <div role="alert">Above your order cap. Reduce the size.</div>}
      {!prep && !busy && !dollars && sizing && side === "Buy" && !isCrypto(symbol) && (
        <div className="faint" style={{ fontSize: 12 }}>
          Desk size: <button className="btn sm ghost" onClick={() => { setQty(String(sizing.shares)); setPrep(null); }}>{sizing.shares} sh</button>
          <div>stop {fmt.usd(sizing.stop)} · target {fmt.usd(sizing.target)} · risk {fmt.usd(sizing.riskDollars)}</div>
          <div>{sizing.method}</div>
        </div>
      )}
      {!prep ? (
        <button className={`btn ${side === "Buy" ? "buy" : "sell"}`} disabled={busy || !Number.isFinite(quantity) || !est || !Number.isFinite(est) || est > store.policy().maxOrderNotional || !(quantity > 0) || price == null || (type === "Limit" && !(Number(limit) > 0))} onClick={review}>
          {busy ? "Reading live inputs…" : "Review with the gate"}
        </button>
      ) : (
        <div className="stack">
          <div className="spread"><Stamp v={prep.decision.verdict} /><span className="faint num" style={{ fontSize: 11 }}>policy v{prep.decision.policyVersion}</span></div>
          <strong>{prep.decision.intent.side} {prep.decision.intent.quantity} {prep.decision.intent.symbol} · {prep.decision.intent.venue} {prep.decision.intent.limitPrice != null ? "at limit " + fmt.usd(prep.decision.intent.limitPrice) : "at market"}</strong>
          <details open>
            <summary>{prep.decision.rules.length} rules</summary>
            <RuleTable rules={prep.decision.rules} />
          </details>
          <div className="receipt">receipt {prep.decision.receipt}</div>
          {draft&&<details><summary>Research behind this order</summary>{draft.evidence.map((x,i)=><p key={i}>{x}</p>)}</details>}
          {prep.decision.verdict==="GO"&&prep.decision.intent.venue==="robinhood"&&<label><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)}/> I confirm real funds · account ending {settings.rhAccount.slice(-4)} · {isCrypto(symbol)?"good until cancelled":"day order"}</label>}
          {prep.decision.verdict === "GO" && <button className={`btn ${side === "Buy" ? "buy" : "sell"}`} disabled={busy||(prep.decision.intent.venue==="robinhood"&&!approved)} onClick={() => submit(false)}>Submit {settings.venue === "paper" ? "paper " : ""}order</button>}
          {prep.decision.verdict === "HOLD" && prep.decision.intent.venue === "paper" && (
            <button className="btn" disabled={busy} onClick={() => submit(true)}>Override HOLD and submit</button>
          )}
          {prep.decision.verdict === "NO-GO" && <div className="v-NO-GO">The gate blocks this order.</div>}
          <button className="btn ghost sm" onClick={() => setPrep(null)}>Edit order</button>
        </div>
      )}
      {msg && <div className="note">{msg}</div>}
      <div className="faint" style={{ fontSize: 12 }}>
        Venue: {settings.venue === "paper" ? "paper (simulated cash, live prices)" : "Robinhood agentic account"} ·{" "}
        <button className="btn sm ghost" onClick={() => go({ page: "options", symbol })}>Options chain →</button>
      </div>
    </div>
  );
}

