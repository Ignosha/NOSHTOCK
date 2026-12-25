//! Three more ways to trade at Kalshi, on paper only:
//!
//! `poly`: buy where Kalshi asks less than Polymarket's price for the same quarter hour.
//! `post`: offer to buy the favorite at the best bid instead of paying the ask.
//! `news`: buy near-certain answers on inflation and gas prices the evening before.
//!
//! The first two lost money on past trades, and the third has too few to be sure. They run here on live prices so that they
//! can prove those tests wrong, and nothing in this file can send a real order.

use super::{engine, hot_path, ws_state::now_ms, crypto_lag_sniper::Watched};
use crate::events::{self, Order, Report};
use crate::feeds::{kalshi, kalshi::Market, now, polymarket};
use crate::gate;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Compared once, about two minutes in, when the two prices were closest to useful.
const POLY: std::ops::Range<i64> = 740..800;
const POLY_EDGE: f64 = 0.05;
/// Offers go out with about ten minutes left and are pulled before the averaging starts.
const POST: std::ops::Range<i64> = 560..620;
const POST_UNTIL: i64 = 90;

/// The side Kalshi sells for clearly less than Polymarket thinks it is worth: (yes, ask).
pub fn cheaper(m: &Market, up: f64) -> Option<(bool, f64, f64)> {
    [(true, up, m.yes_ask, m.ask_size), (false, 1.0 - up, m.yes_bid.map(|b| 1.0 - b), m.bid_size)]
        .into_iter()
        .find_map(|(yes, p, ask, size)| ask.filter(|a| (0.05..=0.95).contains(a) && size >= 1.0 && p - a - gate::taker_fee(*a, 1, 1.0) >= POLY_EDGE).map(|a| (yes, p, a)))
}

/// The favorite and the price to offer for it: (yes, bid).
pub fn offer(m: &Market) -> Option<(bool, f64)> {
    let (bid, ask) = (m.yes_bid?, m.yes_ask?);
    if ask - bid > 0.03 {
        return None; // nobody agrees on a price yet
    }
    [(true, bid), (false, 1.0 - ask)].into_iter().find(|(_, b)| (0.60..=0.92).contains(b))
}

/// What that side costs now. An offer counts as taken only when sellers come down
/// to it, since everyone who offered the same price earlier is served first.
pub fn asks(m: &Market, yes: bool) -> Option<f64> {
    if yes { m.yes_ask } else { m.yes_bid.map(|b| 1.0 - b) }
}

fn quoted(w: &Watched) -> Option<Market> {
    let mut m = w.market.clone();
    if let Some((bid, bs, ask, az)) = engine().live().kalshi_quote(&m.ticker) {
        (m.yes_bid, m.bid_size, m.yes_ask, m.ask_size) = (Some(bid), bs, Some(ask), az);
    } else if now_ms() - w.read_ms > 1_500 {
        return None;
    }
    Some(m)
}

async fn record(db: &Path, m: &Market, kind: &str, yes: bool, p: f64, price: f64, posted: bool, source: &str) -> Result<String, String> {
    let Some(d) = engine().desk(db) else { return Ok("trading is off".into()) };
    let _one = events::LOCK.lock().await;
    let d = d.paper();
    let bets = events::all(d.db)?;
    let (_, total) = events::funds(&d, &bets).await?;
    if let Some(why) = events::refuse(&bets, m, kind, false, &d.held, total, now()) {
        return Ok(why);
    }
    let mut r = Report::default();
    let done = events::on_paper(&d, m, Order { kind, yes, price, contracts: (1.0 / price).floor().max(1.0) as u32, p_raw: p, p_used: p, source, take: Some(false) }, posted, &mut r).await;
    super::record(r);
    done.map(|b| format!("paper {}×: {}", b.contracts, b.state))
}

async fn compare(db: &Path, w: &Watched, token: &str) -> Result<String, String> {
    let up = polymarket::middle(token).await?;
    let Some((yes, p, ask)) = quoted(w).and_then(|m| cheaper(&m, up)) else { return Ok(format!("{} agree", w.coin)) };
    tokio::time::sleep(Duration::from_secs(1)).await;
    let m = quoted(w).ok_or("Kalshi's price is too old")?;
    match cheaper(&m, up) {
        Some((y, _, a)) if y == yes && a <= ask + 1e-9 => {
            let done = record(db, &m, "poly", yes, p, a, false, &format!("Polymarket at {:.0}¢; {}", p * 100.0, crate::grades::CHECKED)).await?;
            engine().opp("Paper poly", format!("{} {}", events::side(yes), m.ticker), format!("{:.0}¢ here, {:.0}¢ at Polymarket", a * 100.0, p * 100.0), done.clone());
            Ok(done)
        }
        _ => Ok("price was gone after 1s".into()),
    }
}

pub async fn run(db: PathBuf) {
    let (mut close, mut tokens, mut asked, mut offers, mut done) = (0, HashMap::<&'static str, String>::new(), 0, HashMap::<String, (bool, f64)>::new(), Vec::<String>::new());
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let left = 900 - now().rem_euclid(900);
        if close != now() + left {
            close = now() + left;
            tokens.clear();
            offers.clear();
            done.clear();
        }
        if !engine().running() {
            continue;
        }
        let quarter = |w: &Watched| w.market.close == close && w.market.ticker.split('-').next().is_some_and(|s| s.ends_with("15M"));
        let watched: Vec<Watched> = hot_path::armed().into_iter().filter(quarter).collect();
        if POLY.contains(&left) && now() - asked >= 8 {
            asked = now();
            for w in &watched {
                if !tokens.contains_key(w.coin) {
                    match polymarket::up_token(w.coin, close - 900).await {
                        Ok(t) => { tokens.insert(w.coin, t); }
                        Err(e) => { engine().note("poly", e); continue; }
                    }
                }
                let said = compare(&db, w, &tokens[w.coin]).await.unwrap_or_else(|e| e);
                engine().note("poly", said);
            }
        }
        for w in &watched {
            let Some(m) = quoted(w) else { continue };
            let id = m.ticker.clone();
            if POST.contains(&left) && !offers.contains_key(&id) && !done.contains(&id) {
                if let Some(o) = offer(&m) {
                    engine().note("post", format!("offering {:.0}¢ for {} {id}", o.1 * 100.0, events::side(o.0)));
                    offers.insert(id.clone(), o);
                }
            }
            let Some((yes, price)) = offers.get(&id).copied() else { continue };
            if left < POST_UNTIL {
                offers.remove(&id);
                done.push(id);
            } else if asks(&m, yes).is_some_and(|a| a <= price + 1e-9) {
                offers.remove(&id);
                done.push(id);
                let said = record(&db, &m, "post", yes, price, price, true, "Offer taken when sellers came down to it").await.unwrap_or_else(|e| e);
                engine().opp("Paper offer", format!("{} {}", events::side(yes), m.ticker), format!("bought at {:.0}¢", price * 100.0), said);
            }
        }
    }
}

/// Inflation and gas reports. In the past, answers priced at 93 to 98 cents the evening
/// before won 290 of 296, about 2% a bet. Jobs reports did the opposite, so they are left out.
const REPORTS: [&str; 7] = ["KXCPI", "KXCPICORE", "KXCPIYOY", "KXCPICOREYOY", "KXPCECORE", "KXAAAGASW", "KXAAAGASM"];
/// Hours before the contract closes.
const EVENING: std::ops::Range<i64> = 12 * 3600..15 * 3600;

/// The near-certain side: (yes, ask).
pub fn near_certain(m: &Market) -> Option<(bool, f64)> {
    [(true, m.ask_size), (false, m.bid_size)].into_iter().find_map(|(yes, size)| asks(m, yes).filter(|a| (0.93..0.98).contains(a) && size >= 1.0).map(|a| (yes, a)))
}

pub async fn news(db: PathBuf) {
    loop {
        if engine().running() {
            let mut next: Option<i64> = None;
            for series in REPORTS {
                let ms = match kalshi::open_markets(&db, series).await {
                    Ok(ms) => ms,
                    Err(e) => { engine().note("news", e); continue; }
                };
                for m in ms {
                    let left = m.close - now();
                    if left >= EVENING.end {
                        next = Some(next.map_or(left, |n| n.min(left)));
                    }
                    if !EVENING.contains(&left) {
                        continue;
                    }
                    let Some((yes, price)) = near_certain(&m) else { continue };
                    let said = record(&db, &m, "news", yes, price, price, false, "Near-certain the evening before a report").await.unwrap_or_else(|e| e);
                    engine().opp("Paper news", format!("{} {}", events::side(yes), m.title), format!("{:.0}¢ the evening before", price * 100.0), said);
                }
            }
            if let Some(n) = next {
                engine().note("news", format!("next inflation or gas report closes in {} hours", n / 3600));
            }
        }
        tokio::time::sleep(Duration::from_secs(600)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(bid: f64, ask: f64) -> Market {
        Market { ticker: "KXBTC15M-X".into(), event: "E".into(), title: String::new(), yes_bid: Some(bid), yes_ask: Some(ask), kind: "greater_or_equal".into(), floor: Some(100.0), cap: None, status: "active".into(), result: String::new(), bid_size: 50.0, ask_size: 50.0, close: 0, shard: 2 }
    }

    #[test]
    fn compares_after_fees_on_either_side() {
        assert_eq!(cheaper(&m(0.49, 0.50), 0.60).map(|x| (x.0, x.2)), Some((true, 0.50)));
        assert!(cheaper(&m(0.49, 0.50), 0.55).is_none()); // the fee takes it below five cents
        let no = cheaper(&m(0.60, 0.61), 0.48).unwrap();
        assert!(!no.0 && (no.1 - 0.52).abs() < 1e-9 && (no.2 - 0.40).abs() < 1e-9);
        assert!(cheaper(&Market { ask_size: 0.0, ..m(0.49, 0.50) }, 0.70).is_none());
        assert!(cheaper(&m(0.01, 0.02), 0.90).is_none());
    }

    #[test]
    fn takes_only_the_near_certain_side() {
        assert_eq!(near_certain(&m(0.94, 0.95)), Some((true, 0.95)));
        let (yes, a) = near_certain(&m(0.05, 0.08)).unwrap();
        assert!(!yes && (a - 0.95).abs() < 1e-9);
        assert!(near_certain(&m(0.985, 0.99)).is_none() && near_certain(&m(0.50, 0.52)).is_none());
    }

    #[test]
    fn offers_for_the_favorite_and_fills_only_when_sellers_come_down() {
        assert_eq!(offer(&m(0.80, 0.81)), Some((true, 0.80)));
        let (yes, bid) = offer(&m(0.20, 0.22)).unwrap();
        assert!(!yes && (bid - 0.78).abs() < 1e-9);
        assert!(offer(&m(0.50, 0.51)).is_none() && offer(&m(0.70, 0.80)).is_none() && offer(&m(0.95, 0.96)).is_none());
        assert!(asks(&m(0.80, 0.81), true).unwrap() > 0.80);
        assert!((asks(&m(0.22, 0.23), false).unwrap() - 0.78).abs() < 1e-9);
    }
}
