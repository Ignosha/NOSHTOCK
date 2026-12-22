//! The last minutes of Kalshi's 15-minute and hourly crypto contracts, priced
//! from live exchange prices. They settle on the average of the final 60
//! seconds of a CF Benchmarks index, which exchange prices only approximate, so
//! the odds allow for that gap and trading stops when the averaging begins.

use super::{engine, regime, ws_state::{COINBASE, KRAKEN}};
use crate::events::{self, Desk, Order, Report};
use crate::feeds::{kalshi, kalshi::Market, now};
use crate::gate;
use std::path::{Path, PathBuf};
use std::time::Duration;

const SERIES: [(&str, &str); 6] = [("KXBTC15M", "BTC"), ("KXETH15M", "ETH"), ("KXSOL15M", "SOL"), ("KXXRP15M", "XRP"), ("KXBTCD", "BTC"), ("KXETHD", "ETH")];
const MIN_P: f64 = 0.88;
const MAX_ASK: f64 = 0.75;
/// Typical gap between one exchange and the index: 3 basis points.
const INDEX_GAP: f64 = 3e-4;

/// Chance that the final-minute average ends above the strike. The average of
/// the last 60 seconds varies like a price 40 seconds before the end.
pub fn above(spot: f64, strike: f64, variance_per_sec: f64, secs: i64) -> Option<f64> {
    if !(spot > 0.0 && strike > 0.0 && variance_per_sec > 0.0) || secs < 60 {
        return None;
    }
    let sd = (variance_per_sec * (secs - 40) as f64 + INDEX_GAP * INDEX_GAP).sqrt();
    Some(gate::normal_cdf((spot / strike).ln() / sd))
}

pub fn yes_chance(m: &Market, spot: f64, variance: f64, secs: i64) -> Option<f64> {
    let p = |k: Option<f64>| above(spot, k?, variance, secs);
    match m.kind.as_str() {
        "greater" | "greater_or_equal" => p(m.floor),
        "less" | "less_or_equal" => p(m.cap).map(|x| 1.0 - x),
        "between" => Some((p(m.floor)? - p(m.cap)?).max(0.0)),
        _ => None,
    }
}

/// The side worth taking: (yes, chance, ask).
pub fn choose(m: &Market, p_yes: f64, hurdle: f64) -> Option<(bool, f64, f64)> {
    [(true, p_yes, m.yes_ask, m.ask_size), (false, 1.0 - p_yes, m.yes_bid.map(|b| 1.0 - b), m.bid_size)].into_iter().find_map(|(yes, p, ask, size)| {
        let a = ask?;
        (p >= MIN_P && a <= MAX_ASK && size >= 1.0 && p - a - gate::taker_fee(a, 1, 1.0) - hurdle >= 0.10).then_some((yes, p, a))
    })
}

fn reading(coin: &str) -> Option<(f64, f64)> {
    let l = engine().live();
    let (a, b) = (l.price(COINBASE, coin)?, l.price(KRAKEN, coin)?);
    if (a / b - 1.0).abs() > 0.0005 {
        return None; // the exchanges disagree
    }
    let bars = l.bars.get(coin).filter(|x| x.len() >= 30)?;
    let last: Vec<_> = bars.iter().rev().take(30).copied().collect();
    if now() - last[0][0] as i64 > 180 {
        return None;
    }
    Some((a, (regime::gk_variance(&last)? / 60.0).max(1e-9)))
}

async fn take(d: &Desk<'_>, m: &Market, yes: bool, p_raw: f64, p: f64, ask: f64, r: &mut Report) -> Result<String, String> {
    let bets = events::all(d.db)?;
    let (cash, total) = events::funds(d, &bets).await?;
    if let Some(why) = events::refuse(&bets, m, "lag", d.live, &d.held, total, now()) {
        return Ok(why);
    }
    let stake = gate::stake(p, ask, total).ok_or("the account is too small")?;
    let room = if yes { m.ask_size } else { m.bid_size };
    let n = (stake / ask).floor().min(room).max(1.0) as u32;
    if f64::from(n) * ask > cash {
        return Ok(format!("needs ${:.2}, ${cash:.2} available", f64::from(n) * ask));
    }
    let b = events::submit(d, m, Order { kind: "lag", yes, price: ask, contracts: n, p_raw, p_used: p, source: "Live exchange price against the strike", take: Some(false) }, r).await?;
    Ok(format!("{} {}×: {}", if d.live { "live" } else { "paper" }, b.contracts, b.state))
}

async fn scan(db: &Path) -> Result<usize, String> {
    let trust = events::lag_trust(db)?;
    let hurdle = events::hurdle(db);
    let mut seen = 0;
    for (series, coin) in SERIES {
        let Some((spot, variance)) = reading(coin) else { continue };
        let Ok(ms) = kalshi::open_markets(db, series).await else { continue };
        for m in ms {
            let secs = m.close - now();
            if !(60..180).contains(&secs) {
                continue;
            }
            seen += 1;
            let Some(raw) = yes_chance(&m, spot, variance, secs) else { continue };
            let Some((yes, p, ask)) = choose(&m, gate::calibrate(raw, trust), hurdle) else { continue };
            let status = match engine().desk(db) {
                None => "seen; trading is off".into(),
                Some(d) => {
                    let _one = events::LOCK.lock().await;
                    let mut r = Report::default();
                    let s = take(&d, &m, yes, if yes { raw } else { 1.0 - raw }, p, ask, &mut r).await.unwrap_or_else(|e| e);
                    super::record(r);
                    s
                }
            };
            engine().opp("Crypto lag", format!("{} {}", events::side(yes), m.ticker), format!("{:.0}¢, estimated at {:.0}%, {secs}s left", ask * 100.0, p * 100.0), status);
        }
    }
    Ok(seen)
}

pub async fn run(db: PathBuf) {
    loop {
        // Every one of these closes on a quarter hour.
        let left = 900 - now().rem_euclid(900);
        if !(60..180).contains(&left) {
            engine().note("lag", format!("next window in {}s", (left - 180).rem_euclid(900)));
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        match scan(&db).await {
            Ok(n) => engine().note("lag", format!("watching {n} contracts, {left}s left")),
            Err(e) => engine().note("lag", e),
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn odds_follow_distance_and_time() {
        let v = 4e-9;
        assert!((above(100.0, 100.0, v, 120).unwrap() - 0.5).abs() < 1e-6);
        let near = above(100.1, 100.0, v, 170).unwrap();
        let late = above(100.1, 100.0, v, 70).unwrap();
        assert!(near > 0.8 && late > near && late < 1.0);
        assert!(above(100.1, 100.0, v, 59).is_none());
        assert!(above(0.0, 100.0, v, 120).is_none());
    }

    #[test]
    fn takes_only_clear_mispricings() {
        let m = |bid, ask| Market { ticker: "KXBTC15M-X".into(), event: "E".into(), title: String::new(), yes_bid: Some(bid), yes_ask: Some(ask), kind: "greater_or_equal".into(), floor: Some(100.0), cap: None, status: "active".into(), result: String::new(), bid_size: 5.0, ask_size: 5.0, close: 0 };
        assert_eq!(choose(&m(0.60, 0.70), 0.92, 0.0), Some((true, 0.92, 0.70)));
        assert_eq!(choose(&m(0.60, 0.70), 0.86, 0.0), None);
        assert_eq!(choose(&m(0.70, 0.78), 0.95, 0.0), None);
        assert_eq!(choose(&m(0.60, 0.70), 0.92, 0.12), None);
        let (yes, _, ask) = choose(&m(0.35, 0.40), 0.05, 0.0).unwrap();
        assert!(!yes && (ask - 0.65).abs() < 1e-9);
    }
}
