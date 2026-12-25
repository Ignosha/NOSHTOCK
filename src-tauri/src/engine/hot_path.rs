//! The fast lane. Each exchange tick wakes it, it judges what is already armed
//! using only prices in memory, and sends the order straight away. Claude is
//! never asked here: Nosh X shapes the slower decisions, not this one.

use super::crypto_lag_sniper::{look, take, Armed, Shot};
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

/// The contracts being watched now, for the paper-only ideas.
pub fn armed() -> Vec<super::crypto_lag_sniper::Watched> {
    ARMED.read().unwrap_or_else(|e| e.into_inner()).as_ref().map(|a| a.contracts.clone()).unwrap_or_default()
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
            let key = format!("{}|{}", s.kind, s.market.ticker);
            if at - tried.get(&key).copied().unwrap_or(0) < 3_000 {
                continue;
            }
            tried.retain(|_, t| at - *t < 600_000);
            tried.insert(key, at);
            // The paper twin: the same signal, filled only if the price is still there in a second.
            crate::host::spawn(on_paper(db.clone(), s.clone()));
            let Some(d) = engine().desk(&db) else {
                tell(&s, "seen; trading is off".into());
                continue;
            };
            if !d.live {
                continue;
            }
            let _one = events::LOCK.lock().await;
            // Another order may have gone first. Never act on a price from before the wait.
            let status = match if now_ms() - at > 250 { again(&s) } else { Some(s.clone()) } {
                None => "gone before it was our turn".into(),
                Some(s) => {
                    let mut r = Report::default();
                    let done = take(&d, &s, &mut r).await.unwrap_or_else(|e| e);
                    super::record(r);
                    done
                }
            };
            tell(&s, format!("{status} · {} ms", now_ms() - at));
        }
    }
}

fn tell(s: &Shot, status: String) {
    engine().opp(&format!("Crypto {}", s.kind), format!("{} {}", events::side(s.yes), s.market.ticker), format!("{:.0}¢, estimated at {:.0}%, {}s left", s.ask * 100.0, s.p * 100.0, s.secs), status);
}

/// The same bet at the price there now, if it still qualifies.
fn again(s: &Shot) -> Option<Shot> {
    let armed = ARMED.read().unwrap_or_else(|e| e.into_inner());
    look(armed.as_ref()?, &engine().live(), now_ms()).into_iter().find(|x| x.kind == s.kind && x.market.ticker == s.market.ticker && x.yes == s.yes)
}

async fn on_paper(db: PathBuf, seen: Shot) {
    if !engine().running() {
        return;
    }
    tokio::time::sleep(std::time::Duration::from_millis(1_000)).await;
    let status = match again(&seen) {
        // Someone else got there first, which is what a real order would have met.
        None => "price was gone after 1s".into(),
        Some(s) if s.ask > seen.ask + 1e-9 => "price rose within 1s".into(),
        Some(s) => {
            let Some(d) = engine().desk(&db) else { return };
            let _one = events::LOCK.lock().await;
            let mut r = Report::default();
            let done = take(&d.paper(), &s, &mut r).await.unwrap_or_else(|e| e);
            super::record(r);
            done
        }
    };
    engine().opp(&format!("Paper {}", seen.kind), format!("{} {}", events::side(seen.yes), seen.market.ticker), format!("{:.0}¢, estimated at {:.0}%", seen.ask * 100.0, seen.p * 100.0), status);
}
