//! The app replaces itself with the newest version published on GitHub.
//!
//! 1. The page asks for the newest version. It is downloaded, its SHA-256 is
//!    compared with the published one, and it must start on this computer.
//! 2. When nothing is trading, the app starts a helper and quits. The helper is
//!    this same program run with `--finish-update`.
//! 3. The helper swaps the app, passes the saved sign-ins on and opens the new
//!    version. If its window does not load within two minutes, the old version
//!    comes back and that new version is not tried again.
//!
//! macOS ties each saved sign-in to the exact program that stored it, so a new
//! version would have to ask for the computer's password. The old version
//! hands the sign-ins over through a pipe instead. They never touch the disk.

use crate::{engine, events, host::reqwest, pulse, vault};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const RELEASES: &str = "https://github.com/Ignosha/NOSHTOCK/releases";
const APP_ID: &str = "app.noshtock.desk";
const APP: &str = "NOSHTOCK.app";
const MAX_BYTES: u64 = 400 * 1024 * 1024;
/// Every sign-in the app saves. A test compares this list with the page's code.
const SECRETS: [&str; 7] = ["robinhood.mcp.client", "robinhood.mcp.tokens", "anthropic.api_key", "kalshi.key_id", "kalshi.private_key", "noshtock.x.read", "metaculus.token"];

/// Set by the build that makes published versions. Missing in a local build, which never updates itself.
fn built_as() -> Option<&'static str> {
    option_env!("NOSHTOCK_VERSION").filter(|v| parse(v).is_some())
}

fn parse(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.split('.').map(|p| if p.len() < 10 && p.bytes().all(|b| b.is_ascii_digit()) { p.parse().ok() } else { None });
    let out = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(out)
}

#[derive(Deserialize, Clone)]
struct Published {
    version: String,
    sha256: String,
    size: u64,
}

impl Published {
    fn check(self) -> Result<Self, String> {
        let hash_ok = self.sha256.len() == 64 && self.sha256.bytes().all(|b| b.is_ascii_hexdigit());
        if parse(&self.version).is_none() || !hash_ok || self.size == 0 || self.size > MAX_BYTES {
            return Err("The published version's details are not valid.".into());
        }
        Ok(self)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Outcome {
    from: String,
    to: String,
    ok: bool,
    why: String,
}

#[derive(Serialize)]
pub struct Found {
    current: Option<String>,
    latest: Option<String>,
    newer: bool,
    /// This version was tried on this computer and did not start.
    failed_before: bool,
    /// Why this copy cannot update itself.
    blocked: Option<String>,
}

// ───────────────────────────── files ─────────────────────────────

fn work_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("update");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn put(path: &Path, value: &impl Serialize) -> Result<(), String> {
    fs::write(path, serde_json::to_vec(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn take<T: for<'a> Deserialize<'a>>(path: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// The .app folder this program runs from, or why it cannot be replaced.
fn bundle_of(exe: &Path) -> Result<PathBuf, String> {
    let bundle = exe.ancestors().nth(3).filter(|p| p.extension().is_some_and(|e| e == "app")).ok_or("Only the installed app can update itself.")?;
    let at = bundle.to_string_lossy();
    if at.contains("/AppTranslocation/") || at.starts_with("/Volumes/") {
        return Err("Drag NOSHTOCK into your Applications folder and open it from there. Then it can update itself.".into());
    }
    Ok(bundle.to_path_buf())
}

/// The installed app this program runs from, if it is one.
pub fn this_bundle() -> Option<PathBuf> {
    bundle_of(&std::env::current_exe().ok()?).ok()
}

fn program(bundle: &Path) -> Result<PathBuf, String> {
    let dir = bundle.join("Contents/MacOS");
    let mut found = fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).filter(|p| p.is_file());
    match (found.next(), found.next()) {
        (Some(p), None) => Ok(p),
        _ => Err("The new version is not packaged correctly.".into()),
    }
}

fn wait(child: &mut Child, limit: Duration) -> Result<bool, String> {
    let end = Instant::now() + limit;
    loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(s.success());
        }
        if Instant::now() > end {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn run(cmd: &str, args: &[&std::ffi::OsStr], limit: Duration) -> Result<String, String> {
    let mut c = Command::new(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("{cmd}: {e}"))?;
    if !wait(&mut c, limit)? {
        return Err(format!("{cmd} did not finish"));
    }
    let mut out = String::new();
    if let Some(mut o) = c.stdout.take() {
        o.read_to_string(&mut out).map_err(|e| e.to_string())?;
    }
    Ok(out.trim().to_string())
}

// ───────────────────────────── from the page ─────────────────────────────

fn web() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(900))
        .user_agent("NOSHTOCK (github.com/Ignosha/NOSHTOCK)")
        .build()
        .map_err(|e| e.to_string())
}

async fn published() -> Result<Option<Published>, String> {
    let r = web()?.get(format!("{RELEASES}/latest/download/latest.json")).send().await.map_err(|e| format!("GitHub did not answer: {e}"))?;
    if r.status().as_u16() == 404 {
        return Ok(None); // nothing is published yet
    }
    if !r.status().is_success() {
        return Err(format!("GitHub answered with HTTP {}", r.status().as_u16()));
    }
    let text = r.text().await.map_err(|e| e.to_string())?;
    serde_json::from_str::<Published>(&text).map_err(|e| e.to_string())?.check().map(Some)
}

fn why_blocked() -> Option<String> {
    if !cfg!(target_os = "macos") || built_as().is_none() {
        return Some("Only the published Mac app updates itself.".into());
    }
    std::env::current_exe().map_err(|e| e.to_string()).and_then(|p| bundle_of(&p)).err()
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Found, String> {
    let current = built_as().map(String::from);
    if let Some(why) = why_blocked() {
        return Ok(Found { current, latest: None, newer: false, failed_before: false, blocked: Some(why) });
    }
    let latest = published().await?.map(|p| p.version);
    let newer = latest.as_deref().and_then(parse) > current.as_deref().and_then(parse);
    let failed: Vec<String> = take(&work_dir(&app)?.join("failed-versions.json")).unwrap_or_default();
    let failed_before = latest.as_ref().is_some_and(|v| failed.contains(v));
    Ok(Found { current, latest, newer, failed_before, blocked: None })
}

/// Download the newest version, compare it with its published hash and start it once.
#[tauri::command]
pub async fn update_download(app: AppHandle) -> Result<String, String> {
    if let Some(why) = why_blocked() {
        return Err(why);
    }
    let new = published().await?.ok_or("No version is published yet.")?;
    if parse(&new.version) <= built_as().and_then(parse) {
        return Err("This is already the newest version.".into());
    }
    let work = work_dir(&app)?;
    let zip = work.join("new.zip");
    let mut res = web()?.get(format!("{RELEASES}/download/v{}/NOSHTOCK-update.zip", new.version)).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("The download answered with HTTP {}", res.status().as_u16()));
    }
    let mut file = fs::File::create(&zip).map_err(|e| e.to_string())?;
    let (mut hash, mut got) = (Sha256::new(), 0u64);
    while let Some(part) = res.chunk().await.map_err(|e| format!("The download stopped: {e}"))? {
        got += part.len() as u64;
        if got > new.size {
            return Err("The download is larger than published, so it was thrown away.".into());
        }
        hash.update(&part);
        file.write_all(&part).map_err(|e| e.to_string())?;
    }
    drop(file);
    if got != new.size || !hex::encode(hash.finalize()).eq_ignore_ascii_case(&new.sha256) {
        let _ = fs::remove_file(&zip);
        return Err("The download does not match what was published, so it was thrown away.".into());
    }
    let version = new.version.clone();
    tauri::async_runtime::spawn_blocking(move || stage(&work, &zip, &version)).await.map_err(|e| e.to_string())??;
    Ok(new.version)
}

fn stage(work: &Path, zip: &Path, version: &str) -> Result<(), String> {
    let staged = work.join("staged");
    let _ = fs::remove_dir_all(&staged);
    run("/usr/bin/ditto", &["-x".as_ref(), "-k".as_ref(), zip.as_os_str(), staged.as_os_str()], Duration::from_secs(300))?;
    let _ = fs::remove_file(zip);
    let app = staged.join(APP);
    let id = run("/usr/libexec/PlistBuddy", &["-c".as_ref(), "Print :CFBundleIdentifier".as_ref(), app.join("Contents/Info.plist").as_os_str()], Duration::from_secs(20))?;
    let says = run(&program(&app)?.to_string_lossy(), &["--app-version".as_ref()], Duration::from_secs(60)).map_err(|_| "The new version does not run on this Mac.")?;
    if id != APP_ID || says != version {
        return Err("The download is not the version that was published.".into());
    }
    put(&work.join("staged.json"), &version)
}

/// Hand over to the helper and quit. The page calls this only when nothing is trading.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    if let Some(why) = why_blocked() {
        return Err(why);
    }
    let work = work_dir(&app)?;
    let to: String = take(&work.join("staged.json")).ok_or("Nothing is downloaded yet.")?;
    let from = built_as().unwrap_or_default().to_string();
    if parse(&to) <= parse(&from) {
        return Err("This is already the newest version.".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = bundle_of(&exe)?;
    // With the sign-ins locked, macOS would hold the new version at a password box.
    let newer = program(&work.join("staged").join(APP))?;
    tauri::async_runtime::spawn_blocking(move || run(&newer.to_string_lossy(), &["--try-sign-ins".as_ref()], Duration::from_secs(20)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "Your Mac's keychain is locked, so the new version could not save your sign-ins. This version keeps running.")?;
    // Orders already on their way finish first, and nothing new starts after this.
    let _events = tokio::time::timeout(Duration::from_secs(60), events::LOCK.lock()).await.map_err(|_| "An order is still being handled.")?;
    let _futures = tokio::time::timeout(Duration::from_secs(60), engine::futures::LOCK.lock()).await.map_err(|_| "An order is still being handled.")?;
    let mut saved = BTreeMap::new();
    for name in SECRETS {
        if let Some(v) = vault::read(name)? {
            saved.insert(name.to_string(), v);
        }
    }
    put(&work.join("pending.json"), &Outcome { from, to, ok: true, why: String::new() })?;
    let mut cmd = Command::new(&exe);
    cmd.arg("--finish-update").arg(std::process::id().to_string()).arg(&bundle).arg(&work);
    cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    // Its own process group, so macOS does not end it together with this app.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut helper = cmd.spawn().map_err(|e| e.to_string())?;
    let body = serde_json::to_vec(&saved).map_err(|e| e.to_string())?;
    helper.stdin.take().ok_or("The helper did not start.")?.write_all(&body).map_err(|e| e.to_string())?;
    // The helper waits a minute. An app that cannot close itself by then is closed from outside.
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(20));
        pulse::end_now();
    });
    app.exit(0);
    Ok(())
}

/// The window loaded. Tells the helper so, and tells the page how the last update went.
#[tauri::command]
pub fn update_loaded(app: AppHandle) -> Result<Option<Outcome>, String> {
    let work = work_dir(&app)?;
    let me = built_as().unwrap_or_default().to_string();
    put(&work.join("loaded.json"), &me)?;
    let _ = fs::remove_file(work.join("staged.json"));
    let read = |name: &str| {
        let path = work.join(name);
        let o = take::<Outcome>(&path);
        let _ = fs::remove_file(path); // told once; the helper keeps its own copy
        o
    };
    let (failed, done) = (read("failed.json"), read("pending.json"));
    Ok(failed.or(done.filter(|o| o.to == me)))
}

/// Lets the helper stop a version that opened but never showed its window.
pub fn started(app: &AppHandle) {
    if let Ok(work) = work_dir(app) {
        let _ = put(&work.join("started.json"), &std::process::id());
    }
}

// ───────────────────────────── the helper ─────────────────────────────

/// Runs instead of the app when one of the helper's arguments is present.
pub fn cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let code = |r: Result<(), String>| {
        if let Err(e) = &r {
            eprintln!("{e}");
        }
        i32::from(r.is_err())
    };
    match args.get(1)?.as_str() {
        "--app-version" => {
            println!("{}", built_as().unwrap_or("local"));
            Some(0)
        }
        "--try-sign-ins" => Some(code(try_sign_ins())),
        "--adopt-sign-ins" => Some(code(read_saved().and_then(|s| adopt(&s)))),
        "--finish-update" if args.len() == 5 => Some(code(read_saved().and_then(|s| {
            let pid = args[2].parse().map_err(|_| "bad process id")?;
            finish(pid, Path::new(&args[3]), Path::new(&args[4]), &s, Duration::from_secs(120))
        }))),
        _ => None,
    }
}

type Saved = BTreeMap<String, String>;

fn read_saved() -> Result<Saved, String> {
    let mut text = String::new();
    std::io::stdin().take(1 << 20).read_to_string(&mut text).map_err(|e| e.to_string())?;
    let all: Saved = serde_json::from_str(&text).map_err(|_| "unreadable sign-ins")?;
    Ok(all.into_iter().filter(|(k, _)| SECRETS.contains(&k.as_str())).collect())
}

/// Remove the other version's copy. The keyring library reads an item before
/// deleting it, and macOS answers that with a password prompt. Apple's own tool
/// deletes without reading.
fn forget(name: &str) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return vault::erase(name);
    }
    let mut c = Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-s", crate::KEYRING_SERVICE, "-a", name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    wait(&mut c, Duration::from_secs(15)).map(|_| ()) // fails when there was nothing to delete
}

/// Save the sign-ins again as this program, so macOS lets it read them without asking.
fn adopt(saved: &Saved) -> Result<(), String> {
    for (name, value) in saved {
        forget(name)?;
        vault::write(name, value)?;
        if vault::stored(name)?.as_ref() != Some(value) {
            return Err(format!("{name} was not saved"));
        }
    }
    Ok(())
}

/// Can this program save and read a sign-in without a person? Nothing real is touched.
fn try_sign_ins() -> Result<(), String> {
    const TRY: &str = "noshtock.try";
    forget(TRY)?;
    vault::write(TRY, "ok")?;
    let read = vault::stored(TRY)?;
    forget(TRY)?;
    if read.as_deref() == Some("ok") { Ok(()) } else { Err("not saved".into()) }
}

fn hand_over(bundle: &Path, saved: &Saved) -> Result<(), String> {
    if saved.is_empty() {
        return Ok(());
    }
    let mut c = Command::new(program(bundle)?).arg("--adopt-sign-ins").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    let body = serde_json::to_vec(saved).map_err(|e| e.to_string())?;
    let sent = c.stdin.take().map(|mut i| i.write_all(&body));
    let done = wait(&mut c, Duration::from_secs(60))?;
    if done && matches!(sent, Some(Ok(()))) { Ok(()) } else { Err("Your saved sign-ins could not be moved to the new version.".into()) }
}

fn alive(pid: u32) -> bool {
    Command::new("/bin/kill").arg("-0").arg(pid.to_string()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

fn until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while !done() {
        if Instant::now() > end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    true
}

fn open(bundle: &Path) {
    let _ = Command::new("/usr/bin/open").arg("-n").arg(bundle).status();
}

/// Put the new app where the old one was, keeping the old one.
fn swap(bundle: &Path, work: &Path) -> Result<(), String> {
    let (staged, previous) = (work.join("staged").join(APP), work.join("previous.app"));
    if !staged.is_dir() {
        return Err("The new version is missing.".into());
    }
    if previous.exists() {
        fs::remove_dir_all(&previous).map_err(|e| e.to_string())?;
    }
    fs::rename(bundle, &previous).map_err(|e| format!("macOS did not allow the app to be replaced ({e})."))?;
    fs::rename(&staged, bundle).map_err(|e| {
        let _ = fs::rename(&previous, bundle);
        format!("macOS did not allow the app to be replaced ({e}).")
    })
}

fn swap_back(bundle: &Path, work: &Path) -> Result<(), String> {
    let broken = work.join("broken.app");
    let _ = fs::remove_dir_all(&broken);
    fs::rename(bundle, &broken).map_err(|e| e.to_string())?;
    fs::rename(work.join("previous.app"), bundle).map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(&broken);
    Ok(())
}

fn finish(old: u32, bundle: &Path, work: &Path, saved: &Saved, patience: Duration) -> Result<(), String> {
    let plan: Outcome = take(&work.join("pending.json")).ok_or("no update is pending")?;
    if !until(Duration::from_secs(60), || !alive(old)) {
        let _ = Command::new("/bin/kill").arg("-9").arg(old.to_string()).status();
    }
    if !until(Duration::from_secs(10), || !alive(old)) {
        let _ = fs::remove_file(work.join("pending.json"));
        return Err("the app did not quit".into());
    }
    let loaded = work.join("loaded.json");
    let started = work.join("started.json");
    let _ = fs::remove_file(&loaded);
    let _ = fs::remove_file(&started);
    let mut swapped = false;
    let result = swap(bundle, work).and_then(|()| {
        swapped = true;
        hand_over(bundle, saved)?;
        open(bundle);
        if until(patience, || take::<String>(&loaded).as_deref() == Some(plan.to.as_str())) {
            Ok(())
        } else {
            Err("The new version did not open.".into())
        }
    });
    let Err(why) = result else {
        let _ = fs::remove_file(work.join("pending.json"));
        let _ = fs::remove_dir_all(work.join("staged"));
        return Ok(());
    };
    if swapped {
        if let Some(pid) = take::<u32>(&started).filter(|p| alive(*p)) {
            let _ = Command::new("/bin/kill").arg("-9").arg(pid.to_string()).status();
        }
        swap_back(bundle, work)?;
        let _ = hand_over(bundle, saved);
    }
    let mut failed: Vec<String> = take(&work.join("failed-versions.json")).unwrap_or_default();
    failed.push(plan.to.clone());
    let _ = put(&work.join("failed-versions.json"), &failed);
    let _ = put(&work.join("failed.json"), &Outcome { ok: false, why: why.clone(), ..plan });
    let _ = fs::remove_file(work.join("pending.json"));
    open(bundle);
    Err(why)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_as_numbers() {
        assert!(parse("0.1.100") > parse("0.1.99"));
        for bad in ["", "1.2", "1.2.3.4", "v1.2.3", "1.2.x", "1..3", "../1.2.3", "1.2.+3"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        let p = |version: &str, sha: String, size| Published { version: version.into(), sha256: sha, size }.check().is_ok();
        assert!(p("0.1.50", "a".repeat(64), 10));
        assert!(!p("0.1.50/../x", "a".repeat(64), 10));
        assert!(!p("0.1.50", "a".repeat(63), 10));
        assert!(!p("0.1.50", "a".repeat(64), MAX_BYTES + 1));
    }

    #[test]
    fn only_an_installed_app_is_replaced() {
        assert_eq!(bundle_of(Path::new("/Applications/NOSHTOCK.app/Contents/MacOS/noshtock")).unwrap(), Path::new("/Applications/NOSHTOCK.app"));
        for p in ["/Volumes/NOSHTOCK/NOSHTOCK.app/Contents/MacOS/noshtock", "/private/var/folders/x/AppTranslocation/1/d/NOSHTOCK.app/Contents/MacOS/noshtock", "/src/target/release/noshtock"] {
            assert!(bundle_of(Path::new(p)).is_err(), "{p}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_version_that_never_opens_is_undone() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("noshtock-update-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (bundle, work) = (root.join(APP), root.join("work"));
        let make = |at: &Path, name: &str| {
            fs::create_dir_all(at.join("Contents/MacOS")).unwrap();
            let exe = at.join("Contents/MacOS/noshtock");
            fs::write(&exe, "#!/bin/sh\ncat >/dev/null\n").unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            fs::write(at.join("who"), name).unwrap();
        };
        make(&bundle, "old");
        make(&work.join("staged").join(APP), "new");
        let plan = Outcome { from: "0.1.1".into(), to: "0.1.2".into(), ok: true, why: String::new() };
        put(&work.join("pending.json"), &plan).unwrap();
        let saved = Saved::from([("kalshi.key_id".to_string(), "x".to_string())]);
        assert!(finish(u32::MAX / 2, &bundle, &work, &saved, Duration::from_secs(1)).is_err());
        assert_eq!(fs::read_to_string(bundle.join("who")).unwrap(), "old");
        assert_eq!(take::<Vec<String>>(&work.join("failed-versions.json")).unwrap(), ["0.1.2"]);
        assert!(!take::<Outcome>(&work.join("failed.json")).unwrap().ok);
        assert!(!work.join("pending.json").exists());
        fs::remove_dir_all(&root).unwrap();
    }
}
