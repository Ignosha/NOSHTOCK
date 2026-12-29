//! Free public data. Every reader returns `Err` or `None` when a source is
//! unreachable, stale or malformed, and the gate treats both as a refusal.

pub mod catalysts;
pub mod crypto;
pub mod kalshi;
pub mod polymarket;
pub mod polymarket_us;
pub mod shock_watcher;

use crate::db;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use crate::host::reqwest;

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// One client for everything, so connections stay open between requests
/// instead of paying for a new handshake every time.
pub fn client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let c = reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Duration::from_secs(30))
        .tcp_nodelay(true)
        .timeout(Duration::from_secs(15))
        .user_agent("NOSHTOCK/0.2 (personal research desk; github.com/Ignosha/NOSHTOCK)")
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| c).clone())
}

/// GET with a local cache, so repeated cycles do not hit rate limits.
pub async fn get(db_path: &Path, url: &str, ttl: i64) -> Result<serde_json::Value, String> {
    serde_json::from_str(&get_text(db_path, url, ttl).await?).map_err(|_| format!("{url}: not JSON"))
}

async fn fetch(url: &str) -> Result<String, String> {
    let res = client()?.get(url).send().await.map_err(|e| format!("{url}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("{url}: HTTP {}", res.status().as_u16()));
    }
    res.text().await.map_err(|e| e.to_string())
}

/// Kalshi limits how often it can be asked. Scans take turns here, which
/// leaves room for the requests that cannot wait.
async fn pace() {
    static NEXT: tokio::sync::Mutex<Option<tokio::time::Instant>> = tokio::sync::Mutex::const_new(None);
    let mut next = NEXT.lock().await;
    if let Some(t) = *next {
        tokio::time::sleep_until(t).await;
    }
    *next = Some(tokio::time::Instant::now() + Duration::from_millis(150));
}

/// Straight to the source, ahead of the queue and never cached.
pub async fn get_now(url: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str(&fetch(url).await?).map_err(|_| format!("{url}: not JSON"))
}

pub async fn get_text(db_path: &Path, url: &str, ttl: i64) -> Result<String, String> {
    if ttl > 0 {
        if let Some(hit) = db::cached(&db::open(db_path)?, url, now() - ttl) {
            return Ok(hit);
        }
    }
    let kalshi = url.contains("kalshi.com");
    if kalshi {
        pace().await;
    }
    let mut got = fetch(url).await;
    if kalshi && got.as_ref().is_err_and(|e| e.ends_with("HTTP 429")) {
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        pace().await;
        got = fetch(url).await;
    }
    let body = got?;
    if ttl > 0 {
        db::cache(&db::open(db_path)?, url, &body, now())?;
    }
    Ok(body)
}

/// `2026-12-22T21:15:00Z`, with optional fraction or offset, to Unix seconds.
pub fn parse_utc(s: &str) -> Option<i64> {
    let n = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let tail = s.get(19..)?.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let offset = match tail {
        "" | "Z" => 0,
        t => (if t.starts_with('-') { -1 } else { 1 }) * (t.get(1..3)?.parse::<i64>().ok()? * 3600 + t.get(4..6)?.parse::<i64>().ok()? * 60),
    };
    // Days since 1970, counting years from March so leap days fall at the end.
    let y = if m <= 2 { y - 1 } else { y };
    let day_of_year = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = 365 * y + y / 4 - y / 100 + y / 400 + day_of_year - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss - offset)
}

/// Unix seconds to `2026-12-29`, by UTC.
pub fn date(at: i64) -> String {
    // Civil date from days since 1970.
    let z = at.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    format!("{}-{m:02}-{d:02}", yoe + era * 400 + i64::from(m <= 2))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_times() {
        let p = super::parse_utc;
        assert_eq!(p("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(p("2024-02-29T12:00:00Z"), Some(1_709_208_000));
        assert_eq!(p("2026-12-22T21:15:00.123Z"), p("2026-12-22T16:15:00-05:00"));
        assert_eq!(p("soon"), None);
    }
}

/// Numbers arrive as JSON numbers or as strings, depending on the source.
pub fn num(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()).filter(|x: &f64| x.is_finite())
}
