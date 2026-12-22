//! Free public data. Every reader returns `Err` or `None` when a source is
//! unreachable, stale or malformed, and the gate treats both as a refusal.

pub mod catalysts;
pub mod crypto;
pub mod kalshi;

use crate::db;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri_plugin_http::reqwest;

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("NOSHTOCK/0.2 (personal research desk; github.com/Ignosha/NOSHTOCK)")
        .build()
        .map_err(|e| e.to_string())
}

/// GET with a local cache, so repeated cycles do not hit rate limits.
pub async fn get(db_path: &Path, url: &str, ttl: i64) -> Result<serde_json::Value, String> {
    serde_json::from_str(&get_text(db_path, url, ttl).await?).map_err(|_| format!("{url}: not JSON"))
}

pub async fn get_text(db_path: &Path, url: &str, ttl: i64) -> Result<String, String> {
    if ttl > 0 {
        if let Some(hit) = db::cached(&db::open(db_path)?, url, now() - ttl) {
            return Ok(hit);
        }
    }
    let res = client()?.get(url).send().await.map_err(|e| format!("{url}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("{url}: HTTP {}", res.status().as_u16()));
    }
    let body = res.text().await.map_err(|e| e.to_string())?;
    if ttl > 0 {
        db::cache(&db::open(db_path)?, url, &body, now())?;
    }
    Ok(body)
}

/// Numbers arrive as JSON numbers or as strings, depending on the source.
pub fn num(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()).filter(|x: &f64| x.is_finite())
}
