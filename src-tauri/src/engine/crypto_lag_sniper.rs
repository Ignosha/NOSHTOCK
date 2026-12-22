//! The last minutes of Kalshi's 15-minute and hourly crypto contracts, priced
//! from live exchange prices. They settle on the average of the final 60
//! seconds of a CF Benchmarks index, which exchange prices only approximate, so
//! the odds allow for that gap and trading stops when the averaging begins.

use super::{engine, regime, ws_state::{now_ms, Live, COINBASE, KRAKEN}};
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

/// Contracts in their last minutes, with everything needed to judge them.
#[derive(Default)]
pub struct Armed {
    pub contracts: Vec<(Market, &'static str)>,
    pub at: i64,
    pub trust: f64,
    pub hurdle: f64,
}

pub struct Shot {
    pub market: Market,
    pub yes: bool,
    pub p_raw: f64,
    pub p: f64,
    pub ask: f64,
    pub secs: i64,
}

/// Judge every armed contract against prices already in memory. No waiting, no disk.
pub fn look(a: &Armed, l: &Live, at_ms: i64) -> Vec<Shot> {
    let mut out = vec![];
    for (m, coin) in &a.contracts {
        let secs = m.close - at_ms / 1000;
        if !(60..180).contains(&secs) {
            continue;
        }
        let mut m = m.clone();
        if let Some((bid, bs, ask, az)) = l.kalshi_quote(&m.ticker) {
            (m.yes_bid, m.bid_size, m.yes_ask, m.ask_size) = (Some(bid), bs, Some(ask), az);
        } else if at_ms - a.at > 1_500 {
            continue; // the last read is too old to trade on
        }
        let Some((spot, variance)) = reading(l, coin, at_ms) else { continue };
        let Some(raw) = yes_chance(&m, spot, variance, secs) else { continue };
        if let Some((yes, p, ask)) = choose(&m, gate::calibrate(raw, a.trust), a.hurdle) {
            out.push(Shot { market: m, yes, p_raw: if yes { raw } else { 1.0 - raw }, p, ask, secs });
        }
    }
    out
}

fn reading(l: &Live, coin: &str, at_ms: i64) -> Option<(f64, f64)> {
    if l.silent(false, at_ms).is_some() {
        return None;
    }
    let (a, b) = (l.price(COINBASE, coin)?, l.price(KRAKEN, coin)?);
    if (a / b - 1.0).abs() > 0.0005 {
        return None; // the exchanges disagree
    }
    let bars = l.bars.get(coin).filter(|x| x.len() >= 30)?;
    let last: Vec<_> = bars.iter().rev().take(30).copied().collect();
    if at_ms / 1000 - last[0][0] as i64 > 180 {
        return None;
    }
    Some((a, (regime::gk_variance(&last)? / 60.0).max(1e-9)))
}

pub async fn take(d: &Desk<'_>, s: &Shot, r: &mut Report) -> Result<String, String> {
    let Shot { market: m, yes, p_raw, p, ask, .. } = s;
    let (yes, p_raw, p, ask) = (*yes, *p_raw, *p, *ask);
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

/// Read the contracts about to close and hand them to the hot path.
async fn arm(db: &Path) -> Result<usize, String> {
    let desk = engine().desk(db);
    let warm = async {
        if let Some(d) = desk.as_ref().filter(|d| d.live) {
            let _ = events::funds(d, &[]).await;
        }
    };
    // Every series, and the cash to pay with, in one round trip.
    let (books, _) = tokio::join!(futures_util::future::join_all(SERIES.iter().map(|(s, _)| kalshi::open_markets_now(s))), warm);
    let mut contracts = vec![];
    for ((_, coin), ms) in SERIES.iter().zip(books) {
        contracts.extend(ms.unwrap_or_default().into_iter().filter(|m| (60..185).contains(&(m.close - now()))).map(|m| (m, *coin)));
    }
    let n = contracts.len();
    if engine().keys().is_some() {
        engine().live_mut().watch.extend(contracts.iter().map(|c| c.0.ticker.clone()));
    }
    super::hot_path::arm(Armed { contracts, at: now_ms(), trust: events::lag_trust(db)?, hurdle: events::hurdle(db) });
    Ok(n)
}

pub async fn run(db: PathBuf) {
    loop {
        // Every one of these closes on a quarter hour.
        let left = 900 - now().rem_euclid(900);
        if !(60..180).contains(&left) {
            super::hot_path::arm(Armed::default());
            engine().note("lag", format!("next window in {}s", (left - 180).rem_euclid(900)));
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        match arm(&db).await {
            Ok(n) => engine().note("lag", format!("watching {n} contracts, {left}s left")),
            Err(e) => engine().note("lag", e),
        }
        tokio::time::sleep(Duration::from_millis(1_000)).await;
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
    fn judges_from_memory_and_refuses_stale_prices() {
        let mut l = Live::default();
        let at = 1_000_000_000;
        l.alive(COINBASE, at);
        l.alive(KRAKEN, at);
        for v in [COINBASE, KRAKEN] {
            l.tick(v, "BTC", at, 100.5);
        }
        for i in 0..40 {
            l.trade("BTC", at - (39 - i) * 60_000, 100.5 + 0.02 * (i % 2) as f64, 1.0);
        }
        let m = Market { ticker: "KXBTC15M-X".into(), event: "E".into(), title: String::new(), yes_bid: Some(0.6), yes_ask: Some(0.7), kind: "greater_or_equal".into(), floor: Some(100.0), cap: None, status: "active".into(), result: String::new(), bid_size: 5.0, ask_size: 5.0, close: at / 1000 + 120 };
        let mut a = Armed { contracts: vec![(m, "BTC")], at, trust: 1.0, hurdle: 0.0 };
        let shots = look(&a, &l, at);
        assert!(shots.len() == 1 && shots[0].yes && shots[0].p > 0.95);
        a.at = at - 2_000;
        assert!(look(&a, &l, at).is_empty());
        a.at = at + 6_000;
        assert!(look(&a, &l, at + 6_000).is_empty()); // feeds gone quiet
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
