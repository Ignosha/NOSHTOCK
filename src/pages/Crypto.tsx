import { useMemo, useState } from "react";
import type { Nav } from "../App";
import { Spark } from "../components/Chart";
import { Fresh, Unfilled, fmt, tone, useAsync } from "../components/ui";
import { allCoins, marketsFor, marketsPage, pairSymbol, type CoinMarket } from "../lib/market/crypto";
import { robinhood, rhPairs } from "../lib/broker/robinhood";

/**
 * Every crypto asset CoinGecko lists (the full coin directory), ranked by
 * market cap 250 at a time, with search across the whole directory.
 * Coins Robinhood can trade for this account are marked when connected.
 */
export default function Crypto({ go }: { go: Nav }) {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");

  const dir = useAsync(() => allCoins(), []);
  const ranked = useAsync(() => marketsPage(page), [page], 30_000);
  const tradable = useAsync(async () => {
    if (robinhood.state !== "connected") return null;
    return new Set(rhPairs(await robinhood.currencyPairs()).map((p) => p.toUpperCase()));
  }, [robinhood.state]);

  const matches = useMemo(() => {
    const t = term.trim().toLowerCase();
    if (!t || !dir.data) return null;
    return dir.data.coins.filter((c) => c.symbol.toLowerCase() === t || c.name.toLowerCase().includes(t) || c.id.includes(t)).slice(0, 250);
  }, [term, dir.data]);
  const found = useAsync(async () => (matches ? marketsFor(matches.map((m) => m.id)) : null), [matches], 30_000);

  const rows: CoinMarket[] | null = matches ? found.data : ranked.data;
  const err = matches ? found.error : ranked.error;
  const loading = matches ? found.loading : ranked.loading;
  const at = matches ? found.at : ranked.at;

  return (
    <div>
      <h1 className="page-title">Crypto</h1>
      <div className="row">{["XRP-USD","BTC-USD"].map(symbol=><button key={symbol} className="btn sm" onClick={()=>go({page:"symbol",symbol})}>{symbol} →</button>)}</div>
      <p className="page-sub">
        All {dir.data ? dir.data.coins.length.toLocaleString() : "listed"} crypto assets in CoinGecko's public directory, priced live. Click a coin for charts, quant scores and research. Coins marked
        <span className="chip up" style={{ margin: "0 6px" }}>Robinhood</span>
        can be traded through your agentic account; the rest are research-only.
      </p>

      <div className="row" style={{ gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <form className="row" onSubmit={(e) => { e.preventDefault(); setTerm(q); }}>
          <input className="input" style={{ width: 280 }} placeholder="Search every coin by ticker or name" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn sm">Search</button>
          {term && <button type="button" className="btn sm ghost" onClick={() => { setQ(""); setTerm(""); }}>Clear</button>}
        </form>
        {!matches && (
          <div className="row">
            <button className="btn sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>← Prev</button>
            <span className="faint num">ranks {(page - 1) * 250 + 1}–{page * 250}</span>
            <button className="btn sm" disabled={!!ranked.data && ranked.data.length < 250} onClick={() => setPage((p) => p + 1)}>Next →</button>
          </div>
        )}
        {matches && <span className="faint">{matches.length} matches{matches.length === 250 ? " (first 250)" : ""}</span>}
        {at > 0 && <Fresh at={at} source="CoinGecko" staleAfter={180_000} />}
        {robinhood.state !== "connected" && <span className="faint">Connect Robinhood in Settings to see which coins are tradable.</span>}
      </div>

      {dir.error && <Unfilled why={`Coin directory: ${dir.error}`} />}
      {err && <Unfilled why={err} />}
      {loading && !rows && <div className="faint">Reading live prices…</div>}
      {rows && (
        <table className="t">
          <thead>
            <tr>
              <th className="r">#</th>
              <th>Coin</th>
              <th className="r">Price</th>
              <th className="r">24h</th>
              <th className="r">Market cap</th>
              <th className="r">Volume 24h</th>
              <th>7 days</th>
              <th>Venue</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const rh = tradable.data?.has(c.symbol) || tradable.data?.has(pairSymbol(c.symbol));
              return (
                <tr key={c.id} className="click" onClick={() => go({ page: "symbol", symbol: pairSymbol(c.symbol) })}>
                  <td className="r num faint">{c.rank ?? "—"}</td>
                  <td>
                    <span className="num">{c.symbol}</span> <span className="muted">{c.name}</span>
                  </td>
                  <td className="r num">{c.price == null ? "—" : c.price < 1 ? `$${c.price.toPrecision(4)}` : fmt.usd(c.price)}</td>
                  <td className={`r num ${tone(c.change24h)}`}>{fmt.pct(c.change24h)}</td>
                  <td className="r num">{fmt.compact(c.marketCap)}</td>
                  <td className="r num">{fmt.compact(c.volume24h)}</td>
                  <td>{c.spark7d.length > 1 ? <Spark values={c.spark7d} up={c.spark7d[c.spark7d.length - 1] >= c.spark7d[0]} /> : <span className="faint">—</span>}</td>
                  <td>{tradable.data ? rh ? <span className="chip up">Robinhood</span> : <span className="faint">research</span> : <span className="faint">—</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
