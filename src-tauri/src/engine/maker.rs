//! Quotes both sides of a wide market and keeps the difference. Only on
//! tomorrow's temperature contracts, where official data gives a fair price,
//! only in calm conditions, and at most one unpaired lot at a time.

use super::{engine, regime::Kind, ws_state::now_ms};
use crate::db::Bet;
use crate::events::{self, Desk, Order, Report};
use crate::feeds::{now, shock_watcher};
use crate::gate;

const MIN_SPREAD: f64 = 0.06;
const MAX_SIDE: f64 = 1.5;

/// Orders to rest: (yes, price, contracts). `held` is Yes and No already filled.
pub fn plan(bid: f64, ask: f64, fair: f64, held: (u32, u32), cap: f64) -> Vec<(bool, f64, u32)> {
    if ask - bid < MIN_SPREAD - 1e-9 || !(bid < fair && fair < ask) || bid < 0.10 || ask > 0.90 {
        return vec![];
    }
    let cent = |x: f64| (x * 100.0).round() / 100.0;
    let (yes, no) = (cent(bid + 0.01), cent(1.0 - (ask - 0.01)));
    let n = (cap.min(MAX_SIDE) / yes.max(no) + 1e-9).floor() as u32;
    if n == 0 {
        return vec![];
    }
    // With one side already filled, only the other side is quoted until it matches.
    match held.0.cmp(&held.1) {
        std::cmp::Ordering::Equal => vec![(true, yes, n), (false, no, n)],
        std::cmp::Ordering::Greater => vec![(false, no, held.0 - held.1)],
        std::cmp::Ordering::Less => vec![(true, yes, held.1 - held.0)],
    }
}

pub async fn pass(d: &Desk<'_>, r: &mut Report) -> Result<String, String> {
    if let Some(why) = super::halt_reason(d.live) {
        return Ok(format!("paused: {why}"));
    }
    match engine().live().regimes.get("BTC").map(|x| x.kind) {
        Some(Kind::MeanReverting) => {}
        Some(k) => return Ok(format!("waiting for a calm market (now {})", k.name())),
        None => return Ok("market state not read yet".into()),
    }
    if shock_watcher::release_window(now()) {
        return Ok("paused: scheduled data release".into());
    }
    if engine().live().feeds.get(shock_watcher::NOAA).map_or(true, |x| now_ms() - x.last_ms > 180_000) {
        return Ok("paused: weather alerts not readable".into());
    }
    let bets = events::all(d.db)?;
    if d.live {
        if let Err(why) = crate::grades::grade("maker", &bets).stake(0.0, engine().trials()) {
            return Ok(why);
        }
    }
    let mine: Vec<&Bet> = bets.iter().filter(|b| b.kind == "maker" && b.live == d.live && events::active(b)).collect();
    if mine.iter().any(|b| b.state == "resting") {
        return Ok("quoting".into());
    }
    let count = |t: &str, yes: bool| mine.iter().filter(|b| b.ticker == t && b.yes == yes).map(|b| b.filled).sum::<u32>();
    let open = mine.iter().map(|b| b.ticker.clone()).find(|t| count(t, true) != count(t, false));
    let (cash, total) = events::funds(d, &bets).await?;
    let cap = gate::max_trade(total).ok_or("the account is too small")?;
    let shocked: Vec<String> = engine().live().shocks.iter().filter(|s| s.1 .0 > now()).map(|s| s.0.clone()).collect();
    let (priced, _) = events::weather(d.db).await;
    let mut best: Option<(f64, events::Priced, f64, f64)> = None;
    for x in priced.into_iter().filter(|x| !x.today && !shocked.iter().any(|s| s == x.series)) {
        if open.as_ref().is_some_and(|t| *t != x.market.ticker) {
            continue;
        }
        let (Some(bid), Some(ask)) = (x.market.yes_bid, x.market.yes_ask) else { continue };
        let wide = ask - bid;
        if best.as_ref().map_or(true, |b| wide > b.0) && !plan(bid, ask, x.p, (0, 0), cap).is_empty() {
            best = Some((wide, x, bid, ask));
        }
    }
    let Some((_, x, mut bid, mut ask)) = best else { return Ok("no spread of 6¢ or more around fair value".into()) };
    if d.live {
        // Real quotes use the streamed book, never a price that may be seconds old.
        engine().live_mut().watch.insert(x.market.ticker.clone());
        let Some(top) = engine().live().kalshi_top(&x.market.ticker) else { return Ok("waiting for the live book".into()) };
        (bid, ask) = top;
    }
    if let Some(why) = events::refuse(&bets, &x.market, "maker", d.live, &d.held, total, now()) {
        return Ok(why);
    }
    let orders = plan(bid, ask, x.p, (count(&x.market.ticker, true), count(&x.market.ticker, false)), cap);
    let cost = orders.iter().map(|o| o.1 * f64::from(o.2)).sum::<f64>();
    if cost > cash {
        return Ok(format!("not enough cash (${cash:.2})"));
    }
    if !events::ready(d, x.market.shard, cost).await? {
        return Ok("cash is on its way inside Kalshi".into());
    }
    for (yes, price, contracts) in &orders {
        events::submit(d, &x.market, Order { kind: "maker", yes: *yes, price: *price, contracts: *contracts, p_raw: *price, p_used: *price, source: "Spread capture", take: None }, r).await?;
    }
    engine().opp("Spread", x.market.title.clone(), format!("{:.0}¢ wide, fair about {:.0}¢", (ask - bid) * 100.0, x.p * 100.0), format!("{} quote(s) resting", orders.len()));
    Ok("quoting".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_inside_wide_markets_and_finishes_pairs_first() {
        let q = plan(0.42, 0.52, 0.47, (0, 0), 1.5);
        assert_eq!(q, vec![(true, 0.43, 3), (false, 0.49, 3)]);
        assert!(q[0].1 + q[1].1 < 1.0);
        assert_eq!(plan(0.42, 0.52, 0.47, (3, 0), 1.5), vec![(false, 0.49, 3)]);
        assert!(plan(0.42, 0.47, 0.45, (0, 0), 1.5).is_empty());
        assert!(plan(0.42, 0.52, 0.60, (0, 0), 1.5).is_empty());
        assert!(plan(0.02, 0.12, 0.05, (0, 0), 1.5).is_empty());
    }
}
