//! What the engine needs from a server: files, a log and environment settings.

use crate::feeds::kalshi::Keys;
use serde::Serialize;
use std::future::Future;
use std::path::PathBuf;

pub use reqwest;

pub fn db_path() -> Option<PathBuf> {
    let dir = std::env::var_os("NOSHTOCK_DIR").map(PathBuf::from).or_else(|| Some(PathBuf::from(std::env::var_os("HOME")?).join(".noshtock")))?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("noshtock.db"))
}
/// A server has no keychain, so the key is a file only its owner can read.
pub fn keys() -> Option<Keys> {
    let path = std::env::var("KALSHI_KEY_FILE").ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let open = std::fs::metadata(&path).ok()?.permissions().mode() & 0o077;
        if open != 0 {
            eprintln!("{path} can be read by other users. Run: chmod 600 {path}");
            return None;
        }
    }
    Some(Keys { id: std::env::var("KALSHI_KEY_ID").ok()?, pem: std::fs::read_to_string(path).ok()? })
}
pub fn emit<T: Serialize + Clone>(name: &str, payload: T) {
    if name == "engine-log" {
        println!("{}", serde_json::to_string(&payload).unwrap_or_default());
    }
}
pub fn notify(text: &str) {
    println!("ALERT {text}");
}
pub fn spawn(f: impl Future<Output = ()> + Send + 'static) {
    tokio::spawn(f);
}
pub fn block_on<T>(f: impl Future<Output = T>) -> T {
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(f))
}
