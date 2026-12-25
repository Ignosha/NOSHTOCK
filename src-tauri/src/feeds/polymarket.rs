//! Polymarket's public odds, read only. A second opinion on a Kalshi price;
//! nothing is ever traded there.

use super::{get, get_now, num};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Serialize, Clone, Debug)]
pub struct Odds {
    pub event: String,
    pub question: String,
    pub yes: f64,
    pub bid: Option<f64>,
    pub ask: Option<f64>,
    pub ends: String,
    pub volume: Option<f64>,
}

/// Lists arrive as JSON text inside JSON.
fn list(v: &Value) -> Vec<Value> {
    v.as_array().cloned().or_else(|| serde_json::from_str(v.as_str()?).ok()).unwrap_or_default()
}

pub fn read(v: &Value) -> Vec<Odds> {
    let mut out = vec![];
    for e in v["events"].as_array().into_iter().flatten() {
        for m in e["markets"].as_array().into_iter().flatten() {
            if m["closed"].as_bool() == Some(true) || m["active"].as_bool() == Some(false) {
                continue;
            }
            // Only plain Yes/No questions can be compared with a Kalshi contract.
            let (names, prices) = (list(&m["outcomes"]), list(&m["outcomePrices"]));
            let Some(i) = names.iter().position(|n| n.as_str().is_some_and(|n| n.eq_ignore_ascii_case("yes"))) else { continue };
            let Some(yes) = prices.get(i).and_then(num).filter(|p| (0.0..=1.0).contains(p)) else { continue };
            out.push(Odds {
                event: e["title"].as_str().unwrap_or("").into(),
                question: m["question"].as_str().unwrap_or("").into(),
                yes,
                bid: num(&m["bestBid"]),
                ask: num(&m["bestAsk"]),
                ends: m["endDate"].as_str().or(e["endDate"].as_str()).unwrap_or("").chars().take(10).collect(),
                volume: num(&m["volume"]),
            });
        }
    }
    out.sort_by(|a, b| b.volume.unwrap_or(0.0).total_cmp(&a.volume.unwrap_or(0.0)));
    out.truncate(40);
    out
}

pub async fn search(db: &Path, text: &str) -> Result<Vec<Odds>, String> {
    let q: String = text.trim().chars().take(100).flat_map(|c| if c.is_ascii_alphanumeric() { c.to_string().chars().collect::<Vec<_>>() } else { "%20".chars().collect() }).collect();
    if q.is_empty() {
        return Err("Type something to search for.".into());
    }
    Ok(read(&get(db, &format!("https://gamma-api.polymarket.com/public-search?q={q}&limit_per_type=10&events_status=active"), 60).await?))
}

/// The "Up" side of the 15-minute contract on this coin that began at `start`.
pub async fn up_token(coin: &str, start: i64) -> Result<String, String> {
    let v = get_now(&format!("https://gamma-api.polymarket.com/events?slug={}-updown-15m-{start}", coin.to_ascii_lowercase())).await?;
    token(&v).ok_or(format!("Polymarket has no {coin} contract for this quarter hour"))
}
fn token(v: &Value) -> Option<String> {
    let m = &v[0]["markets"][0];
    let i = list(&m["outcomes"]).iter().position(|n| n.as_str() == Some("Up"))?;
    list(&m["clobTokenIds"]).get(i)?.as_str().filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit())).map(String::from)
}

/// The middle of the best offers, or an error when they are too far apart to mean a price.
pub async fn middle(token: &str) -> Result<f64, String> {
    between(&get_now(&format!("https://clob.polymarket.com/book?token_id={token}")).await?).ok_or("Polymarket's offers are too far apart".into())
}
fn between(v: &Value) -> Option<f64> {
    let prices = |k: &str| v[k].as_array().into_iter().flatten().filter_map(|x| num(&x["price"])).collect::<Vec<_>>();
    let (bid, ask) = (prices("bids").into_iter().reduce(f64::max)?, prices("asks").into_iter().reduce(f64::min)?);
    (bid < ask && ask - bid <= 0.03).then_some((bid + ask) / 2.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_quarter_hour_contract() {
        let v = json!([{"markets": [{"outcomes": "[\"Up\", \"Down\"]", "clobTokenIds": "[\"11\", \"22\"]"}]}]);
        assert_eq!(token(&v).as_deref(), Some("11"));
        assert_eq!(token(&json!([])), None);
        let book = |b: &str, a: &str| json!({"bids": [{"price": "0.01"}, {"price": b}], "asks": [{"price": "0.99"}, {"price": a}]});
        assert!((between(&book("0.50", "0.52")).unwrap() - 0.51).abs() < 1e-9);
        assert!(between(&book("0.40", "0.52")).is_none() && between(&json!({"bids": [], "asks": []})).is_none());
    }

    #[test]
    fn keeps_open_yes_no_questions() {
        let m = |q: &str, closed: bool, names: &str| json!({"question": q, "closed": closed, "active": true, "outcomes": names, "outcomePrices": "[\"0.20\", \"0.80\"]", "volume": "10", "bestBid": 0.19});
        let v = json!({"events": [{"title": "E", "endDate": "2026-12-31T00:00:00Z", "markets": [m("a", false, "[\"Yes\", \"No\"]"), m("b", true, "[\"Yes\", \"No\"]"), m("c", false, "[\"Lakers\", \"Heat\"]")]}]});
        let got = read(&v);
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].yes, got[0].bid, got[0].ends.as_str()), (0.2, Some(0.19), "2026-12-31"));
        assert!(read(&json!({})).is_empty());
    }
}
