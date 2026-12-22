//! The event-contract desk: settle, manage and place predictions. Paper and
//! live take the same path; live adds a real order at Kalshi.

use crate::db::{self, Bet};
use crate::feeds::{catalysts, kalshi, now};
use crate::gate;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;

pub const PAPER_START: f64 = 5.0;
const MAX_OPEN: usize = 4;
const MAX_DAILY_LOSS: f64 = 0.10;
const REST_SECS: i64 = 2 * 3600;
/// Typical error of a next-day high forecast, in °F. An assumption, which
/// calibration corrects once 30 predictions have resolved.
const FORECAST_SD: f64 = 3.0;

pub struct Desk<'a> {
    pub db: &'a Path,
    pub live: bool,
    pub keys: Option<kalshi::Keys>,
    /// Money outside Kalshi, for sizing against the whole account.
    pub other_equity: f64,
    pub held: Vec<String>,
}

#[derive(Serialize, Default)]
pub struct Report {
    pub log: Vec<String>,
    pub changed: Vec<Bet>,
}

fn all(db: &Path) -> Result<Vec<Bet>, String> {
    db::bets(&db::open(db)?)
}
fn save(db: &Path, b: &Bet) -> Result<(), String> {
    db::put_bet(&db::open(db)?, b)
}
fn history(db: &Path) -> Result<Vec<(f64, bool)>, String> {
    db::history(&db::open(db)?)
}

fn active(b: &Bet) -> bool {
    matches!(b.state.as_str(), "sending" | "resting" | "filled" | "unknown")
}

pub fn paper_cash(bets: &[Bet]) -> f64 {
    let paper = || bets.iter().filter(|b| !b.live);
    let tied: f64 = paper().filter(|b| active(b)).map(|b| f64::from(b.contracts) * b.price).sum();
    PAPER_START + paper().filter_map(|b| b.pnl).sum::<f64>() - tied
}

fn side(yes: bool) -> &'static str {
    if yes { "YES" } else { "NO" }
}

/// Apply what the market says now to one prediction. Returns true if it changed.
pub fn update(b: &mut Bet, m: &kalshi::Market, at: i64) -> bool {
    if b.won.is_some() {
        return false;
    }
    if matches!(m.status.as_str(), "determined" | "finalized" | "settled") && matches!(m.result.as_str(), "yes" | "no") {
        let won = (m.result == "yes") == b.yes;
        b.won = Some(won);
        b.pnl = Some(f64::from(b.filled) * if won { 1.0 - b.price } else { -b.price });
        b.state = "resolved".into();
        b.resolved_at = Some(at);
        return true;
    }
    if !b.live && b.state == "resting" {
        // A resting paper order fills only when the market comes to its price.
        let ask = if b.yes { m.yes_ask } else { m.yes_bid.map(|x| 1.0 - x) };
        if ask.is_some_and(|a| a <= b.price + 1e-9) {
            b.state = "filled".into();
            b.filled = b.contracts;
            return true;
        }
        if at - b.placed_at > REST_SECS {
            b.state = "cancelled".into();
            return true;
        }
    }
    false
}

async fn settle(d: &Desk<'_>, r: &mut Report) -> Result<(), String> {
    for mut b in all(d.db)?.into_iter().filter(|b| b.won.is_none()) {
        let mut changed = false;
        if let (true, "resting", Some(keys), Some(id)) = (b.live, b.state.as_str(), &d.keys, b.order_id.clone()) {
            match kalshi::order(keys, &id).await {
                Ok(o) => {
                    let mut open = o.open;
                    if open && now() - b.placed_at > REST_SECS {
                        match kalshi::cancel(keys, &id, &b.ticker).await {
                            Ok(()) => open = false,
                            Err(e) => r.log.push(format!("{}: could not cancel: {e}", b.ticker)),
                        }
                    }
                    if o.filled != b.filled || !open {
                        b.filled = o.filled;
                        if !open {
                            b.state = if o.filled > 0 { "filled" } else { "cancelled" }.into();
                        }
                        changed = true;
                    }
                }
                Err(e) => r.log.push(format!("{}: {e}", b.ticker)),
            }
        }
        match kalshi::market(d.db, &b.ticker).await {
            Ok(m) => changed |= update(&mut b, &m, now()),
            Err(e) => r.log.push(format!("{}: {e}", b.ticker)),
        }
        if changed {
            save(d.db, &b)?;
            r.log.push(match b.won {
                Some(w) => format!("{} {}: {} · ${:.2}", side(b.yes), b.ticker, if w { "won" } else { "lost" }, b.pnl.unwrap_or(0.0)),
                None => format!("{} {}: {}", side(b.yes), b.ticker, b.state),
            });
            r.changed.push(b);
        }
    }
    Ok(())
}

/// Reasons not to add a prediction that do not depend on its price.
pub fn refuse(bets: &[Bet], m: &kalshi::Market, live: bool, held: &[String], total: f64, at: i64) -> Option<String> {
    if m.status != "active" && m.status != "open" {
        return Some(format!("market is {}", if m.status.is_empty() { "unknown" } else { &m.status }));
    }
    if bets.iter().any(|b| b.event == m.event) {
        return Some("already predicted this event".into());
    }
    if let Some(why) = gate::doubled(&m.ticker, held) {
        return Some(why);
    }
    let same = || bets.iter().filter(|b| b.live == live);
    if same().filter(|b| active(b)).count() >= MAX_OPEN {
        return Some(format!("{MAX_OPEN} predictions are already open"));
    }
    if same().any(|b| b.state == "unknown") {
        return Some("an earlier order was never confirmed; check Kalshi".into());
    }
    let today: f64 = same().filter(|b| b.resolved_at.is_some_and(|t| at - t < 86_400)).filter_map(|b| b.pnl).sum();
    if today <= -MAX_DAILY_LOSS * total {
        return Some("daily loss limit reached".into());
    }
    None
}

pub async fn consider(d: &Desk<'_>, m: &kalshi::Market, p_yes: f64, source: &str, r: &mut Report) -> Result<String, String> {
    if !p_yes.is_finite() || !(0.0..=1.0).contains(&p_yes) {
        return Err("probability must be between 0 and 1".into());
    }
    let bets = all(d.db)?;
    let cash = if d.live { kalshi::balance(d.keys.as_ref().ok_or("Kalshi is not connected")?).await? } else { paper_cash(&bets) };
    let total = d.other_equity.max(0.0) + cash;
    if let Some(why) = refuse(&bets, m, d.live, &d.held, total, now()) {
        return Ok(format!("NO-GO {}: {why}", m.ticker));
    }
    let p = gate::calibrate(p_yes, gate::trust(&history(d.db)?));
    let pick = match gate::pick(p, m.yes_bid, m.yes_ask, total) {
        Ok(x) if x.stake <= cash + 1e-9 => x,
        Ok(x) => return Ok(format!("NO-GO {}: needs ${:.2}, ${cash:.2} available", m.ticker, x.stake)),
        Err(why) => return Ok(format!("NO-GO {}: {why}", m.ticker)),
    };
    let mut b = Bet {
        id: hex::encode(&Sha256::digest(format!("{}|{}|{}", m.ticker, d.live, now()).as_bytes())[..16]),
        ticker: m.ticker.clone(), event: m.event.clone(), title: m.title.clone(), live: d.live, yes: pick.yes, price: pick.price, contracts: pick.contracts,
        p_raw: if pick.yes { p_yes } else { 1.0 - p_yes }, p_used: pick.p, source: source.chars().take(300).collect(), placed_at: now(),
        state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None,
    };
    if d.live {
        // Recorded before it is sent, so a lost reply can never lead to a second order.
        b.state = "sending".into();
        save(d.db, &b)?;
        let keys = d.keys.as_ref().ok_or("Kalshi is not connected")?;
        match kalshi::place(keys, &b.ticker, &b.id, b.yes, b.price, b.contracts).await {
            Ok(id) => {
                b.order_id = Some(id);
                b.state = "resting".into();
            }
            Err(e) => {
                // A 4xx is a clear refusal. Anything else may have gone through.
                b.state = if e.starts_with("Kalshi HTTP 4") { "cancelled" } else { "unknown" }.into();
                r.log.push(format!("{}: {e}", b.ticker));
            }
        }
    }
    save(d.db, &b)?;
    let line = format!("{} {} {}× {} at {:.0}¢ · estimate {:.0}% · {}", if d.live { "LIVE" } else { "PAPER" }, side(b.yes), b.contracts, b.ticker, b.price * 100.0, b.p_used * 100.0, b.state);
    r.log.push(line.clone());
    r.changed.push(b);
    Ok(line)
}

/// Daily-high contracts priced from the National Weather Service forecast.
async fn weather(d: &Desk<'_>, r: &mut Report) -> Result<(), String> {
    for city in &catalysts::CITIES {
        let found = async {
            let forecast = catalysts::forecast(d.db, city).await?;
            let done: Vec<String> = all(d.db)?.into_iter().map(|b| b.event).collect();
            let mut best: Option<(f64, f64, kalshi::Market)> = None;
            for m in kalshi::open_markets(d.db, city.series).await? {
                if done.contains(&m.event) {
                    continue;
                }
                let Some(high) = kalshi::event_date(&m.event).and_then(|day| catalysts::read_high(&forecast, &day)) else { continue };
                let Some(p) = gate::high_in_range(high, FORECAST_SD, &m.kind, m.floor, m.cap) else { continue };
                let (Some(bid), Some(ask)) = (m.yes_bid, m.yes_ask) else { continue };
                let edge = (p - ask).max(bid - p);
                if edge > gate::MIN_EDGE && best.as_ref().map_or(true, |x| edge > x.0) {
                    best = Some((edge, p, m));
                }
            }
            Ok::<_, String>(best)
        }
        .await;
        match found {
            Ok(Some((_, p, m))) => {
                let line = consider(d, &m, p, "National Weather Service hourly forecast", r).await?;
                if line.starts_with("NO-GO") {
                    r.log.push(line);
                }
            }
            Ok(None) => {}
            Err(e) => r.log.push(format!("{} weather: {e}", city.name)),
        }
    }
    Ok(())
}

pub async fn cycle(d: &Desk<'_>) -> Result<Report, String> {
    let mut r = Report::default();
    settle(d, &mut r).await?;
    weather(d, &mut r).await?;
    Ok(r)
}

#[derive(Serialize)]
pub struct State {
    pub bets: Vec<Bet>,
    pub brier: Option<f64>,
    pub trust: f64,
    pub resolved: usize,
    pub paper_cash: f64,
    pub live_pnl: f64,
}

pub fn state(path: &Path) -> Result<State, String> {
    let bets = all(path)?;
    let h = history(path)?;
    let recent = &h[h.len().saturating_sub(gate::CALIBRATION_WINDOW)..];
    Ok(State { brier: gate::brier(recent), trust: gate::trust(&h), resolved: h.len(), paper_cash: paper_cash(&bets), live_pnl: bets.iter().filter(|b| b.live).filter_map(|b| b.pnl).sum(), bets })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn market(status: &str, result: &str, bid: f64, ask: f64) -> kalshi::Market {
        kalshi::Market { ticker: "KXBTCD-X-T1".into(), event: "KXBTCD-X".into(), title: "t".into(), yes_bid: Some(bid), yes_ask: Some(ask), kind: "greater".into(), floor: None, cap: None, status: status.into(), result: result.into() }
    }
    fn bet(yes: bool) -> Bet {
        Bet { id: "a".into(), ticker: "KXBTCD-X-T1".into(), event: "E".into(), title: "t".into(), live: false, yes, price: 0.4, contracts: 3, p_raw: 0.7, p_used: 0.7, source: "s".into(), placed_at: 100, state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None }
    }

    #[test]
    fn paper_orders_fill_only_when_the_market_reaches_them() {
        let mut b = bet(true);
        assert!(!update(&mut b, &market("active", "", 0.41, 0.45), 200));
        assert!(update(&mut b, &market("active", "", 0.35, 0.40), 200));
        assert_eq!((b.state.as_str(), b.filled), ("filled", 3));
        assert!(update(&mut b, &market("finalized", "yes", 0.0, 0.0), 300));
        assert!((b.pnl.unwrap() - 1.8).abs() < 1e-9 && b.won == Some(true));
        assert!((paper_cash(&[b]) - 6.8).abs() < 1e-9);
        let mut no = bet(false);
        assert!(update(&mut no, &market("active", "", 0.60, 0.65), 200));
        let mut old = bet(true);
        assert!(update(&mut old, &market("active", "", 0.41, 0.45), 100 + REST_SECS + 1));
        assert_eq!(old.state, "cancelled");
        assert!(update(&mut old, &market("finalized", "no", 0.0, 0.0), 9999));
        assert_eq!((old.won, old.pnl), (Some(false), Some(0.0)));
    }

    #[test]
    fn refuses_repeats_double_risk_and_bad_days() {
        let m = market("active", "", 0.4, 0.5);
        assert_eq!(refuse(&[], &m, false, &[], 10.0, 1000), None);
        assert!(refuse(&[], &market("closed", "", 0.4, 0.5), false, &[], 10.0, 1000).is_some());
        assert!(refuse(&[], &m, false, &["BTC-USD".into()], 10.0, 1000).is_some());
        let mut same = bet(true);
        same.event = m.event.clone();
        assert!(refuse(&[same], &m, false, &[], 10.0, 1000).is_some());
        assert!(refuse(&vec![bet(true); MAX_OPEN], &m, false, &[], 10.0, 1000).is_some());
        let mut lost = bet(true);
        (lost.state, lost.pnl, lost.resolved_at) = ("resolved".into(), Some(-1.2), Some(900));
        assert!(refuse(&[lost.clone()], &m, false, &[], 10.0, 1000).is_some());
        assert_eq!(refuse(&[lost], &m, true, &[], 10.0, 1000), None);
        let mut lost_reply = bet(true);
        (lost_reply.live, lost_reply.state) = (true, "unknown".into());
        assert!(refuse(&[lost_reply], &m, true, &[], 10.0, 1000).is_some());
    }
}
