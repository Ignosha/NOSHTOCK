//! What the engine needs from the desktop app. The server build has its own version.

use serde::Serialize;
use std::future::Future;
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

pub use tauri_plugin_http::reqwest;

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Remember the app and return where its database lives.
pub fn set(app: AppHandle) -> Result<PathBuf, String> {
    let db = crate::db_path(&app)?;
    let _ = APP.set(app);
    Ok(db)
}
pub fn db_path() -> Option<PathBuf> {
    crate::db_path(APP.get()?).ok()
}
pub fn keys() -> Option<crate::feeds::kalshi::Keys> {
    crate::kalshi_keys().ok().flatten()
}
pub fn emit<T: Serialize + Clone>(name: &str, payload: T) {
    if let Some(a) = APP.get() {
        let _ = a.emit(name, payload);
    }
}
pub fn notify(text: &str) {
    if let Some(a) = APP.get() {
        let _ = a.notification().builder().title("NOSHTOCK").body(text).show();
    }
}
pub fn spawn(f: impl Future<Output = ()> + Send + 'static) {
    tauri::async_runtime::spawn(f);
}
pub fn block_on<T>(f: impl Future<Output = T>) -> T {
    tauri::async_runtime::block_on(f)
}
