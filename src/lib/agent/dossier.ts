/**
 * A symbol dossier: everything the desk measured about one symbol, in one
 * object. The UI shows it; the analyst reads it; receipts reference it.
 * Each section is either a reading or an explicit `unfilled` reason.
 */
import { atmIv, daysToExpiry, expectedMove, getChain } from "../market/cboe";
import { issuerReading, type IssuerReading } from "../market/sec";
import { getDaily, news } from "../market/yahoo";
import type { Bar, NewsItem, Quote } from "../market/types";
import { backtest, type BacktestResult } from "../quant/backtest";
import { advDollars } from "../quant/indicators";
import { computeSignal, sizePosition, type Signal, type Sizing } from "../quant/signals";
import type { Policy } from "../gate/policy";

export type Reading<T> = { ok: true; value: T } | { ok: false; unfilled: string };

const settle = async <T,>(p: Promise<T>): Promise<Reading<T>> => {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, unfilled: (e as Error).message };
  }
};

export interface Dossier {
  symbol: string;
  builtAt: number;
  quote: Reading<Quote>;
  bars: Bar[];
  signal: Signal | null;
  backtest: Reading<BacktestResult | null>;
  sizing: Sizing | null;
  advDollars: number | null;
  issuer: Reading<IssuerReading>;
  news: Reading<NewsItem[]>;
  options: Reading<{ expiration: string; dte: number; atmIv: number | null; expectedMove: { strike: number; move: number; pct: number } | null; asOf: number } | null>;
}

export async function buildDossier(symbol: string, opts: { policy: Policy; equity: number | null; secContact: string; withOptions: boolean; benchmark?: Bar[] }): Promise<Dossier> {
  const [daily5y, bench, issuer, headlines, chain] = await Promise.all([
    settle(getDaily(symbol, "5y")),
    opts.benchmark ? Promise.resolve({ ok: true as const, value: opts.benchmark }) : settle(getDaily("SPY", "5y").then((d) => d.bars)),
    settle(issuerReading(symbol, opts.secContact)),
    settle(news(symbol, 6)),
    opts.withOptions ? settle(getChain(symbol)) : Promise.resolve({ ok: false as const, unfilled: "options disabled by policy" }),
  ]);
  const bars = daily5y.ok ? daily5y.value.bars : [];
  const benchBars = bench.ok ? bench.value : undefined;
  const signal = bars.length ? computeSignal(symbol, bars.slice(-300), benchBars?.slice(-300)) : null;
  const bt: Reading<BacktestResult | null> = bars.length ? { ok: true, value: backtest(bars, benchBars, { step: 5 }) } : { ok: false, unfilled: daily5y.ok ? "no history" : daily5y.unfilled };
  const sizing =
    signal?.atr && opts.equity
      ? sizePosition({
          equity: opts.equity,
          price: signal.price,
          atr: signal.atr,
          riskPerTradePct: opts.policy.riskPerTradePct,
          maxPositionPct: opts.policy.maxPositionPct,
          stopAtr: opts.policy.stopAtr,
          targetAtr: opts.policy.targetAtr,
          fractional: opts.policy.allowFractional || /-USD$/.test(symbol),
          unit: /-USD$/.test(symbol) ? 1e8 : 1e6,
        })
      : null;

  let options: Dossier["options"];
  if (chain.ok) {
    const exp = chain.value.expirations.find((e) => daysToExpiry(e) >= opts.policy.minDte) ?? null;
    options = {
      ok: true,
      value: exp
        ? { expiration: exp, dte: daysToExpiry(exp), atmIv: atmIv(chain.value, exp), expectedMove: expectedMove(chain.value, exp), asOf: chain.value.asOf }
        : null,
    };
  } else options = { ok: false, unfilled: chain.unfilled };

  return {
    symbol,
    builtAt: Date.now(),
    quote: daily5y.ok ? { ok: true, value: daily5y.value.quote } : { ok: false, unfilled: daily5y.unfilled },
    bars,
    signal,
    backtest: bt,
    sizing,
    advDollars: bars.length ? advDollars(bars, 20) : null,
    issuer,
    news: headlines,
    options,
  };
}

/** The compact form sent to the analyst (no raw bars). */
export function forAnalyst(d: Dossier) {
  const r = <T,>(x: Reading<T>, f: (v: T) => unknown) => (x.ok ? f(x.value) : { unfilled: x.unfilled });
  const s = d.signal;
  return {
    symbol: d.symbol,
    quote: r(d.quote, (q) => ({ price: q.price, name: q.name, exchange: q.exchange, asOf: new Date(q.asOf).toISOString(), source: q.source, week52: [q.fiftyTwoWeekLow, q.fiftyTwoWeekHigh] })),
    quant: s
      ? {
          composite: s.composite,
          stance: s.stance,
          factors: s.factors.map((f) => ({ factor: f.label, reading: f.display, score: f.score == null ? null : Number(f.score.toFixed(2)) })),
          atr14: s.atr,
          realizedVol20: s.vol20,
          drawdown1y: s.drawdown1y,
          betaVsSpy: s.beta,
        }
      : { unfilled: "no price history" },
    backtest: r(d.backtest, (b) =>
      b
        ? {
            window: `${new Date(b.from).toISOString().slice(0, 10)} → ${new Date(b.to).toISOString().slice(0, 10)}`,
            strategyCAGR: b.cagr,
            buyHoldCAGR: b.buyHoldCagr,
            sharpe: b.sharpe,
            maxDrawdown: b.maxDrawdown,
            exposure: b.exposure,
            trades: b.trades,
            hitRate: b.hitRate,
          }
        : { unfilled: "under 1.2 years of history" },
    ),
    liquidity: { avgDailyDollarVolume20d: d.advDollars },
    deskSizing: d.sizing,
    issuer: r(d.issuer, (i) => ({ name: i.name, dilutionYoY: i.dilutionYoY, cash: i.cash, operatingCashFlowTTM: i.operatingCashFlowTTM, runwayYears: i.runwayYears, netIncomeTTM: i.netIncomeTTM })),
    headlines: r(d.news, (n) => n.map((x) => ({ title: x.title, publisher: x.publisher, date: new Date(x.publishedAt).toISOString().slice(0, 10), url: x.url }))),
    options: r(d.options, (o) => o),
  };
}
