//! The always-on engine. It streams prices, watches for trouble and runs the
//! strategies, whether or not the window is showing. It places orders only
//! while the app keeps renewing its permission; otherwise it just watches.

pub mod arb_scanner;
pub mod crypto_breakout;
pub mod crypto_lag_sniper;
pub mod liquidity_farmer;
pub mod maker;
pub mod regime;
pub mod tail_sniper;
pub mod ws_state;

use crate::events::{self, Desk, Report};
use crate::feeds::{crypto, get, kalshi, now, shock_watcher};
use crate::{db, gate};
use regime::Kind;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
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
}

static ENGINE: OnceLock<Engine> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static PULLS: AtomicU64 = AtomicU64::new(0);

pub fn engine() -> &'static Engine {
    ENGINE.get_or_init(Engine::default)
}
pub fn app() -> Option<&'static AppHandle> {
    APP.get()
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
    pub fn running(&self) -> bool {
        let c = read(&self.cfg);
        c.active && c.until > now()
    }
    /// The order desk, only while trading is allowed.
    pub fn desk<'a>(&self, db: &'a Path) -> Option<Desk<'a>> {
        let c = read(&self.cfg).clone();
        (c.active && c.edges && c.until > now()).then(|| Desk { db, live: c.live, keys: self.keys(), other_equity: c.other_equity, held: c.held })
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
    if let Some(a) = app() {
        let _ = a.emit("engine-log", text);
    }
}
fn ledger(payload: Value) {
    if let Some(a) = app() {
        let _ = crate::append_record(a, payload.to_string());
    }
}

/// Write what a pass did to the ledger and the log.
pub fn record(r: Report) {
    for b in &r.changed {
        ledger(json!({"kind": "event-contract", "bet": b}));
    }
    for l in &r.log {
        say(l);
    }
}

/// Pull every resting order now. Safe to call from anywhere.
pub fn pull(why: &str) {
    PULLS.fetch_add(1, Ordering::SeqCst);
    let why = why.to_string();
    tauri::async_runtime::spawn(async move {
        let Some(Ok(path)) = app().map(crate::db_path) else { return };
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
        ledger(json!({"kind": "orders-pulled", "why": why, "result": text}));
        notify(&text);
    });
}

fn notify(text: &str) {
    use tauri_plugin_notification::NotificationExt;
    if let Some(a) = app() {
        let _ = a.notification().builder().title("NOSHTOCK").body(text).show();
    }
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
                    ledger(json!({"kind": "dead-mans-switch", "why": why}));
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
            let state = get(&db, &url, 50).await.ok().map(|v| crypto::read_candles(&v)).filter(|b| b.last().is_some_and(|x| now() - x[0] as i64 <= 2 * 3600)).and_then(|b| regime::classify(&b));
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
        let desk = engine().desk(&db);
        let mut r = Report::default();
        if let Some(d) = &desk {
            // A longer pass is running; it settles orders too.
            let Ok(_one) = events::LOCK.try_lock() else { continue };
            if let Err(e) = events::settle(d, &mut r, true).await {
                r.log.push(e);
            }
            engine().note("maker", maker::pass(d, &mut r).await.unwrap_or_else(|e| e));
            if now() - farm_at >= 60 {
                farm_at = now();
                if let Err(e) = liquidity_farmer::pass(Some(d), &db, &mut r).await {
                    engine().note("farm", e);
                }
            }
        } else {
            engine().note("maker", "off until Autopilot is running");
            if now() - farm_at >= 300 {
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
        let Some(a) = app() else { continue };
        if n % 5 == 0 {
            let _ = a.emit("engine-tick", ());
        }
        for c in BASE {
            let m = engine().live().global_move(c, now_ms());
            if m.is_some_and(|m| m >= 0.0035) && now() - moved.get(c).copied().unwrap_or(0) > 60 {
                moved.insert(c, now());
                engine().opp("Lead-lag", c, format!("global price up {:.2}% in 10s", m.unwrap_or(0.0) * 100.0), "checking Robinhood's quote".into());
                let _ = a.emit("spot-move", c);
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

pub fn start(handle: AppHandle) -> Result<(), String> {
    let db = crate::db_path(&handle)?;
    db::open(&db)?;
    // The build links more than one user of rustls, so the choice is explicit.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = APP.set(handle);
    let spawn = |f: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>| {
        tauri::async_runtime::spawn(f);
    };
    spawn(Box::pin(async {
        engine().set_keys(crate::kalshi_keys().ok().flatten());
    }));
    for name in [COINBASE, KRAKEN, KRAKEN_FUTURES, KALSHI] {
        spawn(Box::pin(ws_state::keep(name)));
    }
    spawn(Box::pin(supervise()));
    spawn(Box::pin(beat()));
    spawn(Box::pin(regimes(db.clone())));
    spawn(Box::pin(quotes(db.clone())));
    spawn(Box::pin(shock_watcher::run(db.clone())));
    spawn(Box::pin(arb_scanner::run(db.clone())));
    spawn(Box::pin(tail_sniper::run(db.clone())));
    spawn(Box::pin(crypto_lag_sniper::run(db.clone())));
    spawn(Box::pin(crypto_breakout::run(db)));
    Ok(())
}

/// Before quitting: leave nothing resting that nobody is watching.
pub fn stop() {
    let Some(Ok(path)) = app().map(crate::db_path) else { return };
    let _ = tauri::async_runtime::block_on(async { tokio::time::timeout(Duration::from_secs(4), events::cancel_resting(&path, engine().keys())).await });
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
    if let (Some(pairs), Some(Ok(db))) = (pairs, app().map(crate::db_path)) {
        tauri::async_runtime::spawn(crypto_breakout::set_coins(db, pairs));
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
    brier: Option<f64>,
    trust: f64,
    resolved: usize,
    notes: BTreeMap<&'static str, String>,
    opportunities: Vec<Opp>,
    farms: Vec<liquidity_farmer::Farm>,
    shocks: Vec<String>,
}

pub fn status(path: &Path) -> Result<Status, String> {
    let conn = db::open(path)?;
    let h = db::history(&conn, false)?;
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
        brier: gate::brier(&h[h.len().saturating_sub(gate::CALIBRATION_WINDOW)..]),
        trust: gate::trust(&h),
        resolved: h.len(),
        notes: read(&engine().notes).clone(),
        opportunities: read(&engine().opps).clone(),
        farms: read(&engine().farms).clone(),
        shocks,
    })
}
