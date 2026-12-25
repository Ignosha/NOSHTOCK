//! NOSHTOCK's Kalshi engine for a small Linux server: no window, no Claude.
//! It trades on paper unless NOSHTOCK_LIVE=1 and a Kalshi key are both set.
//! Robinhood stays with the desktop app, which holds that sign-in.
#![allow(dead_code)]

#[path = "../../src-tauri/src/db.rs"]
mod db;
#[path = "../../src-tauri/src/engine/mod.rs"]
mod engine;
#[path = "../../src-tauri/src/events.rs"]
mod events;
#[path = "../../src-tauri/src/feeds/mod.rs"]
mod feeds;
#[path = "../../src-tauri/src/gate.rs"]
mod gate;
#[path = "../../src-tauri/src/grades.rs"]
mod grades;
mod host;
#[path = "../../src-tauri/src/ledger.rs"]
mod ledger;

use std::time::Duration;

fn config(live: bool) -> engine::Config {
    let mut c = engine::Config::default();
    c.active = true;
    c.edges = true;
    c.live = live;
    // Money held outside Kalshi. Bets are sized against the whole.
    c.other_equity = std::env::var("NOSHTOCK_OTHER_EQUITY").ok().and_then(|x| x.parse().ok()).unwrap_or(5.0);
    c.futures = true;
    c.early = true;
    c.futures_live = live && std::env::var("NOSHTOCK_FUTURES_LIVE").as_deref() == Ok("1");
    // Coins held elsewhere, so the same coin is not also bet on here.
    c.held = std::env::var("NOSHTOCK_HELD").unwrap_or_default().split(',').filter(|s| !s.is_empty()).map(String::from).collect();
    c
}

#[tokio::main]
async fn main() {
    let Some(db) = host::db_path() else {
        eprintln!("No folder to keep records in. Set NOSHTOCK_DIR.");
        std::process::exit(1);
    };
    let live = std::env::var("NOSHTOCK_LIVE").as_deref() == Ok("1") && host::keys().is_some();
    println!("NOSHTOCK engine · {} · records in {}", if live { "LIVE Kalshi orders" } else { "paper" }, db.display());
    engine::set_config(config(live));
    if let Err(e) = engine::start(db.clone()) {
        eprintln!("{e}");
        std::process::exit(1);
    }
    tokio::spawn(async move {
        let mut n = 0u64;
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            n += 1;
            engine::set_config(config(live));
            if n % 20 == 1 {
                if let Ok(s) = engine::status(&db).and_then(|s| serde_json::to_value(s).map_err(|e| e.to_string())) {
                    println!("status halted={} notes={}", s["halted"], s["notes"]);
                }
            }
            if n % 30 == 2 {
                if let Some(d) = engine::engine().desk(&db) {
                    let read = events::weather(&db).await;
                    let _one = events::LOCK.lock().await;
                    match events::cycle(&d, read).await {
                        Ok(r) => engine::record(r),
                        Err(e) => println!("predictions: {e}"),
                    }
                }
            }
        }
    });
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signals");
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
    println!("Stopping: pulling resting orders.");
    engine::stop();
}
