//! Perpetual futures on Kalshi, long or short. Robinhood gives agents no
//! futures tool, so this goes to the exchange directly with the person's own
//! key. Positions are never larger than the cash behind them: no borrowing.

use super::regime::{Bar, Kind};
use super::ws_state::{now_ms, BASE, COINBASE};
use super::{engine, halt_reason, log, say};
use crate::feeds::{kalshi, now, num};
use crate::{db, host};
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Entry-tier fee for taking a price, used until the account's own rate is read.
const FEE: f64 = 0.0012;
pub const PAPER_START: f64 = 10.0;
const RISK: f64 = 0.02;
const DAILY_LOSS: f64 = 0.05;
const MAX_A_DAY: usize = 6;

#[derive(Clone, Debug, Serialize)]
pub struct Perp {
    pub ticker: String,
    pub title: String,
    pub bid: f64,
    pub ask: f64,
    pub leverage: Option<f64>,
    pub open: bool,
    #[serde(skip)]
    pub unit: f64,
    #[serde(skip)]
    pub tick: f64,
    #[serde(skip)]
    pub fractional: bool,
}

pub fn read_perp(m: &Value) -> Option<Perp> {
    let (bid, ask) = (num(&m["bid"])?, num(&m["ask"])?);
    if m["status"].as_str() != Some("active") || !(bid > 0.0 && ask >= bid) {
        return None;
    }
    Some(Perp {
        ticker: m["ticker"].as_str().filter(|t| kalshi::valid(t))?.into(),
        title: m["title"].as_str().unwrap_or("").into(),
        bid,
        ask,
        leverage: num(&m["leverage_estimate"]),
        open: m["schedule"].is_null() || m["schedule"]["is_open"].as_bool() == Some(true),
        unit: num(&m["contract_size"])? * num(&m["underlying_multiplier"]).unwrap_or(1.0),
        tick: num(&m["tick_size"]).filter(|t| *t > 0.0).unwrap_or(0.0001),
        fractional: m["fractional_trading_enabled"].as_bool() == Some(true),
    })
}

pub fn coin_of(ticker: &str) -> Option<&'static str> {
    let t = ticker.strip_prefix("KX").unwrap_or(ticker);
    BASE.into_iter().find(|c| t == format!("{c}PERP"))
}

pub async fn markets() -> Result<Vec<Perp>, String> {
    let v = crate::feeds::get_now("https://external-api.kalshi.com/trade-api/v2/margin/markets?status=active").await?;
    Ok(v["markets"].as_array().ok_or("no futures list")?.iter().filter_map(read_perp).collect())
}

#[derive(Clone, Debug, Serialize)]
pub struct Position {
    pub id: String,
    pub ticker: String,
    pub live: bool,
    pub long: bool,
    pub contracts: f64,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub fees: f64,
    pub why: String,
    pub opened: i64,
    /// sending, open, unknown, failed or closed
    pub state: String,
    pub exit: Option<f64>,
    pub pnl: Option<f64>,
    pub closed: Option<i64>,
    pub note: String,
}

pub fn migrate(c: &Connection) -> Result<(), String> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS futures (id TEXT PRIMARY KEY, ticker TEXT, live INTEGER, long INTEGER, contracts REAL, entry REAL, stop REAL, target REAL, fees REAL, why TEXT, opened INTEGER, state TEXT, exit REAL, pnl REAL, closed INTEGER, note TEXT);").map_err(|e| e.to_string())
}
pub fn all(c: &Connection) -> Result<Vec<Position>, String> {
    let mut q = c.prepare("SELECT id, ticker, live, long, contracts, entry, stop, target, fees, why, opened, state, exit, pnl, closed, note FROM futures ORDER BY opened DESC").map_err(|e| e.to_string())?;
    let rows = q
        .query_map([], |r| Ok(Position { id: r.get(0)?, ticker: r.get(1)?, live: r.get(2)?, long: r.get(3)?, contracts: r.get(4)?, entry: r.get(5)?, stop: r.get(6)?, target: r.get(7)?, fees: r.get(8)?, why: r.get(9)?, opened: r.get(10)?, state: r.get(11)?, exit: r.get(12)?, pnl: r.get(13)?, closed: r.get(14)?, note: r.get(15)? }))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}
fn put(path: &Path, p: &Position) -> Result<(), String> {
    db::open(path)?
        .execute("INSERT OR REPLACE INTO futures VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)", params![p.id, p.ticker, p.live, p.long, p.contracts, p.entry, p.stop, p.target, p.fees, p.why, p.opened, p.state, p.exit, p.pnl, p.closed, p.note])
        .map(|_| ())
        .map_err(|e| e.to_string())
}
fn read_all(path: &Path) -> Result<Vec<Position>, String> {
    all(&db::open(path)?)
}
fn is_open(p: &Position) -> bool {
    matches!(p.state.as_str(), "sending" | "open" | "unknown")
}

pub fn pnl(p: &Position, price: f64) -> f64 {
    (price - p.entry) * p.contracts * if p.long { 1.0 } else { -1.0 } - p.fees - price * p.contracts * FEE
}
pub fn paper_cash(xs: &[Position]) -> f64 {
    PAPER_START + xs.iter().filter(|p| !p.live).filter_map(|p| p.pnl).sum::<f64>()
}

#[derive(Debug, PartialEq)]
pub struct Idea {
    pub long: bool,
    pub stop: f64,
    pub target: f64,
    pub why: &'static str,
    /// Held until the trend turns, at half the account.
    pub trend: bool,
}

const TREND_DAYS: usize = 100;
const FAST_DAYS: usize = 20;
const TREND_BAND: f64 = 0.03;
const TREND_SHARE: f64 = 0.5;
const UP: &str = "Above the 100-day trend";
const UP_EARLY: &str = "Above the rising 20-day trend";
const DOWN: &str = "Below the 100-day trend";
const DAILY: &str = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400";

/// Bitcoin's last finished daily close against its averages.
#[derive(Clone, Copy, Debug)]
pub struct Trend {
    pub close: f64,
    pub slow: f64,
    pub fast: f64,
    /// The 20-day average is higher than it was five days ago.
    pub rising: bool,
}

pub fn trend_of(daily: &[Bar], at: i64) -> Option<Trend> {
    let done: Vec<f64> = daily.iter().filter(|b| b[0] as i64 + 86_400 <= at && b[4] > 0.0).map(|b| b[4]).collect();
    let newest = daily.iter().map(|b| b[0] as i64).filter(|t| t + 86_400 <= at).max()?;
    if done.len() < TREND_DAYS || at - newest > 216_000 {
        return None;
    }
    let mean = |days: usize, back: usize| done[done.len() - back - days..done.len() - back].iter().sum::<f64>() / days as f64;
    let fast = mean(FAST_DAYS, 0);
    Some(Trend { close: done[done.len() - 1], slow: mean(TREND_DAYS, 0), fast, rising: fast > mean(FAST_DAYS, 5) })
}

/// Long above the band, short below it, nothing inside it: the same rule the
/// Robinhood side uses for Bitcoin itself, so the two never pull against each other.
/// With `early`, a close 3% above a rising 20-day average is also a buy, and a short
/// needs Bitcoin below both averages. Tested at half the account on daily prices with
/// costs: +1910% since 2017 (worst fall 44%) against +1347% (48%) for the 100-day
/// rule alone, but +31% against +101% since 2022.
pub fn idea(t: &Trend, early: bool) -> Option<Idea> {
    let above = |x: f64| t.close > x * (1.0 + TREND_BAND);
    let below = |x: f64| t.close < x * (1.0 - TREND_BAND);
    let long = |why| Some(Idea { long: true, stop: 0.99, target: 99.0, why, trend: true });
    if above(t.slow) {
        long(UP)
    } else if early && t.rising && above(t.fast) {
        long(UP_EARLY)
    } else if below(t.slow) && (!early || below(t.fast)) {
        Some(Idea { long: false, stop: 0.99, target: 0.99, why: DOWN, trend: true })
    } else {
        None
    }
}

fn follows_trend(p: &Position) -> bool {
    p.why == UP || p.why == UP_EARLY || p.why == DOWN
}
fn trend_over(p: &Position, t: &Trend, early: bool) -> bool {
    follows_trend(p) && idea(t, early).is_some_and(|i| i.long != p.long)
}
pub async fn read_trend(path: &Path) -> Result<Trend, String> {
    let v = crate::feeds::get(path, DAILY, 600).await?;
    trend_of(&crate::feeds::crypto::read_candles(&v), now()).ok_or_else(|| "Bitcoin's daily prices are missing or old".into())
}

fn place(t: &Trend, early: bool) -> String {
    let (days, line) = if early { (FAST_DAYS, t.fast) } else { (TREND_DAYS, t.slow) };
    let gap = t.close / line - 1.0;
    format!("Bitcoin is {:.0}% {} its {days}-day average", gap.abs() * 100.0, if gap < 0.0 { "below" } else { "above" })
}


/// Contracts to trade: 2% of the account lost at the stop, never more than the cash behind it.
pub fn size(p: &Perp, equity: f64, cash: f64, stop: f64, asked: Option<f64>) -> f64 {
    let price = p.ask;
    let risk = if stop > 0.0 { equity * RISK / stop } else { 0.0 };
    let dollars = asked.unwrap_or(risk.min(equity * 0.5)).min(cash * 0.95);
    let step = if p.fractional { 100.0 } else { 1.0 };
    let n = (dollars / price * step + 1e-9).floor() / step;
    if n > 0.0 { n } else { 0.0 }
}

pub fn exit(p: &Position, price: f64) -> Option<&'static str> {
    let up = if p.long { 1.0 } else { -1.0 };
    if (price - p.stop) * up <= 0.0 {
        Some("stop hit")
    } else if (price - p.target) * up >= 0.0 {
        Some("target reached")
    } else {
        None
    }
}

fn round_to(x: f64, tick: f64, up: bool) -> f64 {
    let n = x / tick;
    (if up { (n - 1e-6).ceil() } else { (n + 1e-6).floor() }).max(1.0) * tick
}

pub fn order_body(ticker: &str, id: &str, buy: bool, contracts: f64, price: f64, reduce: bool) -> Value {
    json!({"ticker": ticker, "client_order_id": id, "side": if buy { "bid" } else { "ask" }, "count": format!("{contracts:.2}"), "price": format!("{price:.4}"), "time_in_force": "immediate_or_cancel", "self_trade_prevention_type": "taker_at_cross", "reduce_only": reduce})
}

/// Cash free for futures and the account's value, from the primary futures balance.
pub fn read_balance(v: &Value) -> Option<(f64, f64)> {
    let b = v["subaccount_balances"].as_array()?.iter().find(|b| b["subaccount"].as_i64() == Some(0))?;
    let equity = num(&b["account_equity"])?;
    Some(((equity - num(&b["initial_margin"]).unwrap_or(0.0) - num(&b["resting_orders_margin"]).unwrap_or(0.0)).max(0.0), equity))
}

/// Kalshi said this account may not trade futures. Until the app restarts, futures run on paper.
static NOT_APPROVED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub const APPROVAL: &str = "Kalshi has not approved this account for futures, so they run on paper. To use real money, apply for perpetual futures on Kalshi, then restart NOSHTOCK";

/// Kalshi's refusal of an account without margin trading, and nothing else.
pub fn unapproved(e: &str) -> bool {
    e.starts_with("Kalshi HTTP 403") && e.contains("not enabled for margin")
}

async fn funds(live: bool, xs: &[Position]) -> Result<(f64, f64), String> {
    if !live {
        let cash = paper_cash(xs);
        let tied: f64 = xs.iter().filter(|p| !p.live && is_open(p)).map(|p| p.entry * p.contracts).sum();
        return Ok((cash - tied, cash));
    }
    let keys = engine().keys().ok_or("Add your Kalshi key in Settings first.")?;
    let balance = match kalshi::margin(&keys, "GET", "/margin/balance", None).await {
        Err(e) if unapproved(&e) => {
            NOT_APPROVED.store(true, std::sync::atomic::Ordering::Relaxed);
            return Err(APPROVAL.into());
        }
        x => x?,
    };
    read_balance(&balance).ok_or_else(|| "Futures balance not readable. Apply for perpetual futures on Kalshi first.".into())
}

/// Reasons not to open anything new.
pub fn refuse(xs: &[Position], live: bool, equity: f64, at: i64) -> Option<String> {
    let mine = || xs.iter().filter(|p| p.live == live);
    if mine().any(|p| p.state == "unknown" || p.state == "sending") {
        return Some("an earlier futures order was never confirmed; check Kalshi".into());
    }
    if mine().any(is_open) {
        return Some("a futures position is already open".into());
    }
    if mine().filter(|p| at - p.opened < 86_400 && p.state != "failed").count() >= MAX_A_DAY {
        return Some(format!("{MAX_A_DAY} futures trades already today"));
    }
    let today: f64 = mine().filter(|p| p.closed.is_some_and(|t| at - t < 86_400)).filter_map(|p| p.pnl).sum();
    (today <= -DAILY_LOSS * equity).then(|| "futures daily loss limit reached".into())
}

/// Two futures orders can never be worked out from the same balance.
pub(crate) static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn open(path: &Path, perp: &Perp, idea: &Idea, live: bool, asked: Option<f64>) -> Result<String, String> {
    let _one = LOCK.lock().await;
    if let Some(why) = halt_reason(false) {
        return Err(why);
    }
    if !perp.open {
        return Err("this market is closed right now".into());
    }
    // The contract must be what we think it is before any money goes in.
    if let Some(c) = coin_of(&perp.ticker) {
        let spot = engine().live().price(COINBASE, c).ok_or("no live price to compare with")?;
        let implied = (perp.bid + perp.ask) / 2.0 / perp.unit;
        if (implied / spot - 1.0).abs() > 0.01 {
            return Err(format!("the contract price ({implied:.2}) does not match {c} ({spot:.2})"));
        }
    }
    let xs = read_all(path)?;
    let (cash, equity) = funds(live, &xs).await?;
    if let Some(why) = refuse(&xs, live, equity, now()) {
        return Err(why);
    }
    let contracts = size(perp, equity, cash, idea.stop, asked.or(idea.trend.then_some(equity * TREND_SHARE)));
    if contracts <= 0.0 {
        return Err(format!("one contract costs ${:.2} and ${cash:.2} is free", perp.ask));
    }
    let price = if idea.long { perp.ask } else { perp.bid };
    let up = if idea.long { 1.0 } else { -1.0 };
    let mut p = Position {
        id: format!("fut-{}", now_ms()), ticker: perp.ticker.clone(), live, long: idea.long, contracts, entry: price,
        stop: price * (1.0 - up * idea.stop), target: price * (1.0 + up * idea.target), fees: price * contracts * FEE, why: idea.why.into(),
        opened: now(), state: "open".into(), exit: None, pnl: None, closed: None, note: String::new(),
    };
    if live {
        // Recorded before it is sent, so a lost reply can never lead to a second order.
        p.state = "sending".into();
        put(path, &p)?;
        let keys = engine().keys().ok_or("Add your Kalshi key in Settings first.")?;
        let limit = round_to(price * (1.0 + up * 0.001), perp.tick, idea.long);
        match kalshi::margin(&keys, "POST", "/margin/orders", Some(order_body(&p.ticker, &p.id, p.long, contracts, limit, false))).await {
            Ok(v) => {
                let filled = num(&v["fill_count"]).unwrap_or(0.0);
                p.state = if filled > 0.0 { "open" } else { "failed" }.into();
                p.contracts = filled;
                if let Some(at) = num(&v["average_fill_price"]) {
                    p.entry = at;
                }
                p.fees = num(&v["average_fee_paid"]).map_or(p.entry * filled * FEE, |f| f * filled);
                if filled <= 0.0 {
                    p.note = "not filled".into();
                }
            }
            Err(e) => {
                p.state = if e.starts_with("Kalshi HTTP 4") { "failed" } else { "unknown" }.into();
                p.note = e;
            }
        }
    }
    put(path, &p)?;
    let text = format!("{} futures {} {} × {} at ${:.4}: {} {}", if live { "LIVE" } else { "PAPER" }, if p.long { "LONG" } else { "SHORT" }, p.contracts, p.ticker, p.entry, p.state, p.note);
    log(json!({"kind": "futures", "position": p}));
    say(&text);
    host::notify(&text);
    if p.state == "open" { Ok(text) } else { Err(text) }
}

pub async fn close(path: &Path, id: &str, why: &str) -> Result<String, String> {
    let _one = LOCK.lock().await;
    let mut p = read_all(path)?.into_iter().find(|p| p.id == id && is_open(p)).ok_or("no such open position")?;
    let perp = markets().await?.into_iter().find(|m| m.ticker == p.ticker).ok_or("no live price for this market")?;
    let mut price = if p.long { perp.bid } else { perp.ask };
    if p.live {
        let keys = engine().keys().ok_or("Kalshi is not connected")?;
        // What is really held decides, not our own record.
        let v = kalshi::margin(&keys, "GET", "/margin/positions", None).await?;
        let rows = v["positions"].as_array().ok_or("futures positions not readable")?;
        let held = rows.iter().filter(|x| x["market_ticker"].as_str() == Some(&p.ticker)).filter_map(|x| num(&x["position"])).sum::<f64>();
        if held == 0.0 {
            p.note = "already closed at Kalshi; result estimated".into();
        } else {
            let n = held.abs().min(p.contracts.max(0.01));
            let limit = round_to(price * if held > 0.0 { 0.995 } else { 1.005 }, perp.tick, held < 0.0);
            let r = kalshi::margin(&keys, "POST", "/margin/orders", Some(order_body(&p.ticker, &format!("{}-x{}", p.id, now()), held < 0.0, n, limit, true))).await?;
            let filled = num(&r["fill_count"]).unwrap_or(0.0);
            if filled <= 0.0 {
                return Err("the closing order did not fill; trying again".into());
            }
            price = num(&r["average_fill_price"]).unwrap_or(price);
            if filled + 1e-9 < n {
                // Bank the part that closed and keep managing the rest.
                let part = Position { id: format!("{}-p{}", p.id, now()), contracts: filled, fees: p.fees * filled / p.contracts, ..p.clone() };
                let gain = pnl(&part, price);
                put(path, &Position { state: "closed".into(), exit: Some(price), pnl: Some(gain), closed: Some(now()), note: why.into(), ..part })?;
                p.fees -= p.fees * filled / p.contracts;
                p.contracts -= filled;
                put(path, &p)?;
                return Err("partly closed; closing the rest".into());
            }
        }
    }
    p.pnl = Some(pnl(&p, price));
    p.exit = Some(price);
    p.state = "closed".into();
    p.closed = Some(now());
    p.note = format!("{why} {}", p.note).trim().into();
    put(path, &p)?;
    let text = format!("{} futures {} closed ({why}): ${:.2}", if p.live { "LIVE" } else { "PAPER" }, p.ticker, p.pnl.unwrap_or(0.0));
    log(json!({"kind": "futures", "position": p}));
    say(&text);
    host::notify(&text);
    Ok(text)
}

/// Watch the open position every second and look for a new one every minute.
/// Closing works even when Autopilot is off or the price feeds are down.
pub async fn run(path: PathBuf) {
    let (mut listed_at, mut looked_at, mut trend_at) = (0, 0, 0);
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let open_now: Vec<Position> = read_all(&path).unwrap_or_default().into_iter().filter(|p| p.state == "open").collect();
        if open_now.is_empty() && now() - listed_at < 15 {
            continue;
        }
        let ms = match markets().await {
            Ok(m) => m,
            Err(e) => {
                engine().note("futures", e);
                continue;
            }
        };
        listed_at = now();
        engine().set_perps(ms.clone());
        let gap = if open_now.iter().any(follows_trend) && now() - trend_at >= 300 {
            trend_at = now();
            read_trend(&path).await.ok()
        } else {
            None
        };
        for p in &open_now {
            let Some(m) = ms.iter().find(|m| m.ticker == p.ticker) else { continue };
            let price = if p.long { m.bid } else { m.ask };
            let shock = coin_of(&p.ticker).is_some_and(|c| engine().live().regimes.get(c).is_some_and(|r| r.kind == Kind::Shock));
            // In a shock, anything already losing is let go instead of waiting for the stop.
            let turned = gap.is_some_and(|t| trend_over(p, &t, engine().early())).then_some("the trend turned");
            if let Some(why) = exit(p, price).or(turned).or((shock && !follows_trend(p) && pnl(p, price) < 0.0).then_some("volatility shock")) {
                if let Err(e) = close(&path, &p.id, why).await {
                    say(&format!("Futures: {e}"));
                }
            }
        }
        if !open_now.is_empty() {
            engine().note("futures", format!("{} open", open_now.len()));
            continue;
        }
        let Some(live) = engine().futures_mode() else {
            engine().note("futures", format!("{} markets listed; automatic trading is off", ms.len()));
            continue;
        };
        if now() - looked_at < 60 {
            continue;
        }
        looked_at = now();
        if engine().live().shocks.get("crypto").is_some_and(|s| s.0 > now()) || crate::feeds::shock_watcher::release_window(now()) {
            engine().note("futures", "paused: breaking news or a data release");
            continue;
        }
        let trend = match read_trend(&path).await {
            Ok(t) => t,
            Err(e) => {
                engine().note("futures", e);
                continue;
            }
        };
        let early = engine().early();
        let place = place(&trend, early);
        let Some(i) = idea(&trend, early) else {
            engine().note("futures", format!("{place}: no clear direction yet, waiting"));
            continue;
        };
        // The same coin is not bet on twice.
        if engine().holds("BTC") {
            engine().note("futures", format!("{place}; already holding Bitcoin itself"));
            continue;
        }
        let Some(m) = ms.iter().find(|m| coin_of(&m.ticker) == Some("BTC")) else {
            engine().note("futures", "the Bitcoin future is not listed right now");
            continue;
        };
        let blocked = || NOT_APPROVED.load(std::sync::atomic::Ordering::Relaxed);
        let mut result = open(&path, m, &i, live && !blocked(), None).await.unwrap_or_else(|e| e);
        if live && blocked() {
            if result == APPROVAL {
                say(APPROVAL); // once: from now on the same idea is taken on paper
                result = open(&path, m, &i, false, None).await.unwrap_or_else(|e| e);
            }
            result = format!("{result}. {APPROVAL}");
        }
        engine().note("futures", format!("{place}. {result}"));
        engine().opp("Futures", format!("{} {}", if i.long { "LONG" } else { "SHORT" }, m.ticker), place, result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn perp() -> Perp {
        read_perp(&json!({"ticker": "KXBTCPERP", "title": "BTC", "status": "active", "bid": "4.7700", "ask": "4.7710", "contract_size": "0.000100", "underlying_multiplier": "1", "tick_size": "0.0001", "fractional_trading_enabled": true, "schedule": null, "leverage_estimate": 4.9})).unwrap()
    }
    fn held(long: bool) -> Position {
        Position { id: "a".into(), ticker: "KXBTCPERP".into(), live: false, long, contracts: 1.0, entry: 4.77, stop: if long { 4.70 } else { 4.84 }, target: if long { 4.90 } else { 4.64 }, fees: 0.0, why: String::new(), opened: 100, state: "open".into(), exit: None, pnl: None, closed: None, note: String::new() }
    }

    #[test]
    fn reads_markets_and_refuses_broken_ones() {
        let p = perp();
        assert!(p.open && (p.bid / p.unit - 47_700.0).abs() < 1.0);
        assert_eq!(coin_of("KXBTCPERP"), Some("BTC"));
        assert_eq!(coin_of("KXGOLDPERP"), None);
        assert!(read_perp(&json!({"ticker": "X", "status": "closed", "bid": "1", "ask": "2"})).is_none());
        assert_eq!(read_balance(&json!({"subaccount_balances": [{"subaccount": 0, "account_equity": "10.00", "initial_margin": "2.00", "resting_orders_margin": "1.00"}]})), Some((7.0, 10.0)));
    }

    #[test]
    fn follows_the_hundred_day_trend_both_ways() {
        let at = 200 * 86_400;
        let bars = |last: f64| (0..200).map(|i| { let c = if i == 199 { last } else { 100.0 }; [(i * 86_400) as f64, c, c, c, c, 1.0] }).collect::<Vec<Bar>>();
        let t = |last: f64| trend_of(&bars(last), at).unwrap();
        for early in [false, true] {
            assert!(idea(&t(110.0), early).unwrap().long && !idea(&t(90.0), early).unwrap().long);
            assert_eq!(idea(&t(101.0), early), None);
        }
        // Today's unfinished candle does not count, and old or short data gives nothing.
        assert_eq!(trend_of(&bars(90.0), at - 60).unwrap().close, 100.0);
        assert!(trend_of(&bars(90.0), at + 3 * 86_400).is_none());
        assert!(trend_of(&bars(90.0)[120..], at).is_none());
        let short = Position { why: DOWN.into(), ..held(false) };
        assert!(trend_over(&short, &t(110.0), true) && !trend_over(&short, &t(101.0), true) && !trend_over(&short, &t(80.0), true));
        assert!(!trend_over(&held(false), &t(110.0), true));
        assert!(size(&perp(), 10.0, 10.0, 0.99, Some(10.0 * TREND_SHARE)) * perp().ask <= 5.0);
    }

    #[test]
    fn never_shorts_a_recovery_the_other_side_is_buying() {
        // Far below the 100-day average, but turning up.
        let up = Trend { close: 49_181.0, slow: 69_600.0, fast: 46_526.0, rising: true };
        assert!(idea(&up, true).unwrap().long);
        assert!(!idea(&up, false).unwrap().long);
        // Not turned up yet: neither side. Below both averages: short.
        assert_eq!(idea(&Trend { rising: false, ..up }, true), None);
        assert!(!idea(&Trend { close: 44_000.0, rising: false, ..up }, true).unwrap().long);
        let long = Position { why: UP_EARLY.into(), ..held(true) };
        assert!(!trend_over(&long, &Trend { close: 46_000.0, ..up }, true) && trend_over(&long, &Trend { close: 44_000.0, ..up }, true));
        assert_eq!(place(&up, true), "Bitcoin is 6% above its 20-day average");
    }

    #[test]
    fn never_trades_more_than_the_cash_behind_it() {
        let p = perp();
        assert!((size(&p, 10.0, 10.0, 0.01, None) - 1.04).abs() < 1e-9); // half the account
        assert!(size(&p, 10.0, 10.0, 0.10, None) * p.ask <= 2.0);
        assert!(size(&p, 10.0, 3.0, 0.01, Some(500.0)) * p.ask <= 3.0);
        assert_eq!(size(&Perp { fractional: false, ..p }, 2.0, 2.0, 0.01, None), 0.0);
    }

    #[test]
    fn exits_and_limits_work_both_ways() {
        assert_eq!(exit(&held(true), 4.69), Some("stop hit"));
        assert_eq!(exit(&held(true), 4.91), Some("target reached"));
        assert_eq!(exit(&held(false), 4.85), Some("stop hit"));
        assert_eq!(exit(&held(false), 4.60), Some("target reached"));
        assert_eq!(exit(&held(false), 4.77), None);
        assert!(pnl(&held(true), 4.90) > 0.12 && pnl(&held(false), 4.90) < -0.13);
        assert!(refuse(&[held(true)], false, 10.0, 200).is_some());
        assert!(refuse(&[held(true)], true, 10.0, 200).is_none());
        let lost = Position { state: "closed".into(), pnl: Some(-0.6), closed: Some(150), ..held(true) };
        assert!(refuse(&[lost.clone()], false, 10.0, 200).is_some());
        assert!(refuse(&[lost], false, 10.0, 200_000).is_none());
        let b = order_body("T", "i", false, 1.5, 4.7, true);
        assert_eq!((b["side"].as_str(), b["count"].as_str(), b["price"].as_str()), (Some("ask"), Some("1.50"), Some("4.7000")));
    }

    #[test]
    fn records_survive() {
        let c = Connection::open_in_memory().unwrap();
        migrate(&c).unwrap();
        assert!(all(&c).unwrap().is_empty());
        assert!((paper_cash(&[Position { pnl: Some(-1.0), ..held(true) }]) - 9.0).abs() < 1e-9);
    }

    #[test]
    fn knows_an_account_without_futures_from_other_errors() {
        assert!(unapproved(r#"Kalshi HTTP 403: {"error":{"code":"invalid_parameters","message":"invalid parameters","details":"user is not enabled for margin trading"}}"#));
        assert!(!unapproved("Kalshi HTTP 403: bad signature"));
        assert!(!unapproved("Kalshi HTTP 500: user is not enabled for margin trading"));
        assert!(!unapproved("Kalshi unreachable: timeout"));
    }
}
