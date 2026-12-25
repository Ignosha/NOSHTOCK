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

/// One way of trading these contracts. Each has its own results, and only the
/// ones that earned it use real money (see `grades`).
pub struct Rule {
    pub kind: &'static str,
    /// Seconds before the close: from (inclusive) and until (exclusive).
    pub from: i64,
    pub until: i64,
    pub min_p: f64,
    pub max_ask: f64,
    pub edge: f64,
    /// Tested on the 15-minute contracts only, so used only there.
    pub quarter: bool,
}
/// Tested at the same seven moments in 15,888 settled 15-minute contracts, Nov 12
/// to Dec 23, 2026: every one of these lost about what it paid in fees and spread.
/// They stay on paper, where they would have to prove that wrong.
pub const RULES: [Rule; 3] = [
    Rule { kind: "lag", from: 60, until: 180, min_p: 0.88, max_ask: 0.75, edge: 0.10, quarter: false },
    Rule { kind: "lag-fav", from: 420, until: 840, min_p: 0.88, max_ask: 0.90, edge: 0.02, quarter: true },
    Rule { kind: "lag-sure", from: 420, until: 840, min_p: 0.95, max_ask: 0.97, edge: 0.02, quarter: true },
];
const EARLIEST: i64 = 840;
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
pub fn choose(m: &Market, p_yes: f64, hurdle: f64, rule: &Rule) -> Option<(bool, f64, f64)> {
    [(true, p_yes, m.yes_ask, m.ask_size), (false, 1.0 - p_yes, m.yes_bid.map(|b| 1.0 - b), m.bid_size)].into_iter().find_map(|(yes, p, ask, size)| {
        let a = ask?;
        (p >= rule.min_p && a <= rule.max_ask && a >= 0.02 && size >= 1.0 && p - a - gate::taker_fee(a, 1, 1.0) - hurdle >= rule.edge).then_some((yes, p, a))
    })
}

/// A contract about to close and when its price was last read.
#[derive(Clone)]
pub struct Watched {
    pub market: Market,
    pub coin: &'static str,
    pub read_ms: i64,
}

/// Contracts in their last minutes, with everything needed to judge them.
#[derive(Default)]
pub struct Armed {
    pub contracts: Vec<Watched>,
    pub trust: f64,
    pub hurdle: f64,
}

#[derive(Clone)]
pub struct Shot {
    pub kind: &'static str,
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
    for w in &a.contracts {
        let secs = w.market.close - at_ms / 1000;
        if !RULES.iter().any(|r| (r.from..r.until).contains(&secs)) {
            continue;
        }
        let mut m = w.market.clone();
        if let Some((bid, bs, ask, az)) = l.kalshi_quote(&m.ticker) {
            (m.yes_bid, m.bid_size, m.yes_ask, m.ask_size) = (Some(bid), bs, Some(ask), az);
        } else if at_ms - w.read_ms > 1_500 {
            continue; // the last read is too old to trade on
        }
        let Some((spot, variance)) = reading(l, w.coin, at_ms) else { continue };
        let Some(raw) = yes_chance(&m, spot, variance, secs) else { continue };
        let quarter = m.ticker.split('-').next().is_some_and(|s| s.ends_with("15M"));
        for rule in RULES.iter().filter(|r| (r.from..r.until).contains(&secs) && (quarter || !r.quarter)) {
            // The tests used the plain estimate.
            let chance = if rule.quarter { raw } else { gate::calibrate(raw, a.trust) };
            if let Some((yes, p, ask)) = choose(&m, chance, a.hurdle, rule) {
                out.push(Shot { kind: rule.kind, market: m.clone(), yes, p_raw: if yes { raw } else { 1.0 - raw }, p, ask, secs });
            }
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

/// Bet on a shot with this desk's money. Paper records only prices that were
/// still there a second after they were seen; see `hot_path`.
pub async fn take(d: &Desk<'_>, s: &Shot, r: &mut Report) -> Result<String, String> {
    let Shot { kind, market: m, yes, p_raw, p, ask, .. } = s;
    let (yes, p_raw, p, ask) = (*yes, *p_raw, *p, *ask);
    let bets = events::all(d.db)?;
    let (cash, total) = events::funds(d, &bets).await?;
    if let Some(why) = events::refuse(&bets, m, kind, d.live, &d.held, total, now()) {
        return Ok(why);
    }
    // Paper bets a steady $1, so one lucky day cannot swell the later ones.
    let stake = if d.live { crate::grades::grade(kind, &bets).stake(total, engine().trials())? } else { 1.0 };
    let room = if yes { m.ask_size } else { m.bid_size };
    let n = (stake / ask + 1e-9).floor().min(room).max(1.0) as u32;
    if d.live && f64::from(n) * ask > cash {
        return Ok(format!("needs ${:.2}, ${cash:.2} available", f64::from(n) * ask));
    }
    // The fee is paid from the same pot.
    if !events::ready(d, m.shard, f64::from(n) * ask + gate::taker_fee(ask, n, 1.0)).await? {
        return Ok("cash is on its way inside Kalshi".into());
    }
    let source = if d.live { "Live exchange price against the strike".to_string() } else { format!("Live exchange price against the strike; {}", crate::grades::CHECKED) };
    let b = events::submit(d, m, Order { kind, yes, price: ask, contracts: n, p_raw, p_used: p, source: &source, take: Some(false) }, r).await?;
    Ok(format!("{} {}×: {}", if d.live { "real" } else { "paper" }, b.contracts, b.state))
}

/// Contracts closing next. They are found once and kept: when Kalshi refuses one
/// request, the strategy must not go blind to that contract.
#[derive(Default)]
struct Shelf {
    close: i64,
    found: std::collections::BTreeMap<String, Watched>,
    asked: std::collections::HashMap<&'static str, i64>,
}

impl Shelf {
    fn add(&mut self, ms: Vec<Market>, coin: &'static str, at_ms: i64) {
        for market in ms.into_iter().filter(|m| m.close == self.close) {
            self.found.insert(market.ticker.clone(), Watched { market, coin, read_ms: at_ms });
        }
    }
    fn has(&self, series: &str) -> bool {
        self.found.keys().any(|t| t.split('-').next() == Some(series))
    }
    fn refresh(&mut self, ms: Vec<Market>, at_ms: i64) {
        for m in ms {
            if let Some(w) = self.found.get_mut(&m.ticker) {
                (w.market, w.read_ms) = (m, at_ms);
            }
        }
    }
}

async fn arm(db: &Path, shelf: &mut Shelf) -> Result<String, String> {
    // One missing series a second. The hourly ones exist only on the hour.
    let hourly = shelf.close % 3600 == 0;
    let next = SERIES.iter().filter(|(s, _)| (hourly || s.ends_with("15M")) && !shelf.has(s) && now() - shelf.asked.get(s).copied().unwrap_or(0) >= 5).min_by_key(|(s, _)| shelf.asked.get(s).copied().unwrap_or(0));
    let mut trouble = None;
    if let Some((series, coin)) = next {
        shelf.asked.insert(series, now());
        match kalshi::open_markets_now(series).await {
            Ok(ms) => shelf.add(ms, coin, now_ms()),
            Err(e) => trouble = Some(e),
        }
    }
    let streaming = engine().keys().is_some();
    if streaming {
        engine().live_mut().watch.extend(shelf.found.keys().cloned());
    }
    // Ask only for what the stream does not already give.
    let stale: Vec<String> = {
        let l = engine().live();
        shelf.found.iter().filter(|(t, _)| !streaming || l.kalshi_quote(t).is_none()).map(|(t, _)| t.clone()).take(100).collect()
    };
    let desk = engine().desk(db);
    let warm = async {
        if let Some(d) = desk.as_ref().filter(|d| d.live) {
            // Cash is known, and in the right pot, before a price is worth taking.
            let Ok((_, total)) = events::funds(d, &[]).await else { return };
            let Ok(bets) = events::all(db) else { return };
            let stake = RULES.iter().filter_map(|r| crate::grades::grade(r.kind, &bets).stake(total, engine().trials()).ok()).fold(0.0, f64::max);
            // Never make the price reading wait for an order in progress.
            let free = events::LOCK.try_lock();
            if stake > 0.0 && free.is_ok() {
                if let Err(e) = events::ready(d, kalshi::CRYPTO_SHARD, stake + 0.05).await {
                    engine().note("pot", e);
                }
            }
        }
    };
    let (fresh, _) = tokio::join!(kalshi::quotes_now(&stale), warm);
    match fresh {
        Ok(ms) => shelf.refresh(ms, now_ms()),
        Err(e) => trouble = Some(e),
    }
    super::hot_path::arm(Armed { contracts: shelf.found.values().cloned().collect(), trust: events::lag_trust(db)?, hurdle: events::hurdle(db) });
    let (n, live) = (shelf.found.len(), shelf.found.len() - stale.len());
    Ok(format!("watching {n} contracts, {live} on the live stream{}", trouble.map(|e| format!("; {}", e.rsplit(": ").next().unwrap_or(&e))).unwrap_or_default()))
}

pub async fn run(db: PathBuf) {
    let mut shelf = Shelf::default();
    loop {
        // Every one of these closes on a quarter hour.
        let left = 900 - now().rem_euclid(900);
        if !(60..EARLIEST + 20).contains(&left) {
            super::hot_path::arm(Armed::default());
            engine().note("lag", format!("next window in {}s", (left - EARLIEST).rem_euclid(900)));
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        let close = now() + left;
        if shelf.close != close {
            shelf = Shelf { close, ..Default::default() };
        }
        let said = arm(&db, &mut shelf).await.unwrap_or_else(|e| e);
        engine().note("lag", format!("{said}, {left}s left"));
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
        let m = Market { ticker: "KXBTC15M-X".into(), event: "E".into(), title: String::new(), yes_bid: Some(0.6), yes_ask: Some(0.7), kind: "greater_or_equal".into(), floor: Some(100.0), cap: None, status: "active".into(), result: String::new(), bid_size: 5.0, ask_size: 5.0, close: at / 1000 + 120, shard: 0 };
        let mut a = Armed { contracts: vec![Watched { market: m, coin: "BTC", read_ms: at }], trust: 1.0, hurdle: 0.0 };
        let shots = look(&a, &l, at);
        assert!(shots.iter().any(|x| x.kind == "lag") && shots.iter().all(|x| x.yes && x.p > 0.95));
        a.contracts[0].read_ms = at - 2_000;
        assert!(look(&a, &l, at).is_empty());
        a.contracts[0].read_ms = at + 6_000;
        assert!(look(&a, &l, at + 6_000).is_empty()); // feeds gone quiet
        // Early on, only the likely side of a 15-minute contract.
        let c = &mut a.contracts[0];
        (c.read_ms, c.market.close, c.market.yes_bid, c.market.yes_ask) = (at, at / 1000 + 600, Some(0.84), Some(0.85));
        let kinds = |a: &Armed| look(a, &l, at).iter().map(|s| s.kind).collect::<Vec<_>>();
        assert!(kinds(&a).contains(&"lag-fav"));
        a.contracts[0].market.ticker = "KXBTCD-X".into();
        assert!(kinds(&a).is_empty());
    }

    #[test]
    fn takes_only_clear_mispricings() {
        let m = |bid, ask| Market { ticker: "KXBTC15M-X".into(), event: "E".into(), title: String::new(), yes_bid: Some(bid), yes_ask: Some(ask), kind: "greater_or_equal".into(), floor: Some(100.0), cap: None, status: "active".into(), result: String::new(), bid_size: 5.0, ask_size: 5.0, close: 0, shard: 0 };
        assert_eq!(choose(&m(0.60, 0.70), 0.92, 0.0, &RULES[0]), Some((true, 0.92, 0.70)));
        assert_eq!(choose(&m(0.60, 0.70), 0.86, 0.0, &RULES[0]), None);
        assert_eq!(choose(&m(0.70, 0.78), 0.95, 0.0, &RULES[0]), None);
        assert_eq!(choose(&m(0.60, 0.70), 0.92, 0.12, &RULES[0]), None);
        let (yes, _, ask) = choose(&m(0.35, 0.40), 0.05, 0.0, &RULES[0]).unwrap();
        assert!(!yes && (ask - 0.65).abs() < 1e-9);
    }

    #[test]
    fn a_refused_request_does_not_lose_a_contract() {
        let m = |t: &str, close| Market { ticker: t.into(), event: "E".into(), title: String::new(), yes_bid: Some(0.4), yes_ask: Some(0.5), kind: "greater".into(), floor: Some(1.0), cap: None, status: "active".into(), result: String::new(), bid_size: 1.0, ask_size: 1.0, close, shard: 0 };
        let mut s = Shelf { close: 900, ..Default::default() };
        s.add(vec![m("KXBTC15M-A", 900), m("KXBTC15M-B", 1800)], "BTC", 1);
        assert!(s.has("KXBTC15M") && !s.has("KXBTC") && s.found.len() == 1);
        s.refresh(vec![], 5);
        assert_eq!(s.found["KXBTC15M-A"].read_ms, 1);
        s.refresh(vec![m("KXBTC15M-A", 900), m("KXETH15M-Z", 900)], 7);
        assert!(s.found.len() == 1 && s.found["KXBTC15M-A"].read_ms == 7);
    }
}
