//! Contracts that contradict each other: a full set of outcomes, or two rungs
//! of one ladder, that together cost less than the dollar one of them must pay.

use super::{engine, ws_state::now_ms};
use crate::events::{self, Desk, Order, Report};
use crate::feeds::{kalshi, kalshi::Market, now};
use crate::gate;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAX_COST: f64 = 0.96;
/// Real contradictions are worth a few cents. One that looks worth far more means
/// the contracts were misread, as when "exactly 5" is filed as "less than 5".
pub const MIN_COST: f64 = 0.80;

const FULL_SET: &str = "Every outcome";

#[derive(Clone, Debug)]
pub struct Leg {
    pub ticker: String,
    pub yes: bool,
}
#[derive(Clone, Debug)]
pub struct Found {
    pub what: &'static str,
    pub event: String,
    pub legs: Vec<Leg>,
    pub cost: f64,
}

fn ask(m: &Market, yes: bool) -> Option<f64> {
    if yes { m.yes_ask } else { m.yes_bid.map(|b| 1.0 - b) }
}
fn size(m: &Market, yes: bool) -> f64 {
    if yes { m.ask_size } else { m.bid_size }
}

/// What one of each leg costs, taker fees included.
pub fn cost(legs: &[Leg], ms: &[Market]) -> Option<f64> {
    legs.iter().map(|l| {
        let m = ms.iter().find(|m| m.ticker == l.ticker && (m.status == "active" || m.status == "open"))?;
        let price = ask(m, l.yes).filter(|_| size(m, l.yes) >= 1.0)?;
        Some(price + gate::taker_fee(price, 1, 1.0))
    }).sum()
}

/// True only when the strikes provably cover every possible outcome.
fn exhaustive(g: &[Market]) -> bool {
    let pick = |k: &str| g.iter().filter(|m| m.kind == k).collect::<Vec<_>>();
    let (low, mut mid, high) = (pick("less"), pick("between"), pick("greater"));
    if low.len() != 1 || high.len() != 1 || mid.is_empty() || mid.len() + 2 != g.len() {
        return false;
    }
    mid.sort_by(|a, b| a.floor.unwrap_or(0.0).total_cmp(&b.floor.unwrap_or(0.0)));
    // Reported temperatures are whole degrees; prices go to the cent.
    let step = if ["KXHIGH", "KXLOW"].iter().any(|s| g[0].event.starts_with(s)) { 1.0 } else { 0.01 };
    let (Some(start), Some(end)) = (low[0].cap, high[0].floor) else { return false };
    let mut covered = None;
    for m in mid {
        let (Some(f), Some(c)) = (m.floor, m.cap) else { return false };
        if !(match covered { None => f <= start + 1e-6, Some(prev) => f - prev <= step + 1e-6 }) {
            return false;
        }
        covered = Some(c);
    }
    covered.is_some_and(|c| end <= c + 1e-6)
}

/// Everything in a ticker but its last number. One event can hold several ladders,
/// such as each team's margin or each player's yards, and rungs of different
/// ladders promise nothing about each other.
fn ladder_of(m: &Market) -> &str {
    m.ticker.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.')
}

/// Kalshi files some "exactly 5" contracts as "less". A true rung has one limit
/// only, and its question does not name a single value.
fn rung(m: &Market, up: bool) -> bool {
    let title = m.title.to_lowercase();
    (if up { m.floor.is_some() && m.cap.is_none() } else { m.cap.is_some() && m.floor.is_none() }) && !title.contains("exactly") && !title.contains("between")
}

/// The cheapest contradiction in one event, whether or not it is cheap enough.
pub fn cheapest(g: &[Market]) -> Option<Found> {
    let event = g.first()?.event.clone();
    let mut best: Option<Found> = None;
    let mut offer = |what, legs: Vec<Leg>| {
        if let Some(c) = cost(&legs, g) {
            if best.as_ref().map_or(true, |b| c < b.cost) {
                best = Some(Found { what, event: event.clone(), legs, cost: c });
            }
        }
    };
    let leg = |m: &Market, yes| Leg { ticker: m.ticker.clone(), yes };
    if exhaustive(g) {
        offer(FULL_SET, g.iter().map(|m| leg(m, true)).collect());
    }
    for (kind, up) in [("greater", true), ("greater_or_equal", true), ("less", false), ("less_or_equal", false)] {
        let strike = |m: &Market| if up { m.floor } else { m.cap };
        let all: Vec<&Market> = g.iter().filter(|m| m.kind == kind && rung(m, up)).collect();
        let mut stems: Vec<&str> = all.iter().map(|m| ladder_of(m)).collect();
        stems.sort_unstable();
        stems.dedup();
        for stem in stems {
        let mut ladder: Vec<&Market> = all.iter().copied().filter(|m| ladder_of(m) == stem).collect();
        ladder.sort_by(|a, b| strike(a).unwrap_or(0.0).total_cmp(&strike(b).unwrap_or(0.0)));
        if !up {
            ladder.reverse();
        }
        // The first is certain to win whenever the later one does, so Yes on it
        // and No on the later one pays at least a dollar.
        let mut easy: Option<&Market> = None;
        for m in ladder {
            if let Some(e) = easy.filter(|e| strike(e) != strike(m)) {
                offer("Ladder out of order", vec![leg(e, true), leg(m, false)]);
            }
            if m.yes_ask.is_some_and(|a| easy.and_then(|e| e.yes_ask).map_or(true, |x| a < x)) {
                easy = Some(m);
            }
        }
        }
    }
    best
}

async fn fire(d: &Desk<'_>, f: &Found, ms: &[Market], r: &mut Report) -> Result<String, String> {
    if f.cost < MIN_COST {
        return Ok("too good to be true, so the contracts were probably misread".into());
    }
    // Kalshi's own word on whether only one of these can win. In a set exactly one
    // must; in a ladder several can. Anything else is not the pair it looks like.
    if kalshi::one_winner(d.db, &f.event).await? != (f.what == FULL_SET) {
        return Ok("Kalshi's rules for this event do not fit the pair".into());
    }
    let bets = events::all(d.db)?;
    let (cash, total) = events::funds(d, &bets).await?;
    let cap = gate::max_trade(total).ok_or("the account is too small")?;
    if f.cost > cap.min(cash) {
        return Ok(format!("costs ${:.2}, over the ${:.2} limit", f.cost, cap.min(cash)));
    }
    let mut legs: Vec<(&Leg, &Market)> = f.legs.iter().filter_map(|l| Some((l, ms.iter().find(|m| m.ticker == l.ticker)?))).collect();
    for (_, m) in &legs {
        if let Some(why) = events::refuse(&bets, m, "arb", d.live, &d.held, total, now()) {
            return Ok(why);
        }
    }
    if legs.len() != f.legs.len() {
        return Ok("a contract is no longer listed".into());
    }
    if !events::ready(d, legs[0].1.shard, f.cost).await? {
        return Ok("cash is on its way inside Kalshi".into());
    }
    // Thinnest first: if any leg is going to miss, find out before buying the rest.
    legs.sort_by(|a, b| size(a.1, a.0.yes).total_cmp(&size(b.1, b.0.yes)));
    let buy = |l: &Leg, m: &Market| {
        let (yes, price, m) = (l.yes, ask(m, l.yes), m.clone());
        async move {
            let mut own = Report::default();
            let price = price.ok_or("quote vanished".to_string());
            let got = match price {
                Ok(price) => events::submit(d, &m, Order { kind: "arb", yes, price, contracts: 1, p_raw: price, p_used: price, source: f.what, take: Some(true) }, &mut own).await,
                Err(e) => Err(e),
            };
            (got, own)
        }
    };
    let (mut bought, mut miss) = (vec![], None);
    let mut note = |(got, own): (Result<crate::db::Bet, String>, Report), r: &mut Report| {
        r.log.extend(own.log);
        r.changed.extend(own.changed);
        match got {
            Ok(b) if b.state == "filled" => bought.push(b),
            Ok(b) => miss = Some(b.state),
            Err(e) => miss = Some(e),
        }
    };
    let first = buy(legs[0].0, legs[0].1).await;
    let ok = matches!(&first.0, Ok(b) if b.state == "filled");
    note(first, r);
    if ok {
        // The hardest leg is in, so send all the others together.
        for x in futures_util::future::join_all(legs[1..].iter().map(|(l, m)| buy(l, m))).await {
            note(x, r);
        }
    }
    if let Some(miss) = miss {
        let held = bought.len();
        for b in bought {
            events::flatten(d, b, r).await?;
        }
        return Ok(format!("a leg missed ({miss}); sold the {held} already bought"));
    }
    Ok(format!("bought all {} legs for ${:.2}", legs.len(), f.cost))
}

/// Contracts closing within this long are searched.
const SPAN: i64 = 21 * 86_400;

async fn universe(db: &Path) -> Result<Vec<Found>, String> {
    let mut groups: HashMap<String, Vec<Market>> = HashMap::new();
    let mut cursor = String::new();
    for _ in 0..30 {
        let at = now();
        let (ms, next) = kalshi::page(db, &format!("limit=1000&mve_filter=exclude&min_close_ts={at}&max_close_ts={}{}", at + SPAN, if cursor.is_empty() { String::new() } else { format!("&cursor={cursor}") })).await?;
        for m in ms.into_iter().filter(|m| (m.status == "active" || m.status == "open") && !m.kind.is_empty()) {
            groups.entry(m.event.clone()).or_default().push(m);
        }
        cursor = next;
        if cursor.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let mut found: Vec<Found> = groups.values().filter_map(|g| cheapest(g)).filter(|f| f.cost < 1.05).collect();
    found.sort_by(|a, b| a.cost.total_cmp(&b.cost));
    engine().note("arb", format!("{} events closing within 3 weeks checked, {} close to a contradiction", groups.len(), found.len()));
    let mut room = 90;
    found.retain(|f| { let fits = f.legs.len() <= room; if fits { room -= f.legs.len(); } fits });
    Ok(found)
}

/// Every event closing within three weeks is read every 15 minutes. The ones close
/// to a contradiction are read again every two seconds.
pub async fn run(db: PathBuf) {
    let mut near: Vec<Found> = vec![];
    let (mut read_at, mut quoted_at) = (0, 0);
    let mut ms: Vec<Market> = vec![];
    let mut tried: HashMap<String, i64> = HashMap::new();
    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if now() - read_at > 900 {
            read_at = now();
            match universe(&db).await {
                Ok(f) => {
                    near = f;
                    if engine().keys().is_some() {
                        engine().live_mut().watch.extend(near.iter().flat_map(|f| f.legs.iter().map(|l| l.ticker.clone())));
                    }
                }
                Err(e) => { near.clear(); engine().note("arb", e); }
            }
        }
        if near.is_empty() {
            continue;
        }
        if now_ms() - quoted_at >= 2_000 {
            let tickers: Vec<&str> = near.iter().flat_map(|f| f.legs.iter().map(|l| l.ticker.as_str())).collect();
            ms = kalshi::page(&db, &format!("limit=1000&tickers={}", tickers.join(","))).await.map(|p| p.0).unwrap_or_default();
            quoted_at = now_ms();
        } else {
            // Between reads, only streamed prices are fresh enough to act on.
            let l = engine().live();
            ms.retain_mut(|m| match l.kalshi_quote(&m.ticker) {
                Some((b, bs, a, az)) => { (m.yes_bid, m.bid_size, m.yes_ask, m.ask_size) = (Some(b), bs, Some(a), az); true }
                None => false,
            });
        }
        for f in &mut near {
            let Some(c) = cost(&f.legs, &ms) else { continue };
            f.cost = c;
            if c >= MAX_COST || now() - tried.get(&f.event).copied().unwrap_or(0) < 10 {
                continue;
            }
            tried.insert(f.event.clone(), now());
            let title = format!("{} · {}", f.what, f.event);
            let status = match engine().desk(&db) {
                None => "seen; trading is off".to_string(),
                Some(d) => {
                    let _one = events::LOCK.lock().await;
                    let mut r = Report::default();
                    let s = fire(&d, f, &ms, &mut r).await.unwrap_or_else(|e| e);
                    super::record(r);
                    s
                }
            };
            engine().opp("Arbitrage", title, format!("costs {:.0}¢ after fees, pays at least 100¢", c * 100.0), status);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn m(ticker: &str, kind: &str, floor: Option<f64>, cap: Option<f64>, bid: f64, ask: f64) -> Market {
        Market { ticker: ticker.into(), event: "KXHIGHNY-X".into(), title: String::new(), yes_bid: Some(bid), yes_ask: Some(ask), kind: kind.into(), floor, cap, status: "active".into(), result: String::new(), bid_size: 5.0, ask_size: 5.0, close: 0, shard: 0 }
    }

    #[test]
    fn a_full_set_must_cover_everything() {
        let mut g = vec![m("A", "less", None, Some(79.0), 0.1, 0.2), m("B", "between", Some(79.0), Some(80.0), 0.2, 0.3), m("C", "between", Some(81.0), Some(82.0), 0.2, 0.3), m("D", "greater", Some(82.0), None, 0.05, 0.1)];
        let f = cheapest(&g).unwrap();
        assert_eq!((f.what, f.legs.len()), ("Every outcome", 4));
        assert!((f.cost - (0.9 + 0.02 * 3.0 + 0.01)).abs() < 1e-9);
        g.remove(2);
        assert!(cheapest(&g).is_none());
    }

    #[test]
    fn a_ladder_must_fall_as_strikes_rise() {
        let g = vec![m("K-T98", "greater", Some(98.0), None, 0.40, 0.42), m("K-T100", "greater", Some(100.0), None, 0.55, 0.57)];
        let f = cheapest(&g).unwrap();
        assert_eq!((f.legs[0].ticker.as_str(), f.legs[0].yes, f.legs[1].yes), ("K-T98", true, false));
        assert!((f.cost - (0.42 + 0.45 + 0.02 + 0.02)).abs() < 1e-9);
        let fine = vec![m("K-T98", "greater", Some(98.0), None, 0.55, 0.57), m("K-T100", "greater", Some(100.0), None, 0.40, 0.42)];
        assert!(cheapest(&fine).unwrap().cost > 1.0);
        // Two teams' margins share an event, but one says nothing about the other.
        let teams = vec![m("K-PHI3", "greater", Some(3.5), None, 0.20, 0.22), m("K-DAL7", "greater", Some(7.5), None, 0.55, 0.57)];
        assert!(cheapest(&teams).is_none());
        // "Exactly 5" and "exactly 9" launches, filed as "less": bought by mistake on Dec 25, 2026.
        let exact = |n: f64, bid, ask| Market { title: format!("Will exactly {n} launches reach space?"), ..m(&format!("K-{n}.0"), "less", Some(n), Some(n), bid, ask) };
        assert!(cheapest(&[exact(5.0, 0.99, 0.995), exact(9.0, 0.005, 0.01)]).is_none());
        assert!(cheapest(&[Market { floor: None, ..exact(5.0, 0.99, 0.995) }, Market { floor: None, ..exact(9.0, 0.005, 0.01) }]).is_none());
        let mut empty = g.clone();
        empty[1].bid_size = 0.0;
        assert!(cheapest(&empty).is_none());
    }
}
