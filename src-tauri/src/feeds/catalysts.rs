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
    pub station: &'static str,
}

/// Coordinates of the weather stations these daily-high contracts settle on.
pub const CITIES: [City; 4] = [
    City { series: "KXHIGHNY", name: "New York", point: "40.7790,-73.9693", station: "KNYC" },
    City { series: "KXHIGHMIA", name: "Miami", point: "25.7906,-80.3164", station: "KMIA" },
    City { series: "KXHIGHCHI", name: "Chicago", point: "41.7842,-87.7553", station: "KMDW" },
    City { series: "KXHIGHAUS", name: "Austin", point: "30.1945,-97.6699", station: "KAUS" },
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

/// The rest of today: its local date, the highest hour still forecast, and the
/// UTC offset the forecast is written in.
pub fn read_rest_of_today(v: &Value) -> Option<(String, f64, String)> {
    let periods = v["properties"]["periods"].as_array()?;
    let first = periods.first()?["startTime"].as_str()?;
    let (day, offset) = (first.get(..10)?, first.get(19..)?);
    let max = periods.iter().filter(|p| p["startTime"].as_str().is_some_and(|s| s.starts_with(day)) && p["temperatureUnit"].as_str() == Some("F")).filter_map(|p| num(&p["temperature"])).reduce(f64::max)?;
    Some((day.into(), max, offset.into()))
}

/// Highest temperature (°F) the station has reported today, if it is reporting.
pub fn read_observed(v: &Value, day: &str, offset: &str, at: i64) -> Option<f64> {
    let midnight = super::parse_utc(&format!("{day}T00:00:00{offset}"))?;
    let seen: Vec<(i64, f64)> = v["features"].as_array()?.iter().filter_map(|f| {
        let p = &f["properties"];
        Some((super::parse_utc(p["timestamp"].as_str()?)?, num(&p["temperature"]["value"])? * 1.8 + 32.0))
    }).filter(|(t, _)| *t >= midnight && *t <= at + 600).collect();
    if at - seen.iter().map(|x| x.0).max()? > 2 * 3600 {
        return None; // the station has stopped reporting
    }
    seen.into_iter().map(|x| x.1).reduce(f64::max)
}

pub async fn observed(db_path: &Path, city: &City, day: &str, offset: &str) -> Option<f64> {
    let v = get(db_path, &format!("https://api.weather.gov/stations/{}/observations?limit=200", city.station), 300).await.ok()?;
    read_observed(&v, day, offset, super::now())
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
    pub vix: Option<(String, f64)>,
    /// 10-year minus 2-year Treasury yield, in points.
    pub yield_curve: Option<(String, f64)>,
    /// Extra yield on junk bonds, in points, now and about three months ago.
    pub credit_spread: Option<(String, f64)>,
    pub credit_spread_before: Option<(String, f64)>,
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
    let credit = read("BAMLH0A0HYM2").await;
    Macro {
        cpi_yoy: yoy,
        fed_funds: read("FEDFUNDS").await.pop(),
        unemployment: read("UNRATE").await.pop(),
        vix: read("VIXCLS").await.pop(),
        yield_curve: read("T10Y2Y").await.pop(),
        credit_spread_before: credit.len().checked_sub(64).map(|i| credit[i].clone()),
        credit_spread: credit.last().cloned(),
    }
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
    fn reads_what_has_already_happened_today() {
        let v = json!({"properties": {"periods": day("2026-12-22", 5, 50)}});
        let (date, max, offset) = read_rest_of_today(&v).unwrap();
        assert_eq!((date.as_str(), max, offset.as_str()), ("2026-12-22", 54.0, "-05:00"));
        let obs = json!({"features": [
            {"properties": {"timestamp": "2026-12-22T18:51:00+00:00", "temperature": {"value": 10.0}}},
            {"properties": {"timestamp": "2026-12-22T17:51:00+00:00", "temperature": {"value": null}}},
            {"properties": {"timestamp": "2026-12-22T03:51:00+00:00", "temperature": {"value": 30.0}}}]});
        let at = crate::feeds::parse_utc("2026-12-22T19:30:00Z").unwrap();
        assert_eq!(read_observed(&obs, "2026-12-22", "-05:00", at), Some(50.0));
        assert_eq!(read_observed(&obs, "2026-12-22", "-05:00", at + 7200), None);
    }

    #[test]
    fn skips_missing_fred_points() {
        assert_eq!(read_series("observation_date,X\n2026-10-01,.\n2026-11-01,4.5\n"), vec![("2026-11-01".to_string(), 4.5)]);
        assert!(read_series("<html>").is_empty());
    }
}
