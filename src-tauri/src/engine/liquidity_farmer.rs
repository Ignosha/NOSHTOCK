//! Kalshi's Liquidity Incentive Program pays for resting orders. Once a second
//! each side of the book is scored: orders count until the side reaches the
//! target size, the reference price is where depth reaches a fifth of it, and
//! each cent below the reference is discounted. Both sides must reach the
//! target. An order that fills is a real bet, so the most it can lose is capped.

use super::{engine, ws_state::now_ms};
use crate::events::{self, Desk, Order, Report};
use crate::feeds::{kalshi, now, shock_watcher::NOAA};
use crate::gate;
use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default)]
pub struct Farm {
    pub ticker: String,
    pub target: f64,
    pub reward: f64,
    pub side: String,
    pub price: f64,
    pub contracts: u32,
    /// Our part of that side's score if we rest this order.
    pub share: f64,
    pub status: String,
}

/// Our share of one side's score with our order at the back of its price level.
pub fn share(bids: &[(f64, f64)], target: f64, discount: f64, ours: (f64, f64)) -> f64 {
    let mut levels: Vec<(f64, f64, bool)> = bids.iter().map(|b| (b.0, b.1, false)).collect();
    let at = levels.iter().position(|l| l.0 < ours.0 - 1e-9).unwrap_or(levels.len());
    levels.insert(at, (ours.0, ours.1, true));
    let (mut depth, mut reference, mut mine, mut total) = (0.0, None, 0.0, 0.0);
    for (price, size, us) in levels {
        if depth >= target {
            break;
        }
        depth += size;
        if reference.is_none() && depth >= target / 5.0 {
            reference = Some(price);
        }
        let below = ((reference.unwrap_or(price) - price) * 100.0).round().max(0.0);
        let score = size * discount.powf(below);
        total += score;
        if us {
            mine = score;
        }
    }
    if depth >= target && total > 0.0 { mine / total } else { 0.0 }
}

/// Best cheap order for one book: (yes, price, contracts, share).
pub fn plan(book: &[Vec<(f64, f64)>; 2], target: f64, discount: f64, budget: f64) -> Option<(bool, f64, u32, f64)> {
    let mut best: Option<(bool, f64, u32, f64)> = None;
    for (i, yes) in [(0, true), (1, false)] {
        let (ours, other) = (&book[i], &book[1 - i]);
        if other.iter().map(|x| x.1).sum::<f64>() < target {
            continue;
        }
        let ask = 1.0 - other.first()?.0;
        let top = ours.first().map_or(0.0, |x| x.0);
        for price in [top, top + 0.01] {
            let price = (price * 100.0).round() / 100.0;
            if !(0.01..=0.05).contains(&price) || price >= ask - 1e-9 {
                continue;
            }
            let n = (budget / price + 1e-9).floor();
            let s = share(ours, target, discount, (price, n));
            if s > 0.0 && best.map_or(true, |b| s > b.3) {
                best = Some((yes, price, n as u32, s));
            }
        }
    }
    best
}

fn is_weather(t: &str) -> bool {
    ["HIGH", "LOW", "RAIN", "SNOW", "TEMP"].iter().any(|w| t.split('-').next().unwrap_or("").contains(w))
}

pub async fn pass(d: Option<&Desk<'_>>, db: &std::path::Path, r: &mut Report) -> Result<(), String> {
    let mut programs = kalshi::programs(db).await?;
    programs.retain(|p| p.end - now() > 1800);
    programs.sort_by(|a, b| (is_weather(&b.ticker), b.reward / b.target).partial_cmp(&(is_weather(&a.ticker), a.reward / a.target)).unwrap_or(std::cmp::Ordering::Equal));
    let budget = match d {
        Some(d) => {
            let (cash, total) = events::funds(d, &events::all(db)?).await?;
            gate::max_trade(total).ok_or("the account is too small")?.min(cash)
        }
        None => 1.5,
    };
    let mut farms = vec![];
    // Books are read one by one, so first find the contracts that are cheap on either side.
    let mut cheap = std::collections::HashSet::new();
    for batch in programs[..programs.len().min(600)].chunks(100) {
        let list: Vec<&str> = batch.iter().map(|p| p.ticker.as_str()).collect();
        let Ok((ms, _)) = kalshi::page(db, &format!("limit=1000&tickers={}", list.join(","))).await else { continue };
        let low = |x: Option<f64>| x.is_some_and(|x| (0.005..=0.05).contains(&x));
        cheap.extend(ms.into_iter().filter(|m| m.close - now() > 1800 && (low(m.yes_bid) || low(m.yes_ask.map(|a| 1.0 - a)))).map(|m| m.ticker));
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    for p in programs.iter().filter(|p| cheap.contains(&p.ticker)).take(25) {
        let Ok(book) = kalshi::book(db, &p.ticker).await else { continue };
        if let Some((yes, price, contracts, share)) = plan(&book, p.target, p.discount, budget) {
            farms.push(Farm { ticker: p.ticker.clone(), target: p.target, reward: p.reward, side: events::side(yes).into(), price, contracts, share, status: "eligible".into() });
        }
    }
    farms.sort_by(|a, b| (b.share * b.reward).total_cmp(&(a.share * a.reward)));
    engine().note("farm", format!("{} programs running, {} cheap enough, {} we could qualify for", programs.len(), cheap.len(), farms.len()));
    let bets = events::all(db)?;
    for f in &mut farms {
        if bets.iter().any(|b| b.kind == "farm" && b.ticker == f.ticker && events::active(b)) {
            f.status = "resting".into();
        }
    }
    if let (Some(d), Some(f)) = (d, farms.first_mut()) {
        let quiet = engine().live().feeds.get(NOAA).map_or(true, |x| now_ms() - x.last_ms > 180_000);
        let shock = engine().live().shocks.values().any(|s| s.0 > now());
        if quiet || shock {
            f.status = "paused: news or alerts".into();
        } else if f.status == "eligible" {
            let m = kalshi::market(db, &f.ticker).await?;
            let (_, total) = events::funds(d, &bets).await?;
            f.status = match events::refuse(&bets, &m, "farm", d.live, &d.held, total, now()) {
                Some(why) => why,
                None => match events::submit(d, &m, Order { kind: "farm", yes: f.side == "YES", price: f.price, contracts: f.contracts, p_raw: f.price, p_used: f.price, source: "Liquidity incentive", take: None }, r).await {
                    Ok(b) => b.state,
                    Err(e) => e,
                },
            };
        }
    }
    engine().set_farms(farms);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scores_like_the_program_rules() {
        // Target 1,000: reference at the first 200, counting stops at 1,000.
        let bids = [(0.03, 500.0), (0.02, 300.0)];
        assert!((share(&bids, 1000.0, 0.5, (0.02, 200.0)) - 100.0 / 750.0).abs() < 1e-9);
        assert_eq!(share(&bids, 1000.0, 0.5, (0.02, 100.0)), 0.0);
        assert_eq!(share(&[(0.03, 2000.0)], 1000.0, 0.5, (0.02, 500.0)), 0.0);
    }

    #[test]
    fn plans_only_cheap_orders_on_two_sided_books() {
        let deep = vec![(0.95, 400.0)];
        let (yes, price, n, s) = plan(&[vec![(0.02, 300.0)], deep.clone()], 300.0, 0.5, 1.5).unwrap();
        assert!(yes && (price - 0.03).abs() < 1e-9 && n == 50 && s > 0.0);
        assert!(plan(&[vec![(0.02, 300.0)], vec![(0.95, 10.0)]], 300.0, 0.5, 1.5).is_none());
        assert!(plan(&[vec![(0.40, 900.0)], vec![(0.55, 900.0)]], 300.0, 0.5, 1.5).is_none());
    }
}
