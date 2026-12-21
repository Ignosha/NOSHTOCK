import type { Nav } from "../App";
import { Spark } from "../components/Chart";
import { Unfilled, fmt, tone, useAsync } from "../components/ui";
import { getSeries } from "../lib/market/yahoo";
import type { Series } from "../lib/market/types";

const GROUPS: { name: string; items: { s: string; n: string }[] }[] = [
  { name: "Equity indexes", items: [{ s: "ES=F", n: "E-mini S&P 500" }, { s: "NQ=F", n: "E-mini Nasdaq 100" }, { s: "YM=F", n: "E-mini Dow" }, { s: "RTY=F", n: "E-mini Russell 2000" }] },
  { name: "Rates", items: [{ s: "ZT=F", n: "2-Year Note" }, { s: "ZF=F", n: "5-Year Note" }, { s: "ZN=F", n: "10-Year Note" }, { s: "ZB=F", n: "30-Year Bond" }] },
  { name: "Energy", items: [{ s: "CL=F", n: "WTI Crude" }, { s: "BZ=F", n: "Brent Crude" }, { s: "NG=F", n: "Natural Gas" }, { s: "RB=F", n: "RBOB Gasoline" }] },
  { name: "Metals", items: [{ s: "GC=F", n: "Gold" }, { s: "SI=F", n: "Silver" }, { s: "HG=F", n: "Copper" }, { s: "PL=F", n: "Platinum" }] },
  { name: "Agriculture", items: [{ s: "ZC=F", n: "Corn" }, { s: "ZS=F", n: "Soybeans" }, { s: "ZW=F", n: "Wheat" }, { s: "KC=F", n: "Coffee" }] },
  { name: "Currencies & crypto", items: [{ s: "6E=F", n: "Euro FX" }, { s: "6J=F", n: "Japanese Yen" }, { s: "DX-Y.NYB", n: "US Dollar Index" }, { s: "BTC=F", n: "Bitcoin (CME)" }] },
];

export default function Futures({ go }: { go: Nav }) {
  const all = GROUPS.flatMap((g) => g.items.map((i) => i.s));
  const data = useAsync(
    async () => {
      const out: Record<string, Series | Error> = {};
      await Promise.all(all.map(async (s) => (out[s] = await getSeries(s, "1D").catch((e) => e as Error))));
      return out;
    },
    [],
    45_000,
  );
  return (
    <div>
      <h1 className="page-title">Futures</h1>
      <p className="page-sub">
        Front-month contracts across indexes, rates, energy, metals, grains and currencies, live from Yahoo Finance. Futures are research-only on this desk: Robinhood's agent MCP does not expose futures order tools yet, so nothing here can be sent as an order.
      </p>
      {data.error && <Unfilled why={data.error} />}
      <div className="grid cols-3">
        {GROUPS.map((g) => (
          <section key={g.name} className="panel">
            <h3>{g.name}</h3>
            {g.items.map((i) => {
              const x = data.data?.[i.s];
              const ok = x && !(x instanceof Error);
              return (
                <button key={i.s} className="row" onClick={() => go({ page: "symbol", symbol: i.s })} style={{ width: "100%", border: 0, borderBottom: "1px solid var(--rule-soft)", background: "transparent", padding: "10px 0", cursor: "pointer", textAlign: "left" }}>
                  <div style={{ flex: 1 }}>
                    <div>{i.n}</div>
                    <div className="faint num" style={{ fontSize: 11 }}>{i.s}</div>
                  </div>
                  {ok ? <Spark values={x.bars.map((b) => b.c)} up={x.quote.change >= 0} /> : null}
                  <div style={{ textAlign: "right", minWidth: 96 }}>
                    <div className="num">{ok ? fmt.num(x.quote.price) : "—"}</div>
                    <span className={`chip ${ok ? tone(x.quote.changePct) : ""}`}>{ok ? fmt.pct(x.quote.changePct) : data.loading ? "…" : "unfilled"}</span>
                  </div>
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}
