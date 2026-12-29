//! A track record that someone else can check: every closed bet and futures
//! trade, the numbers prop firms ask for, and the ledger's fingerprint.

use crate::{db, engine::futures, feeds::now, ledger};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Trade {
    pub closed: i64,
    pub what: String,
    pub pnl: f64,
}
#[derive(Serialize, Default, Debug)]
pub struct Summary {
    pub trades: usize,
    pub days: i64,
    pub net: f64,
    pub win_rate: Option<f64>,
    pub average: Option<f64>,
    /// Money won for each dollar lost.
    pub profit_factor: Option<f64>,
    /// Largest fall from a high point, in dollars.
    pub drawdown: f64,
}
#[derive(Serialize)]
pub struct Record {
    pub live: bool,
    pub summary: Summary,
    pub list: Vec<Trade>,
    pub slippage_robinhood: Option<f64>,
    pub slippage_kalshi: Option<f64>,
    pub ledger_records: usize,
    pub ledger_head: String,
    pub ledger_ok: bool,
    pub made: i64,
}

pub fn summarise(list: &[Trade], at: i64) -> Summary {
    if list.is_empty() {
        return Summary::default();
    }
    let (mut sum, mut high, mut drawdown) = (0.0f64, 0.0f64, 0.0f64);
    for t in list {
        sum += t.pnl;
        high = high.max(sum);
        drawdown = drawdown.max(high - sum);
    }
    let won: f64 = list.iter().map(|t| t.pnl.max(0.0)).sum();
    let lost: f64 = list.iter().map(|t| (-t.pnl).max(0.0)).sum();
    let n = list.len() as f64;
    Summary { trades: list.len(), days: (at - list[0].closed) / 86_400 + 1, net: sum, win_rate: Some(list.iter().filter(|t| t.pnl > 0.0).count() as f64 / n), average: Some(sum / n), profit_factor: (lost > 0.0).then(|| won / lost), drawdown }
}

pub fn build(path: &Path, live: bool) -> Result<Record, String> {
    let c = db::open(path)?;
    let mut list: Vec<Trade> = db::bets(&c)?.into_iter().filter(|b| b.live == live && b.filled > 0).filter_map(|b| Some(Trade { closed: b.resolved_at?, what: format!("{} {} {}×{} at {:.2}", b.kind, if b.yes { "YES" } else { "NO" }, b.filled, b.ticker, b.price), pnl: b.pnl? })).collect();
    list.extend(futures::all(&c)?.into_iter().filter(|p| p.live == live).filter_map(|p| Some(Trade { closed: p.closed?, what: format!("futures {} {}×{} at {:.4}", if p.long { "LONG" } else { "SHORT" }, p.contracts, p.ticker, p.entry), pnl: p.pnl? })));
    list.sort_by_key(|t| t.closed);
    let records = ledger::read_records(&path.with_file_name("ledger.jsonl"))?;
    let mut prev = ledger::GENESIS.to_string();
    let mut ok = true;
    for (i, r) in records.iter().enumerate() {
        ok &= r.seq == i as u64 && r.prev == prev && ledger::link_hash(r.seq, r.ts, &r.prev, &r.payload) == r.hash;
        prev = r.hash.clone();
    }
    Ok(Record { live, summary: summarise(&list, now()), list, slippage_robinhood: db::slippage(&c, "robinhood"), slippage_kalshi: db::slippage(&c, "kalshi"), ledger_records: records.len(), ledger_head: prev, ledger_ok: ok, made: now() })
}

pub fn date(at: i64) -> String {
    // Civil date from days since 1970.
    let z = at.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    format!("{}-{m:02}-{d:02}", yoe + era * 400 + i64::from(m <= 2))
}

/// A page that opens in any browser and prints cleanly.
pub fn html(r: &Record) -> String {
    let safe = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;");
    let pct = |x: Option<f64>| x.map_or("not yet".into(), |x| format!("{:.0}%", x * 100.0));
    let s = &r.summary;
    let rows: String = r.list.iter().rev().map(|t| format!("<tr><td>{}</td><td>{}</td><td>{:+.2}</td></tr>", date(t.closed), safe(&t.what), t.pnl)).collect();
    format!("<!doctype html><meta charset=utf-8><title>NOSHTOCK track record</title><style>body{{font:15px system-ui;max-width:820px;margin:40px auto;padding:0 20px;color:#111}}table{{width:100%;border-collapse:collapse}}td,th{{text-align:left;padding:6px;border-bottom:1px solid #ddd}}td:last-child{{text-align:right}}code{{word-break:break-all}}</style>\
<h1>NOSHTOCK track record</h1><p>{} trades on Kalshi contracts and futures, made {}. Robinhood trades are in the ledger but not in these totals.</p>\
<table><tr><td>Closed trades</td><td>{} over {} days</td></tr><tr><td>Net result</td><td>${:.2}</td></tr><tr><td>Winning trades</td><td>{}</td></tr><tr><td>Average trade</td><td>{}</td></tr><tr><td>Won for each $1 lost</td><td>{}</td></tr><tr><td>Largest fall from a high</td><td>${:.2}</td></tr></table>\
<h2>How to check it</h2><p>Each decision is chained to the one before by SHA-256. The chain has {} records and is {}. Its last fingerprint is <code>{}</code>. The full ledger can be exported and recomputed. The chain shows the records were not edited afterwards; compare them with the exchange's own statements to confirm the fills.</p><h2>Trades</h2><table>{rows}</table>",
        if r.live { "Real-money" } else { "PAPER (simulated)" }, date(r.made), s.trades, s.days, s.net, pct(s.win_rate), s.average.map_or("not yet".into(), |x| format!("${x:.2}")), s.profit_factor.map_or("not yet".into(), |x| format!("${x:.2}")), s.drawdown, r.ledger_records, if r.ledger_ok { "unbroken" } else { "BROKEN" }, r.ledger_head)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_up_honestly() {
        let t = |closed, pnl| Trade { closed, what: "x <b>".into(), pnl };
        let s = summarise(&[t(0, 2.0), t(86_400, -3.0), t(172_800, 1.0)], 172_800);
        assert_eq!((s.trades, s.days, s.net, s.drawdown), (3, 3, 0.0, 3.0));
        assert_eq!((s.win_rate.map(|x| (x * 3.0).round()), s.profit_factor), (Some(2.0), Some(1.0)));
        assert_eq!(summarise(&[], 5).win_rate, None);
        assert_eq!((date(0), date(1_797_977_700)), ("1970-01-01".into(), "2026-12-22".into()));
        let r = Record { live: false, summary: s, list: vec![t(0, 2.0)], slippage_robinhood: None, slippage_kalshi: None, ledger_records: 0, ledger_head: "h".into(), ledger_ok: true, made: 0 };
        assert!(html(&r).contains("PAPER (simulated)") && !html(&r).contains("x <b>"));
    }
}
