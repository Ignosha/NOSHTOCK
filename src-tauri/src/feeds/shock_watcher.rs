//! Watches for sudden news and pulls resting orders before they are picked off.
//! NOAA alerts for the weather cities, GDELT headline bursts for crypto, and the
//! fixed hours of US data releases. Finnhub needs a key, so it is not used.

use super::{catalysts, get, get_text, now};
use crate::engine::{self, engine};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::time::Duration;

pub const NOAA: &str = "NOAA";
pub const FRED: &str = "FRED";
pub const GDELT: &str = "GDELT";
const PAUSE: i64 = 30 * 60;

/// Major US figures come out at 8:30 and Fed decisions at 14:00 Eastern. Both
/// the summer and winter UTC times are covered.
pub fn release_window(at: i64) -> bool {
    let minute = at.rem_euclid(86_400) / 60;
    let weekday = (at.div_euclid(86_400) + 4).rem_euclid(7);
    (1..=5).contains(&weekday) && [12 * 60 + 30, 13 * 60 + 30, 18 * 60, 19 * 60].iter().any(|t| (t - 5..=t + 5).contains(&minute))
}

fn alert_ids(v: &Value) -> Option<Vec<(String, String)>> {
    Some(v["features"].as_array()?.iter().filter_map(|f| Some((f["properties"]["id"].as_str()?.into(), f["properties"]["event"].as_str()?.into()))).collect())
}

/// A burst is at least 8 outlets and three times what recent checks found.
pub fn burst(past: &VecDeque<usize>, n: usize) -> bool {
    if past.len() < 6 {
        return false;
    }
    let mut xs: Vec<_> = past.iter().copied().collect();
    xs.sort_unstable();
    n >= 8 && n >= 3 * xs[xs.len() / 2].max(1)
}

fn shock(scope: &str, why: String) {
    engine().live_mut().shocks.insert(scope.into(), (now() + PAUSE, why.clone()));
    engine::pull(&why);
}

pub async fn run(db: PathBuf) {
    let mut seen: HashMap<&str, HashSet<String>> = HashMap::new();
    let mut past: VecDeque<usize> = VecDeque::new();
    let (mut news_at, mut fred_at) = (0, 0);
    loop {
        for city in &catalysts::CITIES {
            let got = get(&db, &format!("https://api.weather.gov/alerts/active?point={}", city.point), 0).await;
            match got.as_ref().ok().and_then(alert_ids) {
                Some(alerts) => {
                    engine().live_mut().alive(NOAA, engine::ws_state::now_ms());
                    let first = !seen.contains_key(city.series);
                    let known = seen.entry(city.series).or_default();
                    for (id, event) in alerts {
                        if known.insert(id) && !first {
                            shock(city.series, format!("New weather alert for {}: {event}", city.name));
                        }
                    }
                }
                None => engine().live_mut().feeds.entry(NOAA).or_default().note = got.err().unwrap_or_else(|| "unreadable".into()),
            }
        }
        if now() - news_at >= 300 {
            news_at = now();
            let url = "https://api.gdeltproject.org/api/v2/doc/doc?query=(bitcoin%20OR%20cryptocurrency%20OR%20ethereum)%20(hack%20OR%20halted%20OR%20crash%20OR%20ban%20OR%20liquidation)%20sourcelang:english&mode=artlist&format=json&maxrecords=75&timespan=60min";
            match get(&db, url, 0).await {
                Ok(v) => {
                    engine().live_mut().alive(GDELT, engine::ws_state::now_ms());
                    let outlets: HashSet<&str> = v["articles"].as_array().into_iter().flatten().filter_map(|a| a["domain"].as_str()).collect();
                    if burst(&past, outlets.len()) {
                        shock("crypto", format!("Crypto news burst: {} outlets in an hour", outlets.len()));
                    }
                    past.push_back(outlets.len());
                    while past.len() > 24 {
                        past.pop_front();
                    }
                }
                Err(e) => engine().live_mut().feeds.entry(GDELT).or_default().note = e,
            }
        }
        if now() - fred_at >= 3600 {
            match get_text(&db, "https://fred.stlouisfed.org/graph/fredgraph.csv?id=FEDFUNDS", 0).await {
                Ok(t) if !catalysts::read_series(&t).is_empty() => {
                    fred_at = now();
                    engine().live_mut().alive(FRED, engine::ws_state::now_ms());
                }
                Ok(_) => engine().live_mut().feeds.entry(FRED).or_default().note = "unreadable".into(),
                Err(e) => engine().live_mut().feeds.entry(FRED).or_default().note = e,
            }
        }
        tokio::time::sleep(Duration::from_secs(20)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_release_times_and_news_bursts() {
        let t = |s| crate::feeds::parse_utc(s).unwrap();
        assert!(release_window(t("2026-12-22T13:28:00Z")));
        assert!(!release_window(t("2026-12-22T13:40:00Z")));
        assert!(!release_window(t("2026-12-20T13:30:00Z"))); // Sunday
        let calm: VecDeque<_> = vec![2, 3, 2, 4, 3, 2].into();
        assert!(burst(&calm, 9) && !burst(&calm, 7) && !burst(&VecDeque::new(), 50));
    }
}
