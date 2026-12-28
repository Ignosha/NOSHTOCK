//! Notices when the window has stopped answering and brings it back.
//!
//! Exits, the news check and every Robinhood order run in the page. If the page
//! or the thread that draws it stops, nobody is watching the account. This runs on
//! a thread of its own and ends the app from outside, because a stuck app cannot
//! close itself.

use crate::{engine, events};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Seconds since this program started, or 0 before the page's first sign of life.
static LAST: AtomicI64 = AtomicI64::new(0);
/// Seconds between looks, seconds of silence before acting, and how long the app
/// must have run before it may restart itself, so it restarts at most once an hour.
struct Times {
    every: u64,
    silent: i64,
    restart_after: i64,
}
const TIMES: Times = Times { every: 20, silent: 180, restart_after: 3_600 };
/// The build machine freezes a real window and cannot wait an hour.
const REHEARSAL: Times = Times { every: 2, silent: 30, restart_after: 60 };

#[derive(Debug, PartialEq)]
enum Do {
    Nothing,
    Reload,
    Restart,
}

/// `reloads` counts tries since the page last answered.
fn decide(t: &Times, last: i64, at: i64, reloads: u32) -> Do {
    if last == 0 || at - last < t.silent * (i64::from(reloads) + 1) {
        Do::Nothing
    } else if reloads < 2 {
        Do::Reload
    } else if at >= t.restart_after {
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

fn note(what: &'static str) {
    if let Some(db) = crate::host::db_path() {
        let _ = crate::ledger::append(&db.with_file_name("ledger.jsonl"), serde_json::json!({"kind": "recovery", "what": what}).to_string());
    }
}

/// Runs something that may never come back, without waiting longer than this.
fn within(limit: Duration, f: impl FnOnce() + Send + 'static) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        f();
        let _ = tx.send(());
    });
    rx.recv_timeout(limit).is_ok()
}

/// Ends this program from outside. Nothing in it has to work any more.
pub fn end_now() {
    let _ = Command::new("/bin/kill").arg("-9").arg(std::process::id().to_string()).status();
    std::process::abort();
}

/// Starts this app again a few seconds after it has ended.
fn open_later(bundle: &Path) -> bool {
    let mut c = Command::new("/bin/sh");
    c.args(["-c", "sleep 4; exec /usr/bin/open -n \"$0\""]).arg(bundle).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    c.spawn().is_ok()
}

fn restart() {
    let Some(bundle) = crate::update::this_bundle() else { return };
    // An order on its way gets time to finish, and resting orders are pulled.
    within(Duration::from_secs(90), || {
        tauri::async_runtime::block_on(async {
            let _events = tokio::time::timeout(Duration::from_secs(40), events::LOCK.lock()).await;
            let _futures = tokio::time::timeout(Duration::from_secs(40), engine::futures::LOCK.lock()).await;
        });
        engine::stop();
    });
    within(Duration::from_secs(5), || note("The window could not be brought back, so the app restarted."));
    if open_later(&bundle) {
        end_now();
    }
}

pub fn watch(app: AppHandle) {
    clock();
    // Without this macOS slows down a trading app whose window is covered. It is this app's own setting.
    #[cfg(target_os = "macos")]
    let _ = Command::new("/usr/bin/defaults").args(["write", "app.noshtock.desk", "NSAppSleepDisabled", "-bool", "YES"]).status();
    let t = if std::env::var_os("NOSHTOCK_REHEARSE_FREEZE").is_some() { REHEARSAL } else { TIMES };
    std::thread::spawn(move || {
        let (mut reloads, mut seen, mut before) = (0u32, 0, clock());
        loop {
            std::thread::sleep(Duration::from_secs(t.every));
            let at = clock();
            let last = LAST.load(Ordering::SeqCst);
            if last != seen {
                (seen, reloads) = (last, 0);
            }
            // This program was asleep too, so the page gets a full turn to answer.
            if at - before > t.every as i64 * 3 + 20 && last > 0 {
                page_alive();
                seen = LAST.load(Ordering::SeqCst);
            }
            before = at;
            match decide(&t, seen, at, reloads) {
                Do::Nothing => {}
                Do::Reload => {
                    reloads += 1;
                    let app = app.clone();
                    // Asking the window anything can hang when the window is what is stuck.
                    within(Duration::from_secs(10), move || {
                        if let Some(w) = app.get_webview_window("main") {
                            if let Ok(url) = w.url() {
                                let _ = w.navigate(url);
                            }
                        }
                    });
                    within(Duration::from_secs(5), || note("The window stopped answering, so it was loaded again."));
                }
                Do::Restart => restart(),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_reloads_twice_then_restarts_at_most_hourly() {
        assert_eq!(decide(&TIMES, 0, 9_999, 0), Do::Nothing); // the page never loaded; the updater handles that
        assert_eq!(decide(&TIMES, 100, 279, 0), Do::Nothing);
        assert_eq!(decide(&TIMES, 100, 280, 0), Do::Reload);
        assert_eq!(decide(&TIMES, 100, 300, 1), Do::Nothing);
        assert_eq!(decide(&TIMES, 100, 460, 1), Do::Reload);
        assert_eq!(decide(&TIMES, 100, 700, 2), Do::Nothing); // young app: no restart loops
        assert_eq!(decide(&TIMES, 4_000, 4_600, 2), Do::Restart);
    }

    #[test]
    fn never_waits_for_something_stuck() {
        let t = Instant::now();
        assert!(!within(Duration::from_millis(50), || std::thread::sleep(Duration::from_secs(2))));
        assert!(t.elapsed() < Duration::from_secs(1));
        assert!(within(Duration::from_secs(2), || {}));
    }
}
