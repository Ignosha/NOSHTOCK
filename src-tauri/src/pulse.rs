//! Notices when the window has stopped answering and brings it back.
//!
//! Exits, the news check and every Robinhood order run in the page. macOS can
//! put a hidden page to sleep or end it to free memory while this program keeps
//! running, and then nobody is watching the account.

use crate::{engine, events};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Seconds since this program started, or 0 before the page's first sign of life.
static LAST: AtomicI64 = AtomicI64::new(0);
const EVERY: u64 = 20;
const SILENT: i64 = 180;
/// A page that will not come back restarts the whole app, at most once an hour.
const RESTART_AFTER: i64 = 3_600;

#[derive(Debug, PartialEq)]
pub enum Do {
    Nothing,
    Reload,
    Restart,
}

/// `reloads` counts tries since the page last answered.
pub fn decide(last: i64, at: i64, reloads: u32) -> Do {
    if last == 0 || at - last < SILENT * (i64::from(reloads) + 1) {
        Do::Nothing
    } else if reloads < 2 {
        Do::Reload
    } else if at >= RESTART_AFTER {
        Do::Restart
    } else {
        Do::Nothing
    }
}

fn clock() -> i64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs() as i64 + 1
}

#[tauri::command]
pub fn page_alive() {
    LAST.store(clock(), Ordering::SeqCst);
}

fn note(what: &str) {
    if let Some(db) = crate::host::db_path() {
        let _ = crate::ledger::append(&db.with_file_name("ledger.jsonl"), serde_json::json!({"kind": "recovery", "what": what}).to_string());
    }
}

pub fn watch(app: AppHandle) {
    clock();
    // Without this macOS slows down a trading app whose window is covered. It is this app's own setting.
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("/usr/bin/defaults").args(["write", "app.noshtock.desk", "NSAppSleepDisabled", "-bool", "YES"]).status();
    tauri::async_runtime::spawn(async move {
        let (mut reloads, mut seen, mut before) = (0u32, 0, clock());
        loop {
            tokio::time::sleep(Duration::from_secs(EVERY)).await;
            let at = clock();
            let last = LAST.load(Ordering::SeqCst);
            if last != seen {
                (seen, reloads) = (last, 0);
            }
            // This program was asleep too, so the page gets a full turn to answer.
            if at - before > EVERY as i64 * 3 && last > 0 {
                page_alive();
                seen = LAST.load(Ordering::SeqCst);
            }
            before = at;
            match decide(seen, at, reloads) {
                Do::Nothing => {}
                Do::Reload => {
                    reloads += 1;
                    note("The window stopped answering, so it was loaded again.");
                    if let Some(w) = app.get_webview_window("main") {
                        if let Ok(url) = w.url() {
                            let _ = w.navigate(url);
                        }
                    }
                }
                Do::Restart => {
                    // An order on its way finishes first.
                    let events = tokio::time::timeout(Duration::from_secs(60), events::LOCK.lock()).await;
                    let futures = tokio::time::timeout(Duration::from_secs(60), engine::futures::LOCK.lock()).await;
                    if events.is_ok() && futures.is_ok() {
                        note("The window could not be brought back, so the app restarted.");
                        app.request_restart();
                        return;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_reloads_twice_then_restarts_at_most_hourly() {
        assert_eq!(decide(0, 9_999, 0), Do::Nothing); // the page never loaded; the updater handles that
        assert_eq!(decide(100, 279, 0), Do::Nothing);
        assert_eq!(decide(100, 280, 0), Do::Reload);
        assert_eq!(decide(100, 300, 1), Do::Nothing);
        assert_eq!(decide(100, 460, 1), Do::Reload);
        assert_eq!(decide(100, 700, 2), Do::Nothing); // young app: no restart loops
        assert_eq!(decide(4_000, 4_600, 2), Do::Restart);
    }
}
