//! The same bet on two exchanges. When Yes on one and No on the other cost less than
//! the $1 that one of them must pay, buying both locks in the difference.
//!
//! On paper only, and counted the hard way: an order takes about a second to arrive, so
//! each side fills only if its price is still there a second later. When just one side is, the
//! cheaper way out is taken a second after that: finish the pair at the new price, or sell.
//! A price nobody can be found for counts as zero. Each side is then settled by
//! its own exchange's result. Nothing in this file can send a real order.

use super::{engine, ws_state::now_ms};
use crate::feeds::{kalshi, kalshi::Market, now, polymarket_us as us, polymarket_us::Top};
use crate::{db, gate};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Paper dollars for both sides of one pair together.
const STAKE: f64 = 10.0;
/// What must be left after fees, per $1 contract.
const LEAST: f64 = 0.01;
const COINS: [&str; 2] = ["KXBTCD", "KXETHD"];
const GAS: [&str; 3] = ["KXAAAGASD", "KXAAAGASW", "KXAAAGASM"];

#[derive(Clone, Debug, Serialize)]
pub struct Pair {
    pub id: String,
    pub ticker: String,
    pub twin: String,
    pub title: String,
    /// Yes is bought at Kalshi and No at Polymarket US, or the other way around.
    pub yes_here: bool,
    pub here: f64,
    pub there: f64,
    pub contracts: u32,
    pub fees: f64,
    pub opened: i64,
    pub closes: i64,
    /// both, one side, gone or settled
    pub state: String,
    pub pnl: Option<f64>,
    pub note: String,
}

pub fn migrate(c: &Connection) -> Result<(), String> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS pairs (id TEXT PRIMARY KEY, ticker TEXT, twin TEXT, title TEXT, yes_here INTEGER, here REAL, there REAL, contracts INTEGER, fees REAL, opened INTEGER, closes INTEGER, state TEXT, pnl REAL, note TEXT);").map_err(|e| e.to_string())
}
pub fn all(c: &Connection) -> Result<Vec<Pair>, String> {
    let mut q = c.prepare("SELECT id, ticker, twin, title, yes_here, here, there, contracts, fees, opened, closes, state, pnl, note FROM pairs ORDER BY opened DESC").map_err(|e| e.to_string())?;
    let rows = q
        .query_map([], |r| Ok(Pair { id: r.get(0)?, ticker: r.get(1)?, twin: r.get(2)?, title: r.get(3)?, yes_here: r.get(4)?, here: r.get(5)?, there: r.get(6)?, contracts: r.get(7)?, fees: r.get(8)?, opened: r.get(9)?, closes: r.get(10)?, state: r.get(11)?, pnl: r.get(12)?, note: r.get(13)? }))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}
fn put(path: &Path, p: &Pair) -> Result<(), String> {
    db::open(path)?
        .execute("INSERT OR REPLACE INTO pairs VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)", params![p.id, p.ticker, p.twin, p.title, p.yes_here, p.here, p.there, p.contracts, p.fees, p.opened, p.closes, p.state, p.pnl, p.note])
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Record {
    /// Gaps that were worth ordering.
    pub seen: usize,
    pub both: usize,
    pub one_side: usize,
    pub gone: usize,
    pub settled: usize,
    /// Pairs that did not pay exactly one side, which would mean the bets were not the same.
    pub mismatched: usize,
    pub pnl: f64,
}
pub fn summary(xs: &[Pair]) -> Record {
    let n = |s: &str| xs.iter().filter(|p| p.state == s).count();
    let (settled, one_side, gone) = (n("settled"), n("one side"), n("gone"));
    Record { seen: xs.len(), both: n("both") + settled, one_side, gone, settled, mismatched: xs.iter().filter(|p| p.note.contains("did not agree")).count(), pnl: xs.iter().filter_map(|p| p.pnl).sum() }
}

/// Kalshi's best offers, in the same form as the other exchange's.
fn listed(m: &Market) -> Top {
    Top { bid: m.yes_bid.map(|p| (p, m.bid_size)).filter(|x| x.1 > 0.0), ask: m.yes_ask.map(|p| (p, m.ask_size)).filter(|x| x.1 > 0.0) }
}
fn from_book(b: &[Vec<(f64, f64)>; 2]) -> Top {
    Top { bid: b[0].first().copied(), ask: b[1].first().map(|x| (1.0 - x.0, x.1)) }
}

/// What one side costs and how many are for sale at that price.
fn cost(t: &Top, yes: bool) -> Option<(f64, f64)> {
    if yes { t.ask } else { t.bid.map(|b| (1.0 - b.0, b.1)) }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Gap {
    pub yes_here: bool,
    pub here: f64,
    pub there: f64,
    pub contracts: u32,
    pub fees: f64,
    pub keep: f64,
}

/// The better of the two ways to buy both sides, when it leaves enough after fees.
pub fn gap(here: &Top, there: &Top, multiplier: f64) -> Option<Gap> {
    [true, false]
        .into_iter()
        .filter_map(|yes_here| {
            let ((a, an), (b, bn)) = (cost(here, yes_here)?, cost(there, !yes_here)?);
            if !(0.01..=0.99).contains(&a) || !(0.01..=0.99).contains(&b) || a + b >= 1.0 {
                return None;
            }
            let contracts = an.min(bn).min(STAKE / (a + b)).floor() as u32;
            let fees = gate::taker_fee(a, contracts, multiplier) + us::fee(b, contracts);
            let keep = f64::from(contracts) * (1.0 - a - b) - fees;
            (contracts >= 1 && keep >= LEAST * f64::from(contracts)).then_some(Gap { yes_here, here: a, there: b, contracts, fees, keep })
        })
        .max_by(|a, b| a.keep.total_cmp(&b.keep))
}

/// Which orders would have filled a second later: (Kalshi's, Polymarket's).
pub fn filled(g: &Gap, here: &Top, there: &Top) -> (bool, bool) {
    let still = |t: &Top, yes: bool, price: f64| cost(t, yes).is_some_and(|(p, size)| p <= price + 1e-9 && size >= f64::from(g.contracts));
    (still(here, g.yes_here, g.here), still(there, !g.yes_here, g.there))
}

/// The cheaper way out when only one side filled: buy the missing side at its new price,
/// or sell the one that was bought. Returns the gap as it ended up, or the loss from selling.
pub fn way_out(g: &Gap, have_here: bool, here: &Top, there: &Top, multiplier: f64) -> Result<Gap, (f64, f64, f64)> {
    let n = f64::from(g.contracts);
    let charge = |kalshi: bool, p: f64| if kalshi { gate::taker_fee(p, g.contracts, multiplier) } else { us::fee(p, g.contracts) };
    let (mine, my_yes, paid) = if have_here { (here, g.yes_here, g.here) } else { (there, !g.yes_here, g.there) };
    let (other, other_yes) = if have_here { (there, !g.yes_here) } else { (here, g.yes_here) };
    // Selling brings what buyers of this side would pay, and nothing if there are too few.
    let out = cost(mine, !my_yes).filter(|x| x.1 >= n).map_or(0.0, |(p, _)| 1.0 - p);
    let fees = charge(have_here, paid) + if out > 0.0 { charge(have_here, out) } else { 0.0 };
    let sold = n * (out - paid) - fees;
    if let Some((p, _)) = cost(other, other_yes).filter(|x| x.1 >= n && x.0 < 1.0) {
        let both = charge(have_here, paid) + charge(!have_here, p);
        let keep = n * (1.0 - paid - p) - both;
        if keep >= sold {
            let (a, b) = if have_here { (paid, p) } else { (p, paid) };
            return Ok(Gap { here: a, there: b, fees: both, keep, ..*g });
        }
    }
    Err((out, fees, sold))
}

/// Each side is paid by its own exchange's result.
pub fn settle(p: &mut Pair, here: bool, there: bool) {
    let paid = u8::from(here == p.yes_here) + u8::from(there != p.yes_here);
    p.pnl = Some(f64::from(p.contracts) * (f64::from(paid) - p.here - p.there) - p.fees);
    p.state = "settled".into();
    p.note = match paid {
        1 => "one side paid, as planned".into(),
        n => format!("the two exchanges did not agree; {n} sides paid"),
    };
}

async fn read(m: &Market, twin: &str) -> Result<(Top, Top), String> {
    let (a, b) = tokio::join!(kalshi::book_now(&m.ticker), us::top(twin));
    Ok((from_book(&a?), b?))
}

async fn attempt(db: &Path, m: &Market, twin: &str) -> Result<Option<Pair>, String> {
    let (_, multiplier) = kalshi::series_fee(db, &m.ticker).await?;
    let (here, there) = read(m, twin).await?;
    let Some(g) = gap(&here, &there, multiplier) else { return Ok(None) };
    tokio::time::sleep(Duration::from_secs(1)).await;
    let (here, there) = read(m, twin).await?;
    let (mut g, mut state, mut pnl, mut note) = (g, "both", None, format!("locks in ${:.2}", g.keep));
    match filled(&g, &here, &there) {
        (true, true) => {}
        (false, false) => (g.fees, state, note) = (0.0, "gone", "both prices moved within a second".into()),
        (have_here, _) => {
            // The way out is an order too, so it also meets the prices of a second later.
            tokio::time::sleep(Duration::from_secs(1)).await;
            let (here, there) = read(m, twin).await.unwrap_or_default();
            let kept = if have_here { "Kalshi" } else { "Polymarket" };
            match way_out(&g, have_here, &here, &there, multiplier) {
                Ok(late) => {
                    note = format!("only {kept}'s side filled at first; the other cost more, which leaves ${:+.2}", late.keep);
                    g = late;
                }
                Err((out, fees, lost)) => {
                    (g.fees, state, pnl) = (fees, "one side", Some(lost));
                    note = format!("only {kept}'s side filled; sold again at {:.0}¢", out * 100.0);
                }
            }
        }
    }
    let p = Pair { id: format!("pair-{}", now_ms()), ticker: m.ticker.clone(), twin: twin.into(), title: m.title.clone(), yes_here: g.yes_here, here: g.here, there: g.there, contracts: g.contracts, fees: g.fees, opened: now(), closes: m.close, state: state.into(), pnl, note };
    put(db, &p)?;
    let (a, b) = if g.yes_here { ("YES", "NO") } else { ("NO", "YES") };
    engine().opp("Paper pair", m.title.clone(), format!("{a} at Kalshi {:.0}¢ + {b} at Polymarket US {:.0}¢", g.here * 100.0, g.there * 100.0), format!("{}: {}", p.state, p.note));
    Ok(Some(p))
}

async fn finish(db: &Path) -> Result<(), String> {
    let due: Vec<Pair> = all(&db::open(db)?)?.into_iter().filter(|p| p.state == "both" && now() > p.closes + 90).take(6).collect();
    for mut p in due {
        let Some(there) = us::settled(&p.twin).await else { continue };
        let m = kalshi::market(db, &p.ticker).await?;
        let here = match m.result.as_str() { "yes" => true, "no" => false, _ => continue };
        settle(&mut p, here, there);
        put(db, &p)?;
        engine().opp("Paper pair", p.title.clone(), "settled on both exchanges".into(), format!("{}; ${:+.2}", p.note, p.pnl.unwrap_or(0.0)));
    }
    Ok(())
}

fn live_price(m: &Market) -> bool {
    m.yes_ask.or(m.yes_bid).is_some_and(|p| (0.04..=0.96).contains(&p))
}

pub async fn run(db: PathBuf) {
    let mut twins = HashMap::<String, Option<String>>::new();
    let mut tried = HashMap::<String, i64>::new();
    let (mut minute, mut looks, mut compared) = (0, 0_u64, 0_usize);
    loop {
        tokio::time::sleep(Duration::from_secs(4)).await;
        if !engine().running() {
            continue;
        }
        let at = now();
        let slow = at - minute >= 60;
        if slow {
            minute = at;
            if let Err(e) = finish(&db).await {
                engine().note("pairs", e);
            }
            tried.retain(|_, t| at - *t < 3_600);
        }
        // Coins that settle at the top of this hour every few seconds; gas prices once a minute.
        let close = (at / 3_600 + 1) * 3_600;
        let mut asks: Vec<String> = COINS.iter().map(|s| format!("series_ticker={s}&status=open&limit=1000&min_close_ts={}&max_close_ts={}", close - 30, close + 30)).collect();
        if slow {
            asks.extend(GAS.iter().map(|s| format!("series_ticker={s}&status=open&limit=200")));
        }
        let mut markets = vec![];
        for q in asks {
            match kalshi::page_now(&q).await {
                Ok(ms) => markets.extend(ms.into_iter().filter(live_price)),
                Err(e) => engine().note("pairs", e),
            }
        }
        if slow {
            compared = 0;
        }
        let mut now_compared = 0;
        for m in &markets {
            // The averaging has begun; a price can be decided on one exchange and not yet on the other.
            if m.close - now() < 75 {
                continue;
            }
            if !twins.contains_key(&m.ticker) {
                if twins.len() > 2_000 {
                    twins.clear();
                }
                twins.insert(m.ticker.clone(), us::find(m).await);
            }
            let Some(twin) = twins[&m.ticker].clone() else { continue };
            let Ok(there) = us::top(&twin).await else { continue };
            looks += 1;
            now_compared += 1;
            if gap(&listed(m), &there, 1.0).is_none() || tried.get(&m.ticker).is_some_and(|t| now() - t < 30) {
                continue;
            }
            match attempt(&db, m, &twin).await {
                // One pair a contract; a gap that vanished may be tried again.
                Ok(Some(p)) => { tried.insert(m.ticker.clone(), if p.state == "gone" { now() } else { m.close }); }
                Ok(None) => {}
                Err(e) => engine().note("pairs", e),
            }
        }
        compared = compared.max(now_compared);
        if slow {
            let r = db::open(&db).and_then(|c| all(&c)).map(|x| summary(&x)).unwrap_or_default();
            engine().note("pairs", format!("{compared} identical bets compared, {looks} looks; {} gaps, {} bought on both sides, {} on one, ${:+.2}", r.seen, r.both, r.one_side, r.pnl));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(bid: f64, ask: f64, size: f64) -> Top {
        Top { bid: Some((bid, size)), ask: Some((ask, size)) }
    }

    #[test]
    fn buys_both_sides_only_when_a_dollar_costs_less_after_fees() {
        // Yes here at 54¢ and No there at 38¢.
        let g = gap(&t(0.52, 0.54, 50.0), &t(0.62, 0.64, 50.0), 1.0).unwrap();
        assert!(g.yes_here && (g.here - 0.54).abs() < 1e-9 && (g.there - 0.38).abs() < 1e-9);
        assert_eq!(g.contracts, 10);
        assert!((g.keep - (10.0 * 0.08 - gate::taker_fee(0.54, 10, 1.0) - us::fee(0.38, 10))).abs() < 1e-9);
        let g = gap(&t(0.62, 0.64, 3.0), &t(0.52, 0.54, 50.0), 1.0).unwrap();
        assert!(!g.yes_here && g.contracts == 3);
        // Three cents apart disappears into the fees; equal prices never qualify.
        assert!(gap(&t(0.50, 0.51, 50.0), &t(0.54, 0.55, 50.0), 1.0).is_none());
        assert!(gap(&t(0.50, 0.51, 50.0), &t(0.50, 0.51, 50.0), 1.0).is_none());
        assert!(gap(&t(0.52, 0.54, 0.5), &t(0.62, 0.64, 50.0), 1.0).is_none());
        assert!(gap(&Top::default(), &t(0.62, 0.64, 50.0), 1.0).is_none());
    }

    #[test]
    fn a_side_left_alone_takes_the_cheaper_way_out() {
        let (here, there) = (t(0.52, 0.54, 50.0), t(0.62, 0.64, 50.0));
        let g = gap(&here, &there, 1.0).unwrap();
        assert_eq!(filled(&g, &here, &there), (true, true));
        assert_eq!(filled(&g, &here, &t(0.55, 0.57, 50.0)), (true, false));
        assert_eq!(filled(&g, &t(0.60, 0.62, 50.0), &there), (false, true));
        assert_eq!(filled(&g, &here, &t(0.62, 0.64, 2.0)), (true, false));
        // The other side rose from 38 to 45 cents: finishing the pair beats selling at 52.
        let late = way_out(&g, true, &here, &t(0.55, 0.57, 50.0), 1.0).unwrap();
        assert!((late.there - 0.45).abs() < 1e-9 && (late.here - 0.54).abs() < 1e-9);
        assert!((late.keep - (10.0 * 0.01 - late.fees)).abs() < 1e-9);
        // Buyers here vanished, as really happened: the other exchange still closes the pair.
        let alone = way_out(&g, false, &t(0.55, 0.57, 50.0), &t(0.94, 0.95, 50.0), 1.0).unwrap();
        assert!((alone.here - 0.57).abs() < 1e-9 && alone.keep > -0.5);
        // With nobody selling the missing side, what was bought is sold for what it brings.
        let (out, _, lost) = way_out(&g, true, &here, &Top::default(), 1.0).unwrap_err();
        assert!((out - 0.52).abs() < 1e-9 && lost < -0.2);
        let (out, _, lost) = way_out(&g, true, &Top::default(), &Top::default(), 1.0).unwrap_err();
        assert!(out == 0.0 && lost < -5.4);
    }

    #[test]
    fn each_exchange_pays_by_its_own_result() {
        let p = Pair { id: "a".into(), ticker: "K".into(), twin: "u".into(), title: String::new(), yes_here: true, here: 0.54, there: 0.38, contracts: 10, fees: 0.35, opened: 0, closes: 0, state: "both".into(), pnl: None, note: String::new() };
        let done = |here, there| { let mut x = p.clone(); settle(&mut x, here, there); x };
        for same in [true, false] {
            assert!((done(same, same).pnl.unwrap() - 0.45).abs() < 1e-9);
        }
        // If they ever disagree, both can lose or both can pay.
        assert!((done(false, true).pnl.unwrap() + 9.55).abs() < 1e-9);
        assert!((done(true, false).pnl.unwrap() - 10.45).abs() < 1e-9);
        let r = summary(&[done(true, true), done(false, true)]);
        assert_eq!((r.seen, r.both, r.settled, r.mismatched), (2, 2, 2, 1));
    }

    #[test]
    fn keeps_its_records() {
        let c = Connection::open_in_memory().unwrap();
        migrate(&c).unwrap();
        assert!(all(&c).unwrap().is_empty());
    }

    /// Real prices on both exchanges. Run by hand or by the "Live feeds" check.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_pairs() {
        let close = (now() / 3_600 + 1) * 3_600;
        let mut same = 0;
        for q in [format!("series_ticker=KXBTCD&status=open&limit=1000&min_close_ts={}&max_close_ts={}", close - 30, close + 30), "series_ticker=KXAAAGASW&status=open&limit=200".into()] {
            for m in kalshi::page_now(&q).await.unwrap().iter().filter(|m| live_price(m)).take(8) {
                let twin = us::find(m).await;
                same += usize::from(twin.is_some());
                let there = match &twin { Some(s) => us::top(s).await.ok(), None => None };
                println!("{} | {:?} | here {:?} | there {:?} | {:?}", m.ticker, twin, listed(m), there, there.and_then(|t| gap(&listed(m), &t, 1.0)));
            }
        }
        println!("{same} identical bets");
    }
}
