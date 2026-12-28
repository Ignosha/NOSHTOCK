//! The event-contract desk: settle, manage and place predictions. Paper and
//! live take the same path; live adds a real order at Kalshi.

use crate::db::{self, Bet};
use crate::engine::{self, ws_state::now_ms};
use crate::feeds::{catalysts, kalshi, kalshi::Style, now};
use crate::gate;
use crate::grades::{self, Grade};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;

pub const PAPER_START: f64 = 5.0;
const MAX_OPEN: usize = 4;
const MAX_DAILY_LOSS: f64 = 0.10;
const REST_SECS: i64 = 2 * 3600;
/// How wrong a next-day high forecast can typically be, in °F. Nobody publishes
/// one number, so every width is tried, with the forecast a degree off either way.
const FORECAST_SDS: [f64; 5] = [1.5, 2.0, 2.5, 3.0, 3.5];

pub struct Desk<'a> {
    pub db: &'a Path,
    pub live: bool,
    pub keys: Option<kalshi::Keys>,
    /// Money outside Kalshi, for sizing against the whole account.
    pub other_equity: f64,
    pub held: Vec<String>,
}

impl Desk<'_> {
    /// The same desk with paper money, which always runs beside the real one.
    pub fn paper(&self) -> Desk<'_> {
        Desk { db: self.db, live: false, keys: None, other_equity: self.other_equity, held: self.held.clone() }
    }
}

/// What this strategy has earned the right to do.
pub fn standing(path: &Path, kind: &str) -> Result<Grade, String> {
    Ok(grades::grade(kind, &all(path)?))
}

#[derive(Serialize)]
pub struct Wallet {
    pub cash: f64,
    /// Open contracts at what they cost. Their worth is only known at settlement.
    pub open: f64,
    /// Won, but not paid out yet.
    pub owed: f64,
    pub total: f64,
    pub bets: Vec<Bet>,
}

pub async fn wallet(path: &Path, keys: &kalshi::Keys) -> Result<Wallet, String> {
    let cash = cash_now(keys).await?.total;
    let (won, open): (Vec<Bet>, Vec<Bet>) = all(path)?.into_iter().filter(|b| b.live && b.filled > 0 && (b.won.is_none() && active(b) || b.won == Some(true) && b.resolved_at.is_some_and(|t| now() - t < 3 * 86_400))).partition(|b| b.won.is_some());
    let mut owed = 0.0;
    for b in &won {
        if !kalshi::paid(path, &b.ticker).await? {
            owed += f64::from(b.filled);
        }
    }
    let at_cost: f64 = open.iter().map(|b| f64::from(b.filled) * b.price).sum();
    Ok(Wallet { cash, open: at_cost, owed, total: cash + at_cost + owed, bets: open })
}

#[derive(Serialize, Default)]
pub struct Report {
    pub log: Vec<String>,
    pub changed: Vec<Bet>,
}

pub fn all(db: &Path) -> Result<Vec<Bet>, String> {
    db::bets(&db::open(db)?)
}
fn save(db: &Path, b: &Bet) -> Result<(), String> {
    db::put_bet(&db::open(db)?, b)
}
fn history(db: &Path, lag: bool) -> Result<Vec<(f64, bool)>, String> {
    db::history(&db::open(db)?, lag)
}

pub fn active(b: &Bet) -> bool {
    matches!(b.state.as_str(), "sending" | "resting" | "filled" | "unknown")
}

pub fn paper_cash(bets: &[Bet]) -> f64 {
    let paper = || bets.iter().filter(|b| !b.live);
    let tied: f64 = paper().filter(|b| active(b)).map(|b| f64::from(b.contracts) * b.price + b.fee).sum();
    PAPER_START + paper().filter_map(|b| b.pnl).sum::<f64>() - tied
}

/// Only one pass may place orders at a time: two could both see room for the same money.
pub static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn side(yes: bool) -> &'static str {
    if yes { "YES" } else { "NO" }
}

/// Quotes are replaced often; predictions wait longer.
fn rest_secs(kind: &str) -> i64 {
    match kind {
        "maker" => 60,
        "farm" => 300,
        _ => REST_SECS,
    }
}
fn is_quote(b: &Bet) -> bool {
    matches!(b.kind.as_str(), "maker" | "farm")
}

/// Apply what the market says now to one prediction. Returns true if it changed.
pub fn update(b: &mut Bet, m: &kalshi::Market, at: i64) -> bool {
    if b.won.is_some() || b.state == "closed" {
        return false;
    }
    if matches!(m.status.as_str(), "determined" | "finalized" | "settled") && matches!(m.result.as_str(), "yes" | "no") {
        let won = (m.result == "yes") == b.yes;
        let fee = if b.contracts > 0 { b.fee * f64::from(b.filled) / f64::from(b.contracts) } else { 0.0 };
        b.won = Some(won);
        b.pnl = Some(f64::from(b.filled) * if won { 1.0 - b.price } else { -b.price } - fee);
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
        if at - b.placed_at > rest_secs(&b.kind) {
            b.state = "cancelled".into();
            return true;
        }
    }
    false
}

/// Save a changed bet. A quote that never filled leaves nothing worth keeping.
fn store(d: &Desk<'_>, b: Bet, r: &mut Report) -> Result<(), String> {
    if is_quote(&b) && b.state == "cancelled" && b.filled == 0 {
        return db::delete_bet(&db::open(d.db)?, &b.id);
    }
    save(d.db, &b)?;
    r.log.push(match b.won {
        Some(w) => format!("{} {}: {} · ${:.2}", side(b.yes), b.ticker, if w { "won" } else { "lost" }, b.pnl.unwrap_or(0.0)),
        None => format!("{} {}: {}", side(b.yes), b.ticker, b.state),
    });
    r.changed.push(b);
    Ok(())
}

fn record_fill(d: &Desk<'_>, b: &Bet) {
    if let (true, Some(mid)) = (b.live && b.filled > 0, b.mid) {
        let _ = db::open(d.db).and_then(|c| db::save_fill(&c, "kalshi", &b.ticker, "buy", b.decided_ms, mid, b.price, now_ms()));
    }
}

/// Bring open bets up to date. `quick` looks only at resting orders.
pub async fn settle(d: &Desk<'_>, r: &mut Report, quick: bool) -> Result<(), String> {
    let open = all(d.db)?.into_iter().filter(|b| b.won.is_none() && b.state != "closed" && (!quick || matches!(b.state.as_str(), "resting" | "unknown")));
    for mut b in open.collect::<Vec<_>>() {
        let mut changed = false;
        // The app closed, or the line dropped, before Kalshi's reply came. Until this
        // is settled no other real bet may be placed.
        if let (true, "unknown" | "sending", None, Some(keys)) = (b.live && now() - b.placed_at > 60, b.state.as_str(), &b.order_id, &d.keys) {
            match kalshi::find_order(keys, &b.ticker, &b.id).await {
                Ok(Some((id, o))) => {
                    (b.order_id, b.filled) = (Some(id), o.filled);
                    b.state = if o.open { "resting" } else if o.filled > 0 { "filled" } else { "cancelled" }.into();
                    record_fill(d, &b);
                    changed = true;
                }
                Ok(None) => {
                    b.state = "cancelled".into();
                    changed = true;
                }
                Err(e) => r.log.push(format!("{}: {e}", b.ticker)),
            }
        }
        if let (true, "resting", Some(keys), Some(id)) = (b.live, b.state.as_str(), &d.keys, b.order_id.clone()) {
            let mut read = kalshi::order(keys, &id).await;
            if read.as_ref().is_ok_and(|o| o.open) && now() - b.placed_at > rest_secs(&b.kind) {
                match kalshi::cancel(keys, &id, &b.ticker).await {
                    // Read it again: it may have filled just before the cancel.
                    Ok(()) => read = kalshi::order(keys, &id).await,
                    Err(e) => r.log.push(format!("{}: could not cancel: {e}", b.ticker)),
                }
            }
            match read {
                Ok(o) if o.filled != b.filled || !o.open => {
                    let first = b.filled == 0;
                    b.filled = o.filled;
                    if !o.open {
                        b.state = if o.filled > 0 { "filled" } else { "cancelled" }.into();
                    }
                    if first {
                        record_fill(d, &b);
                    }
                    changed = true;
                }
                Ok(_) => {}
                Err(e) => r.log.push(format!("{}: {e}", b.ticker)),
            }
        }
        match kalshi::market(d.db, &b.ticker).await {
            Ok(m) => changed |= update(&mut b, &m, now()),
            Err(e) => r.log.push(format!("{}: {e}", b.ticker)),
        }
        if changed {
            store(d, b, r)?;
        }
    }
    Ok(())
}

/// Cancel every resting order at once. Returns how many were cancelled and how many could not be.
pub async fn cancel_resting(path: &Path, keys: Option<kalshi::Keys>) -> Result<(usize, usize), String> {
    let (live, paper): (Vec<Bet>, Vec<Bet>) = all(path)?.into_iter().filter(|b| b.state == "resting").partition(|b| b.live);
    let sent = live.iter().map(|b| {
        let keys = keys.clone();
        async move {
            match (&keys, &b.order_id) {
                (Some(k), Some(id)) => kalshi::cancel(k, id, &b.ticker).await.is_ok(),
                _ => false,
            }
        }
    });
    let done = futures_util::future::join_all(sent).await.into_iter().filter(|ok| *ok).count();
    let papers = paper.len();
    for mut b in paper {
        if is_quote(&b) {
            db::delete_bet(&db::open(path)?, &b.id)?;
        } else {
            b.state = "cancelled".into();
            save(path, &b)?;
        }
    }
    Ok((done + papers, live.len() - done))
}

/// Coins move together, so bets on many of them in one quarter hour are one big bet.
pub const COINS_PER_QUARTER: usize = 2;

/// The quarter hour and coin of a 15-minute contract: `KXBTC15M-26DEC281045-45` → (`26DEC281045`, `BTC`).
fn quarter(ticker: &str) -> Option<(&str, &str)> {
    let mut parts = ticker.split('-');
    let coin = parts.next()?.strip_prefix("KX")?.strip_suffix("15M")?;
    Some((parts.next()?, coin))
}

/// Would this paper bet add one coin too many to its quarter hour? Another bet on a coin already in is fine.
fn crowded(bets: &[Bet], ticker: &str) -> bool {
    let Some((when, coin)) = quarter(ticker) else { return false };
    let coins: std::collections::HashSet<&str> = bets.iter().filter(|b| !b.live && (active(b) || b.state == "resolved")).filter_map(|b| quarter(&b.ticker)).filter(|(w, _)| *w == when).map(|(_, c)| c).collect();
    !coins.contains(coin) && coins.len() >= COINS_PER_QUARTER
}

/// Reasons not to add a bet that do not depend on its price.
pub fn refuse(bets: &[Bet], m: &kalshi::Market, kind: &str, live: bool, held: &[String], total: f64, at: i64) -> Option<String> {
    if m.status != "active" && m.status != "open" {
        return Some(format!("market is {}", if m.status.is_empty() { "unknown" } else { &m.status }));
    }
    let same = || bets.iter().filter(|b| b.live == live);
    // Both sides of one market belong together when making a spread.
    if same().any(|b| b.event == m.event && ((active(b) && !(kind == "maker" && b.kind == "maker") && !(!live && b.kind != kind)) || matches!(b.kind.as_str(), "forecast" | "tail"))) {
        return Some("already have a bet on this event".into());
    }
    if let Some(why) = gate::doubled(&m.ticker, held) {
        return Some(why);
    }
    if !live && crowded(bets, &m.ticker) {
        return Some(format!("already on {COINS_PER_QUARTER} coins this quarter hour"));
    }
    let most = match kind {
        "forecast" => MAX_OPEN,
        "tail" => 3,
        k if k.starts_with("lag") => 3,
        "farm" => 1,
        _ => usize::MAX,
    };
    if same().filter(|b| active(b) && b.kind == kind).count() >= most {
        return Some(format!("{most} {kind} bets are already open"));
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

/// Sell a position straight away, used when an arbitrage is missing a leg.
pub async fn flatten(d: &Desk<'_>, mut b: Bet, r: &mut Report) -> Result<(), String> {
    let (sold, price) = if b.live {
        let keys = d.keys.as_ref().ok_or("Kalshi is not connected")?;
        kalshi::close(keys, &b.ticker, &format!("{}-x", b.id), b.yes, b.filled).await?
    } else {
        let m = kalshi::market(d.db, &b.ticker).await?;
        match if b.yes { m.yes_bid } else { m.yes_ask.map(|a| 1.0 - a) } {
            Some(p) => (b.filled, p),
            None => (0, 0.0),
        }
    };
    if sold < b.filled {
        // Whatever could not be sold stays on the books and settles normally.
        r.log.push(format!("{}: sold {sold} of {}, still holding the rest", b.ticker, b.filled));
        return Ok(());
    }
    b.pnl = Some(f64::from(sold) * (price - b.price) - b.fee - gate::taker_fee(price, sold, 1.0));
    b.state = "closed".into();
    b.resolved_at = Some(now());
    store(d, b, r)
}

/// Money free for bets, and the whole account they are sized against.
pub async fn funds(d: &Desk<'_>, bets: &[Bet]) -> Result<(f64, f64), String> {
    let cash = if d.live { pots(d).await?.total } else { paper_cash(bets) };
    Ok((cash, d.other_equity.max(0.0) + cash))
}

async fn pots(d: &Desk<'_>) -> Result<kalshi::Cash, String> {
    cash_now(d.keys.as_ref().ok_or("Kalshi is not connected")?).await
}

/// Kalshi answers this once a second at most. If it refuses, a reading from the
/// last few minutes will do: an order beyond the real cash is simply turned down.
pub async fn cash_now(keys: &kalshi::Keys) -> Result<kalshi::Cash, String> {
    if let Some(known) = engine::engine().cash() {
        return Ok(known);
    }
    match kalshi::cash(keys).await {
        Ok(read) => {
            engine::engine().set_cash(Some(read.clone()));
            Ok(read)
        }
        Err(e) if e.contains("HTTP 429") => engine::engine().last_cash(300_000).ok_or(e),
        Err(e) => Err(e),
    }
}

/// How much to move, and from which pot, so this one holds `need`. A few bets'
/// worth goes at once, but never more than half of what the other pot has
/// unless the bet itself needs it.
pub fn top_up(cash: &kalshi::Cash, shard: u32, need: f64) -> Option<(u32, f64)> {
    let short = need - cash.on(shard);
    if short <= 0.0 {
        return None;
    }
    let (from, rich) = cash.pots.iter().copied().filter(|p| p.0 != shard).max_by(|a, b| a.1.total_cmp(&b.1))?;
    let amount = (3.0 * need - cash.on(shard)).min(rich / 2.0).max(short);
    let amount = (amount * 100.0 - 1e-6).ceil() / 100.0;
    (amount <= rich + 1e-9).then_some((from, amount))
}

/// Real money for a bet on this pot. Kalshi pays each bet only from its own
/// market's pot, and unlike its website it does not fill the pot for an app.
/// `Ok(false)`: cash is on its way, so the next chance can use it.
pub async fn ready(d: &Desk<'_>, shard: u32, need: f64) -> Result<bool, String> {
    static LAST: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
    use std::sync::atomic::Ordering::SeqCst;
    if !d.live {
        return Ok(true);
    }
    let cash = pots(d).await?;
    if cash.on(shard) + 1e-9 >= need {
        return Ok(true);
    }
    if let Some(why) = engine::halt_reason(true) {
        return Err(why);
    }
    let Some((from, amount)) = top_up(&cash, shard, need) else { return Err(format!("needs ${need:.2}, ${:.2} in this part of Kalshi", cash.on(shard))) };
    if now() - LAST.load(SeqCst) < 120 {
        return Err("waiting for cash to arrive in this part of Kalshi".into());
    }
    LAST.store(now(), SeqCst);
    let h = hex::encode(&Sha256::digest(format!("move|{from}|{shard}|{}", now_ms()).as_bytes())[..16]);
    let id = format!("{}-{}-4{}-a{}-{}", &h[..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32]);
    kalshi::move_cash(d.keys.as_ref().ok_or("Kalshi is not connected")?, &id, from, shard, amount).await?;
    engine::engine().set_cash(None);
    engine::record(Report { log: vec![format!("Moved ${amount:.2} inside your Kalshi account to where {} bets are paid from.", if shard == kalshi::CRYPTO_SHARD { "crypto" } else { "these" })], ..Default::default() });
    Ok(false)
}

/// Extra edge asked for because of what recent fills really cost.
pub fn hurdle(path: &Path) -> f64 {
    2.0 * db::open(path).ok().and_then(|c| db::slippage(&c, "kalshi")).unwrap_or(0.0).max(0.0) / 10_000.0
}

pub struct Order<'a> {
    pub kind: &'a str,
    pub yes: bool,
    pub price: f64,
    pub contracts: u32,
    pub p_raw: f64,
    pub p_used: f64,
    pub source: &'a str,
    /// Take the price now, all or none if `whole`; otherwise rest at it.
    pub take: Option<bool>,
}

/// Place one bet: the only way an order reaches Kalshi.
pub async fn submit(d: &Desk<'_>, m: &kalshi::Market, o: Order<'_>, r: &mut Report) -> Result<Bet, String> {
    if let Some(why) = engine::halt_reason(d.live) {
        return Err(why);
    }
    let (resting_pays, multiplier) = kalshi::series_fee(d.db, &m.ticker).await?;
    let fee = match o.take {
        Some(_) => gate::taker_fee(o.price, o.contracts, multiplier),
        None if resting_pays => gate::maker_fee(o.price, o.contracts),
        None => 0.0,
    };
    let pulls = engine::pulls();
    let ms = now_ms();
    let mid = m.yes_bid.zip(m.yes_ask).map(|(b, a)| (a + b) / 2.0).map(|x| if o.yes { x } else { 1.0 - x });
    let mut b = Bet {
        id: hex::encode(&Sha256::digest(format!("{}|{}|{}|{}|{ms}", m.ticker, d.live, o.kind, o.yes).as_bytes())[..16]),
        ticker: m.ticker.clone(), event: m.event.clone(), title: m.title.clone(), live: d.live, yes: o.yes, price: o.price, contracts: o.contracts,
        p_raw: o.p_raw, p_used: o.p_used, source: o.source.chars().take(300).collect(), placed_at: now(),
        state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None, kind: o.kind.into(), fee, mid, decided_ms: ms,
    };
    if d.live {
        // Recorded before it is sent, so a lost reply can never lead to a second order.
        b.state = "sending".into();
        save(d.db, &b)?;
        let keys = d.keys.as_ref().ok_or("Kalshi is not connected")?;
        engine::engine().set_cash(None); // about to change
        let style = match o.take {
            Some(true) => Style::AllNow,
            Some(false) => Style::Now,
            None => Style::Rest(now() + rest_secs(o.kind) + 30),
        };
        match kalshi::place(keys, &b.ticker, &b.id, b.yes, b.price, b.contracts, style).await {
            Ok((id, filled)) => {
                b.filled = filled;
                b.state = match (o.take, filled) {
                    (None, _) => "resting",
                    (_, 0) => "cancelled",
                    _ => "filled",
                }.into();
                // News may have broken while the order was on its way.
                if o.take.is_none() && (engine::pulls() != pulls || engine::halt_reason(true).is_some()) {
                    let _ = kalshi::cancel(keys, &id, &b.ticker).await;
                }
                b.order_id = Some(id);
                if b.filled > 0 {
                    record_fill(d, &b);
                }
            }
            Err(e) => {
                // A 4xx is a clear refusal. Anything else may have gone through.
                b.state = if e.starts_with("Kalshi HTTP 4") { "cancelled" } else { "unknown" }.into();
                r.log.push(format!("{}: {e}", b.ticker));
            }
        }
    } else if o.take.is_some() {
        b.state = "filled".into();
        b.filled = b.contracts;
    }
    save(d.db, &b)?;
    r.log.push(line(&b));
    r.changed.push(b.clone());
    Ok(b)
}

/// A paper bet at a price already met in the market. One that was posted pays the
/// smaller fee, if any. It never sends an order, whatever desk it is given.
pub async fn on_paper(d: &Desk<'_>, m: &kalshi::Market, o: Order<'_>, posted: bool, r: &mut Report) -> Result<Bet, String> {
    let d = d.paper();
    let (price, contracts) = (o.price, o.contracts);
    let mut b = submit(&d, m, o, r).await?;
    if posted {
        let (resting_pays, _) = kalshi::series_fee(d.db, &m.ticker).await?;
        b.fee = if resting_pays { gate::maker_fee(price, contracts) } else { 0.0 };
        save(d.db, &b)?;
        r.changed = vec![b.clone()];
    }
    Ok(b)
}

fn line(b: &Bet) -> String {
    format!("{} {} {}× {} at {:.0}¢ · {} · {}", if b.live { "LIVE" } else { "PAPER" }, side(b.yes), b.contracts, b.ticker, b.price * 100.0, b.kind, b.state)
}

/// Judge one probability on paper, and with real money when the strategy may use it.
pub async fn consider(d: &Desk<'_>, m: &kalshi::Market, p_yes: f64, source: &str, r: &mut Report) -> Result<String, String> {
    let on_paper = consider_on(&d.paper(), m, p_yes, source, r).await?;
    if d.live { consider_on(d, m, p_yes, source, r).await } else { Ok(on_paper) }
}

async fn consider_on(d: &Desk<'_>, m: &kalshi::Market, p_yes: f64, source: &str, r: &mut Report) -> Result<String, String> {
    if !p_yes.is_finite() || !(0.0..=1.0).contains(&p_yes) {
        return Err("probability must be between 0 and 1".into());
    }
    let bets = all(d.db)?;
    let (cash, total) = funds(d, &bets).await?;
    let p = gate::calibrate(p_yes, gate::trust(&history(d.db, false)?));
    let pick = match gate::pick(p, m.yes_bid, m.yes_ask, total, hurdle(d.db)) {
        // A real bet may be cut down to its allowance below.
        Ok(x) if x.stake <= cash + 1e-9 || (d.live && cash >= 1.0) => x,
        Ok(x) => return Ok(format!("NO-GO {}: needs ${:.2}, ${cash:.2} available", m.ticker, x.stake)),
        Err(why) => return Ok(format!("NO-GO {}: {why}", m.ticker)),
    };
    let kind = if pick.tail { "tail" } else { "forecast" };
    if let Some(why) = refuse(&bets, m, kind, d.live, &d.held, total, now()) {
        return Ok(format!("NO-GO {}: {why}", m.ticker));
    }
    let contracts = if d.live {
        match grades::grade(kind, &bets).stake(total, engine::engine().trials()) {
            Ok(most) => pick.contracts.min((most.min(cash) / pick.price + 1e-9).floor().max(1.0) as u32),
            Err(why) => return Ok(format!("NO-GO {}: {why}", m.ticker)),
        }
    } else {
        pick.contracts
    };
    if !ready(d, m.shard, pick.price * f64::from(contracts)).await? {
        return Ok(format!("NO-GO {}: cash is on its way inside Kalshi", m.ticker));
    }
    let order = Order { kind, yes: pick.yes, price: pick.price, contracts, p_raw: if pick.yes { p_yes } else { 1.0 - p_yes }, p_used: pick.p, source, take: None };
    Ok(match submit(d, m, order, r).await {
        Ok(b) => line(&b),
        Err(why) => format!("NO-GO {}: {why}", m.ticker),
    })
}

pub fn lag_trust(path: &Path) -> Result<f64, String> {
    Ok(gate::trust(&history(path, true)?))
}

pub struct Priced {
    pub series: &'static str,
    pub market: kalshi::Market,
    pub p: f64,
    pub today: bool,
}

/// Every open daily-high contract with a probability from official weather data.
pub async fn weather(path: &Path) -> (Vec<Priced>, Vec<String>) {
    let (mut out, mut errors) = (vec![], vec![]);
    let cities = futures_util::future::join_all(catalysts::CITIES.iter().map(|city| async move {
        let found = async {
            let forecast = catalysts::forecast(path, city).await?;
            let today = catalysts::read_rest_of_today(&forecast);
            let seen = match &today {
                Some((day, _, offset)) => catalysts::observed(path, city, day, offset).await,
                None => None,
            };
            let mut xs = vec![];
            for m in kalshi::open_markets(path, city.series).await? {
                let Some(day) = kalshi::event_date(&m.event) else { continue };
                let (models, is_today): (Vec<f64>, bool) = if let Some(high) = catalysts::read_high(&forecast, &day) {
                    (FORECAST_SDS.iter().flat_map(|sd| [-1.0, 0.0, 1.0].map(|off| (sd, off))).filter_map(|(sd, off)| gate::high_in_range(high + off, *sd, &m.kind, m.floor, m.cap)).collect(), false)
                } else if let (Some((d, rest, _)), Some(seen)) = (&today, seen) {
                    (if *d == day { [(0.5, 1.0), (1.0, 2.0), (1.5, 3.0), (0.5, 3.0), (1.5, 1.0)].iter().filter_map(|(slack, sd)| gate::high_today(seen, *rest, *slack, *sd, &m.kind, m.floor, m.cap)).collect() } else { vec![] }, true)
                } else {
                    continue;
                };
                let market = m.yes_bid.zip(m.yes_ask).map(|(b, a)| (a + b) / 2.0);
                if let Some(p) = gate::agreed(&models, market) {
                    xs.push(Priced { series: city.series, market: m, p, today: is_today });
                }
            }
            Ok::<_, String>(xs)
        }
        .await;
        (city, found)
    })).await;
    for (city, found) in cities {
        match found {
            Ok(xs) => out.extend(xs),
            Err(e) => errors.push(format!("{} weather: {e}", city.name)),
        }
    }
    (out, errors)
}

pub async fn cycle(d: &Desk<'_>, read: (Vec<Priced>, Vec<String>)) -> Result<Report, String> {
    let mut r = Report::default();
    settle(d, &mut r, false).await?;
    let (priced, errors) = read;
    r.log.extend(errors);
    let taken: Vec<String> = all(d.db)?.into_iter().filter(|b| !b.live).map(|b| b.event).collect();
    let edge = |x: &Priced| x.market.yes_bid.zip(x.market.yes_ask).map_or(-1.0, |(b, a)| (x.p - a).max(b - x.p));
    for city in &catalysts::CITIES {
        let best = priced.iter().filter(|x| x.series == city.series && !taken.contains(&x.market.event) && edge(x) > gate::MIN_EDGE).max_by(|a, b| edge(a).total_cmp(&edge(b)));
        if let Some(x) = best {
            let line = consider(d, &x.market, x.p, "National Weather Service forecast and station readings", &mut r).await?;
            if line.starts_with("NO-GO") {
                r.log.push(line);
            }
        }
    }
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
    /// Every strategy, best growth first.
    pub grades: Vec<Grade>,
}

pub fn state(path: &Path) -> Result<State, String> {
    let bets = all(path)?;
    let h = history(path, false)?;
    let recent = &h[h.len().saturating_sub(gate::CALIBRATION_WINDOW)..];
    Ok(State { grades: grades::all(&bets), brier: gate::brier(recent), trust: gate::trust(&h), resolved: h.len(), paper_cash: paper_cash(&bets), live_pnl: bets.iter().filter(|b| b.live).filter_map(|b| b.pnl).sum(), bets })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn market(status: &str, result: &str, bid: f64, ask: f64) -> kalshi::Market {
        kalshi::Market { ticker: "KXBTCD-X-T1".into(), event: "KXBTCD-X".into(), title: "t".into(), yes_bid: Some(bid), yes_ask: Some(ask), kind: "greater".into(), floor: None, cap: None, status: status.into(), result: result.into(), bid_size: 9.0, ask_size: 9.0, close: 0, shard: 0 }
    }
    fn bet(yes: bool) -> Bet {
        Bet { id: "a".into(), ticker: "KXBTCD-X-T1".into(), event: "E".into(), title: "t".into(), live: false, yes, price: 0.4, contracts: 3, p_raw: 0.7, p_used: 0.7, source: "s".into(), placed_at: 100, state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None, kind: "forecast".into(), fee: 0.0, mid: None, decided_ms: 0 }
    }

    #[test]
    fn moves_only_what_the_next_bets_need() {
        let cash = |a, b| kalshi::Cash { total: a + b, pots: vec![(0, a), (2, b)] };
        assert_eq!(top_up(&cash(6.4, 0.0), 2, 1.05), Some((0, 3.15)));
        assert_eq!(top_up(&cash(6.4, 1.05), 2, 1.05), None);
        assert_eq!(top_up(&cash(1.2, 0.0), 2, 1.05), Some((0, 1.05))); // the bet itself, even past half
        assert_eq!(top_up(&cash(0.9, 0.0), 2, 1.05), None);
        assert_eq!(top_up(&cash(0.2, 5.0), 0, 1.0), Some((2, 2.5)));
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
        let mut quote = Bet { kind: "maker".into(), fee: 0.03, ..bet(true) };
        assert!(update(&mut quote.clone(), &market("active", "", 0.41, 0.45), 161));
        quote.filled = 3;
        quote.state = "filled".into();
        assert!(update(&mut quote, &market("finalized", "no", 0.0, 0.0), 300));
        assert!((quote.pnl.unwrap() + 1.23).abs() < 1e-9);
        assert!(update(&mut old, &market("finalized", "no", 0.0, 0.0), 9999));
        assert_eq!((old.won, old.pnl), (Some(false), Some(0.0)));
    }

    #[test]
    fn refuses_repeats_double_risk_and_bad_days() {
        let m = market("active", "", 0.4, 0.5);
        assert_eq!(refuse(&[], &m, "forecast", false, &[], 10.0, 1000), None);
        assert!(refuse(&[], &market("closed", "", 0.4, 0.5), "forecast", false, &[], 10.0, 1000).is_some());
        assert!(refuse(&[], &m, "forecast", false, &["BTC-USD".into()], 10.0, 1000).is_none()); // allowed by the owner
        let eth = kalshi::Market { ticker: m.ticker.replace("BTC", "ETH"), ..m.clone() };
        assert!(refuse(&[], &eth, "forecast", false, &["ETH-USD".into()], 10.0, 1000).is_some());
        let mut same = bet(true);
        same.event = m.event.clone();
        assert!(refuse(&[same], &m, "forecast", false, &[], 10.0, 1000).is_some());
        assert!(refuse(&vec![bet(true); MAX_OPEN], &m, "forecast", false, &[], 10.0, 1000).is_some());
        let mut lost = bet(true);
        (lost.state, lost.pnl, lost.resolved_at) = ("resolved".into(), Some(-1.2), Some(900));
        assert!(refuse(&[lost.clone()], &m, "forecast", false, &[], 10.0, 1000).is_some());
        assert_eq!(refuse(&[lost], &m, "forecast", true, &[], 10.0, 1000), None);
        let mut lost_reply = bet(true);
        (lost_reply.live, lost_reply.state) = (true, "unknown".into());
        assert!(refuse(&[lost_reply], &m, "forecast", true, &[], 10.0, 1000).is_some());
    }

    #[test]
    fn paper_bets_on_two_coins_a_quarter_hour() {
        let on = |t: &str, state: &str| { let mut b = bet(true); (b.ticker, b.event, b.state, b.kind, b.live) = (t.into(), t.into(), state.into(), "post".into(), false); b };
        let at = |t: &str| { let mut m = market("active", "", 0.4, 0.5); (m.ticker, m.event) = (t.into(), t.into()); m };
        let two = vec![on("KXBTC15M-26DEC281045-45", "filled"), on("KXETH15M-26DEC281045-45", "filled")];
        let no = |b: &[Bet], t: &str, live| refuse(b, &at(t), "poly", live, &[], 100.0, 1000).is_some_and(|w| w.contains("2 coins"));
        assert!(no(&two, "KXSOL15M-26DEC281045-45", false));
        assert!(!no(&two, "KXBTC15M-26DEC281045-45", false)); // a coin already in
        assert!(!no(&two, "KXSOL15M-26DEC281100-00", false)); // the next quarter
        assert!(!no(&two[..1], "KXSOL15M-26DEC281045-45", false));
        assert!(!no(&two, "KXBTCD-26DEC2811-T100", false)); // not a quarter-hour contract
        assert!(!no(&two, "KXSOL15M-26DEC281045-45", true)); // paper only
        assert!(!no(&[on("KXBTC15M-26DEC281045-45", "cancelled"), two[1].clone()], "KXSOL15M-26DEC281045-45", false));
    }
}
