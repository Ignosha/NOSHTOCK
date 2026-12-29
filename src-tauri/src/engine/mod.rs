//! The always-on engine. It streams prices, watches for trouble and runs the
//! strategies, whether or not the window is showing. It places orders only
//! while the app keeps renewing its permission; otherwise it just watches.

pub mod arb_scanner;
pub mod crypto_breakout;
pub mod cross;
pub mod crypto_lag_sniper;
pub mod futures;
pub mod hot_path;
pub mod liquidity_farmer;
pub mod maker;
pub mod regime;
pub mod tail_sniper;
pub mod trials;
pub mod ws_state;

use crate::events::{self, Desk, Report};
use crate::feeds::{crypto, get, kalshi, now, shock_watcher};
use crate::{db, gate, host, ledger};
use regime::Kind;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;
use ws_state::{now_ms, Live, BASE, COINBASE, KALSHI, KRAKEN, KRAKEN_FUTURES};

/// How long the app's permission to trade lasts without being renewed.
const LEASE: i64 = 15 * 60;

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// Autopilot is running and nothing has halted it.
    pub active: bool,
    pub live: bool,
    /// Spread capture, arbitrage, lag, tail and incentive orders are allowed.
    pub edges: bool,
    /// Trade futures automatically, and whether with real money.
    pub futures: bool,
    pub futures_live: bool,
    /// Rest cheap orders for Kalshi's reward money. Off: they bet on long shots with
    /// no forecast, no reward was ever seen, and the search used up Kalshi's request limit.
    #[serde(default)]
    pub rewards: bool,
    /// Bitcoin futures also follow the 20-day average, as the Robinhood side does.
    #[serde(default)]
    pub early: bool,
    /// The person chose to let unproven strategies place $1 real bets.
    #[serde(default)]
    pub trials: bool,
    pub other_equity: f64,
    pub held: Vec<String>,
    pub pairs: Vec<String>,
    #[serde(skip)]
    until: i64,
}

#[derive(Serialize, Clone)]
pub struct Opp {
    pub at: i64,
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub status: String,
    pub audit: Vec<String>,
}

#[derive(Default)]
pub struct Engine {
    live: RwLock<Live>,
    cfg: RwLock<Config>,
    keys: RwLock<Option<kalshi::Keys>>,
    opps: RwLock<Vec<Opp>>,
    farms: RwLock<Vec<liquidity_farmer::Farm>>,
    notes: RwLock<BTreeMap<&'static str, String>>,
    perps: RwLock<Vec<futures::Perp>>,
    /// Kalshi cash and when it was read, so a fast order does not wait for it.
    cash: RwLock<Option<(i64, crate::feeds::kalshi::Cash)>>,
}

static ENGINE: OnceLock<Engine> = OnceLock::new();
static PULLS: AtomicU64 = AtomicU64::new(0);

pub fn engine() -> &'static Engine {
    ENGINE.get_or_init(Engine::default)
}

fn read<T>(l: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    l.read().unwrap_or_else(|e| e.into_inner())
}
fn write<T>(l: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    l.write().unwrap_or_else(|e| e.into_inner())
}

impl Engine {
    pub fn live(&self) -> RwLockReadGuard<'_, Live> {
        read(&self.live)
    }
    pub fn live_mut(&self) -> RwLockWriteGuard<'_, Live> {
        write(&self.live)
    }
    pub fn keys(&self) -> Option<kalshi::Keys> {
        read(&self.keys).clone()
    }
    pub fn set_keys(&self, k: Option<kalshi::Keys>) {
        *write(&self.keys) = k;
    }
    pub fn early(&self) -> bool {
        read(&self.cfg).early
    }
    pub fn trials(&self) -> bool {
        read(&self.cfg).trials
    }
    pub fn rewards(&self) -> bool {
        read(&self.cfg).rewards
    }
    /// The app has sent its settings since this start. Until then every switch reads as off.
    pub fn knows_settings(&self) -> bool {
        read(&self.cfg).until > 0
    }
    pub fn running(&self) -> bool {
        let c = read(&self.cfg);
        c.active && c.until > now()
    }
    /// The order desk, only while trading is allowed.
    pub fn desk<'a>(&self, db: &'a Path) -> Option<Desk<'a>> {
        let c = read(&self.cfg).clone();
        (c.active && c.edges && c.until > now()).then(|| Desk { db, live: c.live, keys: self.keys(), other_equity: c.other_equity, held: c.held })
    }
    /// None when automatic futures are off, otherwise whether they use real money.
    pub fn futures_mode(&self) -> Option<bool> {
        let c = read(&self.cfg);
        (c.active && c.futures && c.until > now()).then_some(c.futures_live)
    }
    pub fn holds(&self, coin: &str) -> bool {
        read(&self.cfg).held.iter().any(|h| h.trim_end_matches("-USD") == coin)
    }
    pub fn set_perps(&self, p: Vec<futures::Perp>) {
        *write(&self.perps) = p;
    }
    pub fn cash(&self) -> Option<crate::feeds::kalshi::Cash> {
        self.last_cash(15_000)
    }
    /// The last reading, if it is no older than this.
    pub fn last_cash(&self, age: i64) -> Option<crate::feeds::kalshi::Cash> {
        read(&self.cash).as_ref().filter(|c| now_ms() - c.0 <= age).map(|c| c.1.clone())
    }
    /// `None` marks the last reading as out of date without forgetting it.
    pub fn set_cash(&self, c: Option<crate::feeds::kalshi::Cash>) {
        let mut held = write(&self.cash);
        match (c, held.as_mut()) {
            (Some(c), _) => *held = Some((now_ms(), c)),
            (None, Some(old)) => old.0 = old.0.min(now_ms() - 15_001),
            (None, None) => {}
        }
    }
    pub fn note(&self, what: &'static str, text: impl Into<String>) {
        write(&self.notes).insert(what, text.into());
    }
    pub fn set_farms(&self, f: Vec<liquidity_farmer::Farm>) {
        *write(&self.farms) = f;
    }
    /// Add an opportunity, or update the one already listed under this title.
    pub fn opp(&self, kind: &str, title: impl Into<String>, detail: String, status: String) {
        let title = title.into();
        let mut all = write(&self.opps);
        let mut o = match all.iter().position(|o| o.kind == kind && o.title == title) {
            Some(i) => all.remove(i),
            None => Opp { at: 0, kind: kind.into(), title, detail: String::new(), status: String::new(), audit: vec![] },
        };
        if o.status != status {
            o.audit.push(format!("{} · {detail} · {status}", now()));
        }
        (o.at, o.detail, o.status) = (now(), detail, status);
        all.insert(0, o);
        all.truncate(60);
    }
}

/// Why new orders are stopped, if they are. This is the dead man's switch.
pub fn halt_reason(kalshi_too: bool) -> Option<String> {
    engine().live().silent(kalshi_too, now_ms())
}
pub fn pulls() -> u64 {
    PULLS.load(Ordering::SeqCst)
}

fn say(text: &str) {
    host::emit("engine-log", text.to_string());
}
fn log(payload: Value) {
    if let Some(db) = host::db_path() {
        let _ = ledger::append(&db.with_file_name("ledger.jsonl"), payload.to_string());
    }
}

/// Write what a pass did to the ledger and the log.
pub fn record(r: Report) {
    for b in &r.changed {
        log(json!({"kind": "event-contract", "bet": b}));
    }
    for l in &r.log {
        say(l);
    }
}

/// Pull every resting order now. Safe to call from anywhere.
pub fn pull(why: &str) {
    PULLS.fetch_add(1, Ordering::SeqCst);
    let why = why.to_string();
    host::spawn(async move {
        let Some(path) = host::db_path() else { return };
        let result = events::cancel_resting(&path, engine().keys()).await;
        if let Ok((0, 0)) = result {
            return;
        }
        let text = match &result {
            Ok((n, 0)) => format!("Pulled {n} resting order(s): {why}"),
            Ok((n, bad)) => format!("Pulled {n} order(s), {bad} could not be cancelled and will expire: {why}"),
            Err(e) => format!("Could not pull orders ({e}): {why}"),
        };
        say(&text);
        log(json!({"kind": "orders-pulled", "why": why, "result": text}));
        host::notify(&text);
    });
}

/// Four checks a second. Trips once when a feed goes quiet, then keeps trying
/// until nothing is left resting.
async fn supervise() {
    let (mut was_up, mut retry_at) = (false, 0);
    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        match halt_reason(engine().keys().is_some()) {
            None => {
                if !was_up {
                    say("All live feeds are connected. New orders are allowed.");
                }
                was_up = true;
            }
            Some(why) => {
                if was_up {
                    say(&format!("Dead man's switch: {why}. New orders are stopped."));
                    log(json!({"kind": "dead-mans-switch", "why": why}));
                }
                if was_up || (retry_at > 0 && now() >= retry_at) {
                    pull(&why);
                    retry_at = now() + 10;
                }
                was_up = false;
            }
        }
    }
}

async fn regimes(db: PathBuf) {
    loop {
        for c in BASE {
            let url = format!("https://api.exchange.coinbase.com/products/{c}-USD/candles?granularity=3600");
            let state = get(&db, &url, 50).await.ok().map(|v| crypto::read_candles(&v)).filter(|b| b.last().is_some_and(|x| now() - x[0] as i64 <= 2 * 3600));
            match &state {
                Some(b) => engine().live_mut().hourly.insert(c.into(), b.clone()),
                None => engine().live_mut().hourly.remove(c),
            };
            let state = state.and_then(|b| regime::classify(&b));
            let before = {
                let mut l = engine().live_mut();
                let before = l.regimes.get(c).map(|r| r.kind);
                match state {
                    Some(s) => l.regimes.insert(c.into(), s),
                    None => l.regimes.remove(c),
                };
                before
            };
            if c == "BTC" && state.map(|s| s.kind) == Some(Kind::Shock) && before != Some(Kind::Shock) {
                pull("Bitcoin volatility shock");
            }
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

/// Spread capture and incentive farming share one slow loop.
async fn quotes(db: PathBuf) {
    let mut farm_at = 0;
    loop {
        tokio::time::sleep(Duration::from_secs(20)).await;
        if !engine().rewards() {
            engine().note("farm", "off: no reward was ever seen for these orders");
        }
        let desk = engine().desk(&db);
        let mut r = Report::default();
        if let Some(d) = &desk {
            // A longer pass is running; it settles orders too.
            let Ok(_one) = events::LOCK.try_lock() else { continue };
            if let Err(e) = events::settle(d, &mut r, true).await {
                r.log.push(e);
            }
            engine().note("maker", maker::pass(d, &mut r).await.unwrap_or_else(|e| e));
            if engine().rewards() && now() - farm_at >= 120 {
                farm_at = now();
                if let Err(e) = liquidity_farmer::pass(Some(d), &db, &mut r).await {
                    engine().note("farm", e);
                }
            }
        } else {
            engine().note("maker", "off until Autopilot is running");
            if engine().rewards() && now() - farm_at >= 300 {
                farm_at = now();
                if let Err(e) = liquidity_farmer::pass(None, &db, &mut r).await {
                    engine().note("farm", e);
                }
            }
        }
        record(r);
    }
}

/// Wake the page on a steady beat: a hidden window's own timers slow down.
/// Also flags sharp global moves, and stops the Mac from idling to sleep.
async fn beat() {
    #[cfg(target_os = "macos")]
    let mut awake: Option<std::process::Child> = None;
    let mut moved = std::collections::HashMap::<&str, i64>::new();
    let mut n = 0u64;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        n += 1;
        host::emit("engine-tick", ());
        for c in BASE {
            let m = engine().live().global_move(c, now_ms());
            if m.is_some_and(|m| m >= 0.0035) && now() - moved.get(c).copied().unwrap_or(0) > 60 {
                moved.insert(c, now());
                engine().opp("Lead-lag", c, format!("global price up {:.2}% in 10s", m.unwrap_or(0.0) * 100.0), "checking Robinhood's quote".into());
                host::emit("spot-move", c);
            }
        }
        #[cfg(target_os = "macos")]
        if n % 30 == 0 {
            if engine().running() {
                if awake.is_none() {
                    awake = std::process::Command::new("/usr/bin/caffeinate").args(["-i", "-w", &std::process::id().to_string()]).spawn().ok();
                }
            } else if let Some(mut c) = awake.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }
}

pub fn start(db: PathBuf) -> Result<(), String> {
    db::open(&db)?;
    // The build links more than one user of rustls, so the choice is explicit.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    host::spawn(async {
        engine().set_keys(host::keys());
    });
    for name in [COINBASE, KRAKEN, KRAKEN_FUTURES, KALSHI] {
        host::spawn(ws_state::keep(name));
    }
    host::spawn(supervise());
    host::spawn(beat());
    host::spawn(regimes(db.clone()));
    host::spawn(quotes(db.clone()));
    host::spawn(shock_watcher::run(db.clone()));
    host::spawn(arb_scanner::run(db.clone()));
    host::spawn(tail_sniper::run(db.clone()));
    host::spawn(crypto_lag_sniper::run(db.clone()));
    host::spawn(trials::run(db.clone()));
    host::spawn(trials::news(db.clone()));
    host::spawn(cross::run(db.clone()));
    host::spawn(hot_path::run(db.clone()));
    host::spawn(futures::run(db.clone()));
    host::spawn(crypto_breakout::run(db));
    Ok(())
}

/// Before quitting: leave nothing resting that nobody is watching.
pub fn stop() {
    let Some(path) = host::db_path() else { return };
    let _ = host::block_on(async { tokio::time::timeout(Duration::from_secs(4), events::cancel_resting(&path, engine().keys())).await });
}

pub fn set_config(mut c: Config) {
    c.until = now() + LEASE;
    let (stopped, pairs) = {
        let mut old = write(&engine().cfg);
        let on = |c: &Config| c.active && c.edges;
        let stopped = on(&old) && (!on(&c) || old.live != c.live);
        let pairs = (old.pairs != c.pairs).then(|| c.pairs.clone());
        *old = c;
        (stopped, pairs)
    };
    if stopped {
        pull("Trading was stopped or switched");
    }
    if let (Some(pairs), Some(db)) = (pairs, host::db_path()) {
        host::spawn(crypto_breakout::set_coins(db, pairs));
    }
}

/// Checks on a crypto buy that need the live streams.
pub fn crypto_checks(coin: &str, robinhood: Option<f64>) -> Vec<gate::Check> {
    let at = now_ms();
    let mut l = engine().live_mut();
    if let Some(p) = robinhood {
        l.broker.insert(coin.into(), (at, p));
    }
    let shock = l.shocks.get("crypto").filter(|s| s.0 > now()).map(|s| s.1.clone());
    let mut out = vec![gate::Check { id: "cNews".into(), label: "Breaking crypto news".into(), value: shock.clone().unwrap_or_else(|| "none".into()), limit: "none".into(), ok: shock.is_none(), reason: "New buys wait 30 minutes after a burst of alarming headlines.".into() }];
    if let Some(lead) = l.lead(coin, at) {
        out.push(gate::Check { id: "cLead".into(), label: "Global price against Robinhood".into(), value: format!("{:+.2}%", lead * 100.0), limit: "> −0.35%".into(), ok: lead > -0.0035, reason: "Below this, Robinhood's price has not caught up with a fall elsewhere.".into() });
    }
    out
}

#[derive(Serialize)]
struct FeedView {
    name: &'static str,
    age_ms: Option<i64>,
    latency_ms: Option<i64>,
    note: String,
    primary: bool,
}
#[derive(Serialize)]
struct CoinView {
    coin: String,
    price: Option<f64>,
    regime: Option<&'static str>,
    volatility: Option<f64>,
    hurst: Option<f64>,
    share: Option<f64>,
    drift: Option<f64>,
    lead: Option<f64>,
}
#[derive(Serialize)]
pub struct Status {
    running: bool,
    live: bool,
    halted: Option<String>,
    feeds: Vec<FeedView>,
    coins: Vec<CoinView>,
    prices: BTreeMap<String, f64>,
    slippage_robinhood: Option<f64>,
    slippage_kalshi: Option<f64>,
    /// Average milliseconds from decision to confirmed fill.
    speed_robinhood: Option<f64>,
    speed_kalshi: Option<f64>,
    brier: Option<f64>,
    trust: f64,
    resolved: usize,
    notes: BTreeMap<&'static str, String>,
    opportunities: Vec<Opp>,
    farms: Vec<liquidity_farmer::Farm>,
    shocks: Vec<String>,
    perps: Vec<futures::Perp>,
    futures: Vec<futures::Position>,
    futures_paper: f64,
    pairs: Vec<cross::Pair>,
    pair_record: cross::Record,
}

pub fn status(path: &Path) -> Result<Status, String> {
    let conn = db::open(path)?;
    let h = db::history(&conn, false)?;
    let mut futures = futures::all(&conn)?;
    let futures_paper = futures::paper_cash(&futures);
    futures.truncate(30);
    let mut pairs = cross::all(&conn)?;
    let pair_record = cross::summary(&pairs);
    pairs.truncate(12);
    let has_keys = engine().keys().is_some();
    let halted = halt_reason(has_keys);
    let at = now_ms();
    let l = engine().live();
    let feeds = [COINBASE, KRAKEN, KRAKEN_FUTURES, KALSHI, shock_watcher::NOAA, shock_watcher::FRED, shock_watcher::GDELT].into_iter().map(|name| {
        let f = l.feeds.get(name).cloned().unwrap_or_default();
        FeedView { name, age_ms: (f.last_ms > 0).then_some(at - f.last_ms), latency_ms: f.latency_ms, note: if name == KALSHI && !has_keys { "needs your Kalshi key".into() } else { f.note }, primary: name == COINBASE || name == KRAKEN || (name == KALSHI && has_keys) }
    }).collect();
    let coins = BASE.iter().map(|c| CoinView {
        coin: c.to_string(),
        price: l.price(COINBASE, c),
        regime: l.regimes.get(*c).map(|r| r.kind.name()),
        volatility: l.regimes.get(*c).map(|r| r.vol),
        hurst: l.regimes.get(*c).map(|r| r.hurst),
        share: l.books.get(*c).and_then(|b| b.share()),
        drift: l.global_move(c, at),
        lead: l.lead(c, at),
    }).collect();
    // A price is only given while its stream is alive.
    let prices = if l.silent(false, at).is_none() { l.books.iter().filter_map(|(c, b)| Some((c.clone(), b.mid()?))).collect() } else { BTreeMap::new() };
    let shocks = l.shocks.values().filter(|s| s.0 > now()).map(|s| s.1.clone()).collect();
    drop(l);
    Ok(Status {
        running: engine().running(),
        live: read(&engine().cfg).live,
        halted,
        feeds,
        coins,
        prices,
        slippage_robinhood: db::slippage(&conn, "robinhood"),
        slippage_kalshi: db::slippage(&conn, "kalshi"),
        speed_robinhood: db::speed(&conn, "robinhood"),
        speed_kalshi: db::speed(&conn, "kalshi"),
        brier: gate::brier(&h[h.len().saturating_sub(gate::CALIBRATION_WINDOW)..]),
        trust: gate::trust(&h),
        resolved: h.len(),
        notes: read(&engine().notes).clone(),
        opportunities: read(&engine().opps).clone(),
        farms: read(&engine().farms).clone(),
        shocks,
        perps: read(&engine().perps).clone(),
        futures,
        futures_paper,
        pairs,
        pair_record,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Connects to the real services. Run by hand or by the "Live feeds" check.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_feeds() {
        let db = std::env::temp_dir().join(format!("noshtock-live-{}.db", std::process::id()));
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        db::open(&db).unwrap();
        for name in [COINBASE, KRAKEN, KRAKEN_FUTURES] {
            tokio::spawn(ws_state::keep(name));
        }
        crypto_breakout::set_coins(db.clone(), ["BTC", "ETH", "SOL", "XRP", "DOGE", "AVAX", "LINK", "LTC"].map(String::from).to_vec()).await;
        tokio::spawn(crypto_breakout::run(db.clone()));
        tokio::spawn(shock_watcher::run(db.clone()));
        tokio::spawn(arb_scanner::run(db.clone()));
        tokio::spawn(crypto_lag_sniper::run(db.clone()));
        tokio::spawn(hot_path::run(db.clone()));
        tokio::spawn(futures::run(db.clone()));
        tokio::spawn(regimes(db.clone()));
        tokio::time::sleep(Duration::from_secs(75)).await;
        let mut bad = vec![];
        let mut check = |name: &str, ok: bool, detail: String| {
            println!("{} {name}: {detail}", if ok { "OK  " } else { "FAIL" });
            if !ok {
                bad.push(name.to_string());
            }
        };
        let s = serde_json::to_value(status(&db).unwrap()).unwrap();
        for f in s["feeds"].as_array().unwrap() {
            let name = f["name"].as_str().unwrap();
            check(name, name == KALSHI || name == shock_watcher::GDELT || f["age_ms"].as_i64().is_some_and(|a| a < 120_000), format!("age {} ms, ping {} ms {}", f["age_ms"], f["latency_ms"], f["note"]));
        }
        for c in s["coins"].as_array().unwrap() {
            check(c["coin"].as_str().unwrap(), c["price"].is_number() && c["share"].is_number(), format!("price {} buyers {} drift {}", c["price"], c["share"], c["drift"]));
        }
        println!("     funding {:?}", engine().live().funding);
        for (k, v) in s["notes"].as_object().unwrap() {
            println!("     {k}: {v}");
        }
        println!("     opportunities {}", s["opportunities"]);
        match crypto::report(&db, "ETH", Some(0.08), 0.0095, false).await {
            Ok(r) => check("crypto report", r.checks.iter().all(|c| c.value != "unfilled"), format!("{:?}", r.checks.iter().map(|c| format!("{}={}", c.id, c.value)).collect::<Vec<_>>())),
            Err(e) => check("crypto report", false, e),
        }
        let (priced, errors) = events::weather(&db).await;
        let two_sided = priced.iter().filter(|x| x.market.yes_bid.is_some() && x.market.yes_ask.is_some()).count();
        check("weather", !priced.is_empty(), format!("{} contracts, {two_sided} quoted both ways, {} for today, errors {errors:?}", priced.len(), priced.iter().filter(|x| x.today).count()));
        for x in priced.iter().take(8) {
            println!("     {} {}: ours {:.0}% bid {:?} ask {:?}", x.market.ticker, x.market.kind, x.p * 100.0, x.market.yes_bid, x.market.yes_ask);
        }
        match kalshi::programs(&db).await {
            Ok(p) => check("incentives", !p.is_empty(), format!("{} programs, first {:?}", p.len(), p.first())),
            Err(e) => check("incentives", false, e),
        }
        let mut r = Report::default();
        match liquidity_farmer::pass(None, &db, &mut r).await {
            Ok(()) => println!("     farms {:?}", read(&engine().farms).iter().take(3).collect::<Vec<_>>()),
            Err(e) => check("farming", false, e),
        }
        if let Ok(ms) = kalshi::open_markets(&db, "KXBTC15M").await {
            let bars: Vec<regime::Bar> = engine().live().bars.get("BTC").map(|b| b.iter().rev().take(30).copied().collect()).unwrap_or_default();
            let (spot, variance) = (engine().live().price(COINBASE, "BTC"), regime::gk_variance(&bars));
            check("crypto pot", !ms.is_empty() && ms.iter().all(|m| m.shard == kalshi::CRYPTO_SHARD), format!("{:?}", ms.iter().map(|m| m.shard).collect::<Vec<_>>()));
            for m in &ms {
                let p = spot.zip(variance).and_then(|(s, v)| crypto_lag_sniper::yes_chance(m, s, v / 60.0, m.close - now()));
                println!("     15-minute model {p:?} against bid {:?} ask {:?}, {}s left, spot {spot:?} strike {:?}", m.yes_bid, m.yes_ask, m.close - now(), m.floor);
            }
        }
        match crate::feeds::polymarket::search(&db, "bitcoin").await {
            Ok(o) => check("Polymarket", !o.is_empty(), format!("{} questions, first {:?}", o.len(), o.first())),
            Err(e) => check("Polymarket", false, e),
        }
        match futures::markets().await {
            Ok(ms) => {
                let btc = ms.iter().find(|m| futures::coin_of(&m.ticker) == Some("BTC"));
                let spot = engine().live().price(COINBASE, "BTC").unwrap_or(0.0);
                check("futures", btc.is_some_and(|m| (m.bid / m.unit / spot - 1.0).abs() < 0.01), format!("{} markets, spot {spot:.0}, {btc:?}", ms.len()));
                println!("     others: {:?}", ms.iter().map(|m| m.ticker.as_str()).take(25).collect::<Vec<_>>());
                if let Some(m) = btc {
                    let trend = futures::read_trend(&db).await;
                    check("futures trend", trend.is_ok(), format!("{trend:?}"));
                    // What the plan would do right now, on paper; a plain test order when it would wait.
                    let forced = trend.ok().and_then(|t| futures::idea(&t, true)).unwrap_or(futures::Idea { long: true, stop: 0.01, target: 0.03, why: "Test on paper", trend: false });
                    let asked = (!forced.trend).then_some(5.0);
                    match futures::open(&db, m, &forced, false, asked).await {
                        Ok(t) => {
                            println!("     {t}");
                            let id = futures::all(&db::open(&db).unwrap()).unwrap()[0].id.clone();
                            let done = futures::close(&db, &id, "test").await;
                            check("paper futures round trip", done.is_ok(), format!("{done:?}"));
                        }
                        Err(e) => check("paper futures round trip", false, e),
                    }
                }
            }
            Err(e) => check("futures", false, e),
        }
        let at = now();
        match kalshi::page(&db, &format!("limit=1000&mve_filter=exclude&min_close_ts={at}&max_close_ts={}", at + 86_400)).await {
            Ok((ms, cursor)) => {
                let mut kinds = BTreeMap::<String, usize>::new();
                for m in &ms {
                    *kinds.entry(format!("{}/{}", m.status, m.kind)).or_default() += 1;
                }
                println!("     closing within a day: {} on page one, more {}, {kinds:?}", ms.len(), !cursor.is_empty());
            }
            Err(e) => check("day list", false, e),
        }
        for s in ["KXBTC15M", "KXBTCD"] {
            match kalshi::open_markets(&db, s).await {
                Ok(m) => check(s, m.iter().any(|m| m.close > now() && !m.kind.is_empty()), format!("{} open, first {:?}", m.len(), m.first())),
                Err(e) => check(s, false, e),
            }
        }
        for (name, url) in [("Kalshi", "https://external-api.kalshi.com/trade-api/v2/exchange/status"), ("Coinbase", "https://api.exchange.coinbase.com/time")] {
            let mut ms = vec![];
            for _ in 0..6 {
                let t = std::time::Instant::now();
                let _ = crate::feeds::get_now(url).await;
                ms.push(t.elapsed().as_millis());
            }
            println!("     {name} request times, first includes connecting: {ms:?} ms");
        }
        let m = macro_line(&db).await;
        check("FRED", !m.contains("None"), m);
        assert!(bad.is_empty(), "not working: {bad:?}");
    }

    async fn macro_line(db: &Path) -> String {
        let m = crate::feeds::catalysts::macro_data(db).await;
        format!("inflation {:?} fed funds {:?} unemployment {:?}", m.cpi_yoy, m.fed_funds, m.unemployment)
    }
}
