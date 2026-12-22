//! Official US data without a key: FRED's public CSV and the National Weather
//! Service forecast.

use super::{get, get_text, num};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

pub struct City {
    pub series: &'static str,
    pub name: &'static str,
    pub point: &'static str,
}

/// Coordinates of the weather stations these daily-high contracts settle on.
pub const CITIES: [City; 4] = [
    City { series: "KXHIGHNY", name: "New York", point: "40.7790,-73.9693" },
    City { series: "KXHIGHMIA", name: "Miami", point: "25.7906,-80.3164" },
    City { series: "KXHIGHCHI", name: "Chicago", point: "41.7842,-87.7553" },
    City { series: "KXHIGHAUS", name: "Austin", point: "30.1945,-97.6699" },
];

/// Highest hourly forecast for one local date, only when that whole day is
/// still ahead: today's high may already have happened.
pub fn read_high(v: &Value, date: &str) -> Option<f64> {
    let periods = v["properties"]["periods"].as_array()?;
    let day = |p: &Value| p["startTime"].as_str().and_then(|s| s.get(..10)).map(String::from);
    if day(periods.first()?)?.as_str() >= date {
        return None;
    }
    let temps: Vec<f64> = periods
        .iter()
        .filter(|p| day(p).as_deref() == Some(date) && p["temperatureUnit"].as_str() == Some("F"))
        .filter_map(|p| num(&p["temperature"]))
        .collect();
    if temps.len() < 23 {
        return None;
    }
    temps.into_iter().reduce(f64::max)
}

pub async fn forecast(db_path: &Path, city: &City) -> Result<Value, String> {
    let point = get(db_path, &format!("https://api.weather.gov/points/{}", city.point), 86_400).await?;
    let url = point["properties"]["forecastHourly"].as_str().filter(|u| u.starts_with("https://api.weather.gov/")).ok_or("no hourly forecast link")?;
    get(db_path, url, 1800).await
}

/// Dates and values from a FRED CSV, skipping missing points.
pub fn read_series(csv: &str) -> Vec<(String, f64)> {
    csv.lines().skip(1).filter_map(|l| l.split_once(',')).filter_map(|(d, v)| Some((d.to_string(), v.trim().parse().ok()?))).collect()
}

#[derive(Serialize)]
pub struct Macro {
    pub cpi_yoy: Option<(String, f64)>,
    pub fed_funds: Option<(String, f64)>,
    pub unemployment: Option<(String, f64)>,
}

pub async fn macro_data(db_path: &Path) -> Macro {
    let read = |id: &'static str| async move {
        get_text(db_path, &format!("https://fred.stlouisfed.org/graph/fredgraph.csv?id={id}"), 6 * 3600).await.map(|t| read_series(&t)).unwrap_or_default()
    };
    let cpi = read("CPIAUCSL").await;
    let yoy = cpi.last().and_then(|(d, v)| {
        // Match the same month a year earlier: a skipped month must not shift the comparison.
        let year: i32 = d.get(..4)?.parse().ok()?;
        let then = format!("{}{}", year - 1, d.get(4..)?);
        let old = cpi.iter().find(|x| x.0 == then)?.1;
        Some((d.clone(), v / old - 1.0))
    });
    Macro { cpi_yoy: yoy, fed_funds: read("FEDFUNDS").await.pop(), unemployment: read("UNRATE").await.pop() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn day(date: &str, hours: usize, base: i64) -> Vec<Value> {
        (0..hours).map(|h| json!({"startTime": format!("{date}T{h:02}:00:00-05:00"), "temperature": base + h as i64, "temperatureUnit": "F"})).collect()
    }

    #[test]
    fn uses_only_complete_future_days() {
        let mut p = day("2026-12-22", 5, 50);
        p.extend(day("2026-12-23", 24, 60));
        p.extend(day("2026-12-24", 10, 70));
        let v = json!({"properties": {"periods": p}});
        assert_eq!(read_high(&v, "2026-12-23"), Some(83.0));
        assert_eq!(read_high(&v, "2026-12-22"), None);
        assert_eq!(read_high(&v, "2026-12-24"), None);
        assert_eq!(read_high(&json!({}), "2026-12-23"), None);
    }

    #[test]
    fn skips_missing_fred_points() {
        assert_eq!(read_series("observation_date,X\n2026-10-01,.\n2026-11-01,4.5\n"), vec![("2026-11-01".to_string(), 4.5)]);
        assert!(read_series("<html>").is_empty());
    }
}
