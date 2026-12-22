//! The fast lane. Each exchange tick wakes it, it judges what is already armed
//! using only prices in memory, and sends the order straight away. Claude is
//! never asked here: Nosh X shapes the slower decisions, not this one.

use super::crypto_lag_sniper::{look, take, Armed};
use super::{engine, ws_state::now_ms};
use crate::events::{self, Report};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::Instant;
use tokio::sync::Notify;

static TICK: Notify = Notify::const_new();
static ARMED: RwLock<Option<Armed>> = RwLock::new(None);

pub fn wake() {
    TICK.notify_one();
}
pub fn arm(a: Armed) {
    *ARMED.write().unwrap_or_else(|e| e.into_inner()) = Some(a);
}

pub async fn run(db: PathBuf) {
    let mut tried: HashMap<String, i64> = HashMap::new();
    let (mut slowest, mut told) = (0u128, 0);
    loop {
        TICK.notified().await;
        let start = Instant::now();
        let at = now_ms();
        let shots = {
            let armed = ARMED.read().unwrap_or_else(|e| e.into_inner());
            match armed.as_ref().filter(|a| !a.contracts.is_empty()) {
                Some(a) => look(a, &engine().live(), at),
                None => continue,
            }
        };
        slowest = slowest.max(start.elapsed().as_micros());
        if at - told > 1_000 {
            told = at;
            engine().note("hot", format!("judged in {slowest} µs at worst"));
            slowest = 0;
        }
        for s in shots {
            if at - tried.get(&s.market.ticker).copied().unwrap_or(0) < 3_000 {
                continue;
            }
            tried.retain(|_, t| at - *t < 600_000);
            tried.insert(s.market.ticker.clone(), at);
            let status = match engine().desk(&db) {
                None => "seen; trading is off".into(),
                Some(d) => {
                    let _one = events::LOCK.lock().await;
                    let mut r = Report::default();
                    let done = take(&d, &s, &mut r).await.unwrap_or_else(|e| e);
                    super::record(r);
                    format!("{done} · {} ms", now_ms() - at)
                }
            };
            engine().opp("Crypto lag", format!("{} {}", events::side(s.yes), s.market.ticker), format!("{:.0}¢, estimated at {:.0}%, {}s left", s.ask * 100.0, s.p * 100.0, s.secs), status);
        }
    }
}
