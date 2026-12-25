//! NOSHTOCK native layer.
//!
//! The desk's analysis, the trade gate and the broker client run in the
//! webview. This layer keeps the things a webview should not own:
//!
//! - **Secrets** in the OS credential store (Anthropic key, Robinhood OAuth
//!   tokens). Nothing secret is written to disk in the clear.
//! - **The decision ledger**: an append-only, SHA-256 hash-chained JSONL file.
//!   The chain is computed here, not in the page, so a page bug cannot
//!   rewrite history. `ledger_verify` recomputes every link.
//! - **The OAuth loopback** for Robinhood's MCP sign-in (a one-shot listener
//!   on 127.0.0.1 that hands the authorization code back to the page).
//! - **The Claude Code CLI runner**, for people who would rather research
//!   with their existing Claude login than with an API key.

use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

pub mod bridge;
pub mod db;
pub mod engine;
pub mod events;
pub mod feeds;
pub mod gate;
pub mod grades;
pub mod phone;
pub mod host;
pub mod ledger;
pub mod ownership;
pub mod pulse;
pub mod record;
pub mod update;

use ledger::*;

const KEYRING_SERVICE: &str = "app.noshtock.desk";
/// Fixed so the redirect URI registered with Robinhood's authorization
/// server stays valid between launches.
pub const OAUTH_PORT: u16 = 47913;

// ───────────────────────────── secrets ─────────────────────────────

fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, name).map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_set(name: String, value: String) -> Result<(), String> {
    entry(&name)?.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_get(name: String) -> Result<Option<String>, String> {
    match entry(&name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn secret_delete(name: String) -> Result<(), String> {
    match entry(&name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

// ───────────────────────────── ledger ─────────────────────────────

#[derive(Serialize)]
struct VerifyReport {
    ok: bool,
    records: u64,
    head: String,
    broken_at: Option<u64>,
    reason: Option<String>,
}

fn ledger_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("ledger.jsonl"))
}

#[tauri::command]
fn ledger_append(app: AppHandle, payload: String) -> Result<LedgerRecord, String> {
    append(&ledger_path(&app)?, payload)
}

#[tauri::command]
fn ledger_read(app: AppHandle, limit: Option<usize>) -> Result<Vec<LedgerRecord>, String> {
    let mut records = read_records(&ledger_path(&app)?)?;
    if let Some(n) = limit {
        let start = records.len().saturating_sub(n);
        records = records.split_off(start);
    }
    Ok(records)
}

#[tauri::command]
fn ledger_verify(app: AppHandle) -> Result<VerifyReport, String> {
    let records = read_records(&ledger_path(&app)?)?;
    let mut prev = GENESIS.to_string();
    for (i, r) in records.iter().enumerate() {
        let fail = |reason: &str| VerifyReport {
            ok: false,
            records: records.len() as u64,
            head: prev.clone(),
            broken_at: Some(r.seq),
            reason: Some(reason.to_string()),
        };
        if r.seq != i as u64 {
            return Ok(fail("sequence gap"));
        }
        if r.prev != prev {
            return Ok(fail("previous-hash link does not match"));
        }
        if link_hash(r.seq, r.ts, &r.prev, &r.payload) != r.hash {
            return Ok(fail("record content does not match its hash"));
        }
        prev = r.hash.clone();
    }
    Ok(VerifyReport { ok: true, records: records.len() as u64, head: prev, broken_at: None, reason: None })
}

#[tauri::command]
fn ledger_export(app: AppHandle) -> Result<String, String> {
    let path = ledger_path(&app)?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

// ───────────────────────────── OAuth loopback ─────────────────────────────

#[derive(Serialize, Clone)]
struct OAuthCallback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        let v = it.next().unwrap_or("");
        (k == key).then(|| percent_decode(v))
    })
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Listen once on the fixed loopback port; emit `oauth-callback` with the
/// code (or error) and close. Times out after five minutes.
#[tauri::command]
fn oauth_listen(app: AppHandle) -> Result<String, String> {
    let listener = TcpListener::bind(("127.0.0.1", OAUTH_PORT))
        .map_err(|e| format!("port {OAUTH_PORT} is busy ({e}); close the other sign-in and retry"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        let deadline = SystemTime::now() + Duration::from_secs(300);
        loop {
            if SystemTime::now() > deadline {
                let _ = app.emit("oauth-callback", OAuthCallback { code: None, state: None, error: Some("timed out".into()) });
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/");
                    if !path.starts_with("/callback") {
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
                        continue;
                    }
                    let query = path.splitn(2, '?').nth(1).unwrap_or("");
                    let cb = OAuthCallback {
                        code: query_param(query, "code"),
                        state: query_param(query, "state"),
                        error: query_param(query, "error"),
                    };
                    let body = "<!doctype html><meta charset=utf-8><title>NOSHTOCK</title>\
                        <body style=\"font:16px system-ui;background:#10100F;color:#E9E6DC;display:grid;place-items:center;height:100vh;margin:0\">\
                        <p>Robinhood sign-in received. You can close this tab and return to NOSHTOCK.</p>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = app.emit("oauth-callback", cb);
                    return;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(150));
                }
                Err(e) => {
                    let _ = app.emit("oauth-callback", OAuthCallback { code: None, state: None, error: Some(e.to_string()) });
                    return;
                }
            }
        }
    });
    Ok(format!("http://127.0.0.1:{OAUTH_PORT}/callback"))
}

// ───────────────────────────── Claude Code CLI ─────────────────────────────

/// Apps opened from Finder or the Dock do not get the terminal's PATH, so an
/// empty setting checks Claude Code's usual install folders first.
fn claude_binary(setting: Option<String>) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    find_claude(setting.as_deref().unwrap_or(""), &home, |p| std::path::Path::new(p).is_file())
}

fn find_claude(setting: &str, home: &str, exists: impl Fn(&str) -> bool) -> String {
    let setting = setting.trim();
    if let Some(rest) = setting.strip_prefix("~/") {
        return format!("{home}/{rest}");
    }
    if !setting.is_empty() {
        return setting.to_string();
    }
    [format!("{home}/.local/bin/claude"), "/opt/homebrew/bin/claude".into(), "/usr/local/bin/claude".into()]
        .into_iter()
        .find(|p| exists(p))
        .unwrap_or_else(|| "claude".to_string())
}

/// Run `claude -p` headless with web research tools only. The CLI is given
/// no broker tools: the analyst proposes, the gate decides, the desk executes.
#[tauri::command]
async fn claude_cli(prompt: String, binary: Option<String>) -> Result<String, String> {
    let bin = claude_binary(binary);
    tauri::async_runtime::spawn_blocking(move || {
        let out = std::process::Command::new(&bin)
            // Use the Claude sign-in, never a stray billed key.
            .env_remove("ANTHROPIC_API_KEY")
            .arg("-p")
            .arg(&prompt)
            .arg("--output-format")
            .arg("json")
            .arg("--allowedTools")
            .arg("WebSearch,WebFetch")
            .arg("--disallowedTools")
            .arg("Bash,Edit,Write,NotebookEdit")
            .output()
            .map_err(|e| format!("could not start `{bin}`: {e}. Install Claude Code or set its path in Settings."))?;
        if !out.status.success() {
            return Err(format!(
                "claude exited with {}: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).chars().take(800).collect::<String>()
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Nosh X on the person's own Claude account: one headless Claude Code turn
/// with the desk's tools attached over MCP. Only the desk tools and web
/// research are allowed; shell and file tools are refused.
#[derive(serde::Deserialize)]
struct AgentRun {
    prompt: String,
    binary: Option<String>,
    system: String,
    mcp_config: String,
    resume: Option<String>,
    model: Option<String>,
}

#[tauri::command]
async fn claude_agent(run: AgentRun) -> Result<String, String> {
    let bin = claude_binary(run.binary.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(&bin);
        cmd.env_remove("ANTHROPIC_API_KEY").arg("-p")
            .arg("--output-format")
            .arg("json")
            .arg("--append-system-prompt")
            .arg(&run.system)
            .arg("--mcp-config")
            .arg(&run.mcp_config)
            .arg("--strict-mcp-config")
            .arg("--allowedTools")
            .arg("mcp__noshx,WebSearch,WebFetch")
            .arg("--disallowedTools")
            .arg("Bash,Edit,Write,NotebookEdit,Task,Agent");
        if let Some(r) = run.resume.as_ref().filter(|r| !r.is_empty()) {
            cmd.arg("--resume").arg(r);
        }
        if let Some(m) = run.model.as_ref().filter(|m| !m.is_empty()) {
            cmd.arg("--model").arg(m);
        }
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start `{bin}`: {e}. Install Claude Code and sign in with `claude` once, or set its path in Settings."))?;
        // The prompt goes over stdin so long messages are not limited by argv.
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(run.prompt.as_bytes()).map_err(|e| e.to_string())?;
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        if !out.status.success() && stdout.trim().is_empty() {
            return Err(format!(
                "claude exited with {}: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).chars().take(800).collect::<String>()
            ));
        }
        Ok(stdout)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── OpenCode (free models) ─────────────────────────────

/// OpenCode's own free models need no key or account. Only those are allowed,
/// so this path can never spend money.
fn is_free_model(model: &str) -> bool {
    model.strip_prefix("opencode/").is_some_and(|m| {
        (m == "big-pickle" || m.contains("free")) && m.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
    })
}

/// Every tool is denied. One stays declared as "ask", which an unattended run
/// rejects, because the free service expects an agent with a tool.
fn opencode_config(version: &str) -> String {
    let major = version.trim().trim_start_matches('v').split('.').next().and_then(|m| m.parse::<u32>().ok()).unwrap_or(1);
    if major >= 2 {
        r#"{"permissions":[{"action":"*","resource":"*","effect":"deny"},{"action":"webfetch","resource":"*","effect":"ask"}]}"#.into()
    } else {
        r#"{"permission":{"*":"deny","webfetch":"ask"}}"#.into()
    }
}

fn opencode_binary() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    [format!("{home}/.opencode/bin/opencode"), format!("{home}/.local/bin/opencode"), "/opt/homebrew/bin/opencode".into(), "/usr/local/bin/opencode".into()]
        .into_iter()
        .find(|p| std::path::Path::new(p).is_file())
        .unwrap_or_else(|| "opencode".to_string())
}

/// Run OpenCode in an empty folder with a deadline, and return its stdout.
fn opencode(args: &[&str], config: Option<String>, limit: Duration) -> Result<String, String> {
    let dir = std::env::temp_dir().join("noshtock-opencode");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(opencode_binary());
    cmd.args(args)
        .current_dir(&dir)
        .env_remove("OPENCODE_API_KEY")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(c) = config {
        cmd.env("OPENCODE_CONFIG_CONTENT", c);
    }
    let mut child = cmd.spawn().map_err(|e| format!("OpenCode could not start: {e}. Install it from opencode.ai."))?;
    let drain = |mut r: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = r.read_to_end(&mut b);
            String::from_utf8_lossy(&b).into_owned()
        })
    };
    let out = drain(Box::new(child.stdout.take().ok_or("no stdout")?));
    let err = drain(Box::new(child.stderr.take().ok_or("no stderr")?));
    let start = std::time::Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("OpenCode did not answer within {} seconds.", limit.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let (out, err) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
    if !status.success() || out.trim().is_empty() {
        return Err(format!("OpenCode failed: {}", err.trim().chars().take(400).collect::<String>()));
    }
    Ok(out)
}

#[tauri::command]
async fn opencode_models() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let out = opencode(&["models", "opencode"], None, Duration::from_secs(30))?;
        Ok(out.lines().map(str::trim).filter(|m| is_free_model(m)).map(String::from).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn opencode_run(model: String, prompt: String) -> Result<String, String> {
    if !is_free_model(&model) {
        return Err("Only OpenCode's free models are allowed.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let version = opencode(&["--version"], None, Duration::from_secs(15))?;
        opencode(&["run", "--model", &model, "--", &prompt], Some(opencode_config(&version)), Duration::from_secs(180))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────────── crypto and event contracts ─────────────────────────────

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(ledger_path(app)?.with_file_name("noshtock.db"))
}

fn kalshi_keys() -> Result<Option<feeds::kalshi::Keys>, String> {
    let read = |name: &str| secret_get(name.to_string()).map(|v| v.filter(|x| !x.trim().is_empty()));
    Ok(read("kalshi.key_id")?.zip(read("kalshi.private_key")?).map(|(id, pem)| feeds::kalshi::Keys { id, pem }))
}

#[tauri::command]
async fn crypto_report(app: AppHandle, coin: String, expected_move: Option<f64>, fee_each_way: f64, breakout: bool, robinhood: Option<f64>) -> Result<feeds::crypto::CryptoReport, String> {
    let mut report = feeds::crypto::report(&db_path(&app)?, &coin, expected_move, fee_each_way, breakout).await?;
    report.checks.extend(engine::crypto_checks(coin.trim_end_matches("-USD"), robinhood));
    Ok(report)
}

#[tauri::command]
fn engine_config(config: engine::Config) {
    engine::set_config(config);
}

#[tauri::command]
fn engine_status(app: AppHandle) -> Result<engine::Status, String> {
    engine::status(&db_path(&app)?)
}

#[tauri::command]
async fn polymarket_odds(app: AppHandle, text: String) -> Result<Vec<feeds::polymarket::Odds>, String> {
    feeds::polymarket::search(&db_path(&app)?, &text).await
}

/// Institutions holding a company. The first call each quarter downloads about 100 MB.
#[tauri::command]
async fn institutions(app: AppHandle, company: String, contact: String) -> Result<ownership::Ownership, String> {
    ownership::lookup(&db_path(&app)?, &company, &contact).await
}

#[tauri::command]
fn track_record(app: AppHandle, live: bool) -> Result<record::Record, String> {
    record::build(&db_path(&app)?, live)
}

/// Save the track record to Downloads and return where it went.
#[tauri::command]
fn track_record_save(app: AppHandle, live: bool) -> Result<String, String> {
    let r = record::build(&db_path(&app)?, live)?;
    let path = app.path().download_dir().map_err(|e| e.to_string())?.join(format!("NOSHTOCK track record {}.html", if live { "live" } else { "paper" }));
    fs::write(&path, record::html(&r)).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// Save a file the person asked for to Downloads. An older one with the same name is kept.
#[tauri::command]
fn save_to_downloads(app: AppHandle, name: String, text: String) -> Result<String, String> {
    if name.len() > 80 || !name.ends_with(".csv") || !name.starts_with("NOSHTOCK ") || name.contains(['/', '\\', ':']) || name.contains("..") {
        return Err("Not a file name this app writes.".into());
    }
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let stem = name.trim_end_matches(".csv");
    let path = (1..1000).map(|n| dir.join(if n == 1 { name.clone() } else { format!("{stem} {n}.csv") })).find(|p| !p.exists()).ok_or("Too many copies in Downloads.")?;
    fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// A futures order the person asked for. It uses the same limits as the automatic ones.
#[tauri::command]
async fn futures_open(app: AppHandle, ticker: String, long: bool, dollars: f64, live: bool) -> Result<String, String> {
    use engine::futures;
    if !dollars.is_finite() || dollars <= 0.0 {
        return Err("Enter an amount.".into());
    }
    let path = db_path(&app)?;
    let perp = futures::markets().await?.into_iter().find(|m| m.ticker == ticker).ok_or("That market is not trading.")?;
    futures::open(&path, &perp, &futures::Idea { long, stop: 0.03, target: 0.06, why: "Placed by you", trend: false }, live, Some(dollars)).await
}

#[tauri::command]
async fn futures_close(app: AppHandle, id: String) -> Result<String, String> {
    engine::futures::close(&db_path(&app)?, &id, "closed by you").await
}

/// Read, or change, whether the app opens when the person logs in.
#[tauri::command]
fn open_at_login(app: AppHandle, on: Option<bool>) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let auto = app.autolaunch();
    match on {
        Some(true) => auto.enable().map_err(|e| e.to_string())?,
        Some(false) => auto.disable().map_err(|e| e.to_string())?,
        None => {}
    }
    auto.is_enabled().map_err(|e| e.to_string())
}

/// Why new orders are stopped, or nothing.
#[tauri::command]
fn engine_halt() -> Option<String> {
    engine::halt_reason(false)
}

#[tauri::command]
fn record_fill(app: AppHandle, symbol: String, side: String, decided_ms: i64, mid: f64, price: f64, filled_ms: i64) -> Result<(), String> {
    db::save_fill(&db::open(&db_path(&app)?)?, "robinhood", &symbol, &side, decided_ms, mid, price, filled_ms)
}

#[tauri::command]
async fn macro_data(app: AppHandle) -> Result<feeds::catalysts::Macro, String> {
    Ok(feeds::catalysts::macro_data(&db_path(&app)?).await)
}

#[tauri::command]
async fn events_cycle(app: AppHandle, live: bool, other_equity: f64, held: Vec<String>) -> Result<events::Report, String> {
    let path = db_path(&app)?;
    // The slow reading comes first: holding the lock through it kept the fast strategies waiting.
    let read = events::weather(&path).await;
    let _one = events::LOCK.lock().await;
    events::cycle(&events::Desk { db: &path, live, keys: engine::engine().keys(), other_equity, held }, read).await
}

#[tauri::command]
async fn events_propose(app: AppHandle, ticker: String, probability: f64, reason: String, live: bool, other_equity: f64, held: Vec<String>) -> Result<events::Report, String> {
    let _one = events::LOCK.lock().await;
    let path = db_path(&app)?;
    let desk = events::Desk { db: &path, live, keys: engine::engine().keys(), other_equity, held };
    let market = feeds::kalshi::market(&path, &ticker).await?;
    let mut report = events::Report::default();
    let line = events::consider(&desk, &market, probability, &reason, &mut report).await?;
    if report.changed.is_empty() {
        report.log.push(line);
    }
    Ok(report)
}

/// Kalshi cash and open contracts at cost, for one view of the whole account.
#[tauri::command]
async fn kalshi_wallet(app: AppHandle) -> Result<events::Wallet, String> {
    let keys = engine::engine().keys().ok_or("Kalshi is not connected.")?;
    events::wallet(&db_path(&app)?, &keys).await
}

#[tauri::command]
fn events_state(app: AppHandle) -> Result<events::State, String> {
    events::state(&db_path(&app)?)
}

#[tauri::command]
async fn event_markets(app: AppHandle, series: String) -> Result<Vec<feeds::kalshi::Market>, String> {
    feeds::kalshi::open_markets(&db_path(&app)?, &series).await
}

#[tauri::command]
async fn kalshi_check() -> Result<f64, String> {
    let keys = kalshi_keys()?;
    engine::engine().set_keys(keys.clone());
    feeds::kalshi::balance(&keys.ok_or("Add your Kalshi key ID and private key first.")?).await
}

// Independent preflight for the reviewed values. Broker credentials remain in the desktop flow.
#[tauri::command]
fn live_preflight(notional: f64, cap: f64, quantity: f64, reviewed_at: u64, verdict: String) -> Result<(), String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "Clock unavailable")?.as_millis() as u64;
    if verdict != "GO" || ![notional, cap, quantity].iter().all(|x| x.is_finite() && *x > 0.0)
        || notional > cap || reviewed_at > now || now - reviewed_at > 30_000 {
        return Err("Native preflight blocked the order. Check limits and review again.".into());
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Some(code) = update::cli() {
        std::process::exit(code);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(bridge::Bridge::default())
        .manage(bridge::Chat::default())
        .invoke_handler(tauri::generate_handler![
            live_preflight,
            update::update_check,
            update::update_download,
            update::update_install,
            update::update_loaded,
            pulse::page_alive,
            crypto_report,
            engine_config,
            engine_status,
            engine_halt,
            futures_open,
            polymarket_odds,
            institutions,
            track_record,
            track_record_save,
            save_to_downloads,
            futures_close,
            open_at_login,
            record_fill,
            macro_data,
            events_cycle,
            events_propose,
            events_state,
            kalshi_wallet,
            phone::phone_send,
            phone::phone_answers,
            event_markets,
            kalshi_check,
            opencode_models,
            opencode_run,
            secret_set,
            secret_get,
            secret_delete,
            ledger_append,
            ledger_read,
            ledger_verify,
            ledger_export,
            oauth_listen,
            claude_cli,
            claude_agent,
            bridge::bridge_start,
            bridge::bridge_reply,
            bridge::chat_start,
            bridge::chat_reply,
            bridge::chat_stop
        ])
        .setup(|app| {
            update::started(app.handle());
            pulse::watch(app.handle().clone());
            // Without the engine the feeds never connect, and that already blocks every new order.
            if let Err(e) = host::set(app.handle().clone()).and_then(engine::start) {
                eprintln!("engine: {e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window while Autopilot runs only hides it. Cmd+Q quits.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if cfg!(target_os = "macos") && engine::engine().running() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running NOSHTOCK")
        .run(|_app, event| match event {
            tauri::RunEvent::Exit => {
                bridge::chat_stop(_app.clone());
                engine::stop();
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(w) = _app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chain_links_change_when_payload_changes() {
        let a = link_hash(0, 1, GENESIS, "{\"a\":1}");
        let b = link_hash(0, 1, GENESIS, "{\"a\":2}");
        assert_ne!(a, b);
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn finds_the_last_record_from_the_end() {
        let path = std::env::temp_dir().join(format!("noshtock-ledger-{}.jsonl", std::process::id()));
        let rec = |seq, size: usize| serde_json::to_string(&LedgerRecord { seq, ts: 1, prev: "p".into(), hash: "h".into(), payload: "x".repeat(size) }).unwrap();
        fs::write(&path, format!("{}\n{}\n", rec(0, 10), rec(1, 200_000))).unwrap();
        assert_eq!(last_record(&path).unwrap().unwrap().seq, 1);
        fs::write(&path, format!("{}\n", rec(7, 5))).unwrap();
        assert_eq!(last_record(&path).unwrap().unwrap().seq, 7);
        fs::write(&path, "").unwrap();
        assert!(last_record(&path).unwrap().is_none());
        let _ = fs::remove_file(&path);
        assert!(last_record(&path).unwrap().is_none());
    }

    #[test]
    fn finds_claude_without_a_terminal_path() {
        assert_eq!(find_claude("", "/Users/a", |p| p == "/Users/a/.local/bin/claude"), "/Users/a/.local/bin/claude");
        assert_eq!(find_claude("", "/Users/a", |_| false), "claude");
        assert_eq!(find_claude(" ~/bin/claude ", "/Users/a", |_| false), "/Users/a/bin/claude");
        assert_eq!(find_claude("/opt/claude", "/Users/a", |_| true), "/opt/claude");
    }

    #[test]
    fn opencode_is_limited_to_free_models_without_tools() {
        assert!(is_free_model("opencode/deepseek-v4.1-flash-free"));
        assert!(is_free_model("opencode/big-pickle"));
        assert!(!is_free_model("opencode/gpt-6.1-sol"));
        assert!(!is_free_model("anthropic/claude-free"));
        assert!(!is_free_model("opencode/x-free --auto"));
        for v in ["1.19.3", "v2.0.1", "unknown"] {
            let c: serde_json::Value = serde_json::from_str(&opencode_config(v)).unwrap();
            assert!(c.to_string().contains("deny") && !c.to_string().contains("allow"));
        }
        assert!(opencode_config("2.0.1").contains("permissions"));
    }

    #[test]
    fn preflight_rejects_invalid_orders() {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        assert!(live_preflight(5., 10., 0.1, now, "GO".into()).is_ok());
        assert!(live_preflight(11., 10., 1., now, "GO".into()).is_err());
        assert!(live_preflight(5., 10., 1., now, "HOLD".into()).is_err());
        assert!(live_preflight(5., 10., 1., now - 60000, "GO".into()).is_err());
    }

    #[test]
    fn decodes_query() {
        assert_eq!(query_param("code=ab%2Fc&state=x", "code").as_deref(), Some("ab/c"));
        assert_eq!(query_param("code=ab%2Fc&state=x", "state").as_deref(), Some("x"));
        assert_eq!(query_param("error=access_denied", "code"), None);
    }
}
