//! Kalshi event contracts. Market data is public. Trading uses the person's own
//! API key, read from the OS keychain for each request and never logged.

use super::{client, get, num};
use base64::Engine;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs8::DecodePrivateKey;
use rsa::pss::BlindedSigningKey;
use rsa::rand_core::OsRng;
use rsa::signature::{RandomizedSigner, SignatureEncoding};
use rsa::RsaPrivateKey;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri_plugin_http::reqwest::Method;

const HOST: &str = "https://external-api.kalshi.com";
const ROOT: &str = "/trade-api/v2";

#[derive(Clone, Debug, Serialize)]
pub struct Market {
    pub ticker: String,
    pub event: String,
    pub title: String,
    pub yes_bid: Option<f64>,
    pub yes_ask: Option<f64>,
    pub kind: String,
    pub floor: Option<f64>,
    pub cap: Option<f64>,
    pub status: String,
    pub result: String,
}

pub fn read_market(m: &Value) -> Option<Market> {
    let text = |k: &str| m[k].as_str().unwrap_or("").to_string();
    let price = |k: &str| num(&m[k]).filter(|p| *p > 0.0 && *p < 1.0);
    Some(Market {
        ticker: m["ticker"].as_str().filter(|t| valid(t))?.to_string(),
        event: text("event_ticker"),
        title: [text("title"), text("yes_sub_title")].join(" · ").trim_matches(&[' ', '·'][..]).to_string(),
        yes_bid: price("yes_bid_dollars"),
        yes_ask: price("yes_ask_dollars"),
        kind: text("strike_type"),
        floor: num(&m["floor_strike"]),
        cap: num(&m["cap_strike"]),
        status: text("status"),
        result: text("result"),
    })
}

pub fn valid(ticker: &str) -> bool {
    !ticker.is_empty() && ticker.len() <= 80 && ticker.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
}

/// `KXHIGHNY-26DEC23` → `2026-12-23`
pub fn event_date(event: &str) -> Option<String> {
    let d = event.split('-').nth(1)?;
    let (year, month, day) = (d.get(..2)?, d.get(2..5)?, d.get(5..7)?);
    let m = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].iter().position(|x| *x == month)? + 1;
    (d.len() == 7 && year.parse::<u8>().is_ok() && day.parse::<u8>().is_ok()).then(|| format!("20{year}-{m:02}-{day}"))
}

pub async fn open_markets(db_path: &Path, series: &str) -> Result<Vec<Market>, String> {
    if !valid(series) {
        return Err("Invalid series".into());
    }
    let v = get(db_path, &format!("{HOST}{ROOT}/markets?status=open&limit=200&series_ticker={series}"), 0).await?;
    Ok(v["markets"].as_array().ok_or("no market list")?.iter().filter_map(read_market).collect())
}

pub async fn market(db_path: &Path, ticker: &str) -> Result<Market, String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    let v = get(db_path, &format!("{HOST}{ROOT}/markets/{ticker}"), 0).await?;
    read_market(&v["market"]).ok_or_else(|| "contract not readable".into())
}

pub struct Keys {
    pub id: String,
    pub pem: String,
}

fn parse_key(pem: &str) -> Result<RsaPrivateKey, String> {
    RsaPrivateKey::from_pkcs1_pem(pem.trim()).or_else(|_| RsaPrivateKey::from_pkcs8_pem(pem.trim())).map_err(|_| "The Kalshi private key is not a readable RSA key.".to_string())
}

/// RSA-PSS over timestamp + method + path, without the query string.
fn sign(key: RsaPrivateKey, ts: u128, method: &str, path: &str) -> String {
    let path = path.split('?').next().unwrap_or(path);
    let sig = BlindedSigningKey::<Sha256>::new(key).sign_with_rng(&mut OsRng, format!("{ts}{method}{path}").as_bytes());
    base64::engine::general_purpose::STANDARD.encode(sig.to_bytes())
}

async fn call(keys: &Keys, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let full = format!("{ROOT}{path}");
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis();
    let signature = sign(parse_key(&keys.pem)?, ts, method.as_str(), &full);
    let mut req = client()?
        .request(method, format!("{HOST}{full}"))
        .header("KALSHI-ACCESS-KEY", keys.id.trim())
        .header("KALSHI-ACCESS-TIMESTAMP", ts.to_string())
        .header("KALSHI-ACCESS-SIGNATURE", signature)
        .header("Content-Type", "application/json");
    if let Some(b) = body {
        req = req.body(b.to_string());
    }
    // Without the address: request errors must not carry anything sensitive.
    let res = req.send().await.map_err(|e| format!("Kalshi unreachable: {}", e.without_url()))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(format!("Kalshi HTTP {status}: {}", text.chars().take(200).collect::<String>()));
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&text).map_err(|_| "Kalshi reply was not JSON".into())
}

pub async fn balance(keys: &Keys) -> Result<f64, String> {
    let v = call(keys, Method::GET, "/portfolio/balance", None).await?;
    read_balance(&v).ok_or_else(|| "Kalshi balance not readable".into())
}

fn read_balance(v: &Value) -> Option<f64> {
    num(&v["balance_dollars"]).or_else(|| num(&v["balance"]).map(|cents| cents / 100.0)).filter(|b| *b >= 0.0)
}

/// The book is quoted in Yes: buying No at 40¢ is offering Yes at 60¢.
pub fn order_body(ticker: &str, id: &str, yes: bool, price: f64, contracts: u32) -> Value {
    json!({
        "ticker": ticker,
        "client_order_id": id,
        "side": if yes { "bid" } else { "ask" },
        "count": format!("{contracts}.00"),
        "price": format!("{:.4}", if yes { price } else { 1.0 - price }),
        "time_in_force": "good_till_canceled",
        "self_trade_prevention_type": "taker_at_cross",
        "post_only": true,
        "cancel_order_on_pause": true,
    })
}

pub async fn place(keys: &Keys, ticker: &str, id: &str, yes: bool, price: f64, contracts: u32) -> Result<String, String> {
    let v = call(keys, Method::POST, "/portfolio/events/orders", Some(order_body(ticker, id, yes, price, contracts))).await?;
    let order = if v["order"].is_object() { &v["order"] } else { &v };
    order["order_id"].as_str().filter(|x| valid(x)).map(String::from).ok_or_else(|| "Kalshi returned no order id".into())
}

pub struct OrderState {
    pub filled: u32,
    pub open: bool,
}

fn read_order(v: &Value) -> Option<OrderState> {
    let o = if v["order"].is_object() { &v["order"] } else { v };
    let filled = num(&o["fill_count_fp"]).or_else(|| num(&o["fill_count"]))?;
    Some(OrderState { filled: filled.floor() as u32, open: o["status"].as_str()? == "resting" })
}

pub async fn order(keys: &Keys, id: &str) -> Result<OrderState, String> {
    if !valid(id) {
        return Err("Invalid order id".into());
    }
    read_order(&call(keys, Method::GET, &format!("/portfolio/orders/{id}"), None).await?).ok_or_else(|| "Kalshi order not readable".into())
}

pub async fn cancel(keys: &Keys, id: &str, ticker: &str) -> Result<(), String> {
    if !valid(id) || !valid(ticker) {
        return Err("Invalid order id".into());
    }
    call(keys, Method::DELETE, &format!("/portfolio/events/orders/{id}?market_ticker={ticker}"), None).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rsa::pkcs1::EncodeRsaPrivateKey;
    use rsa::pkcs8::EncodePrivateKey;
    use rsa::pss::{Signature, VerifyingKey};
    use rsa::signature::Verifier;

    #[test]
    fn signs_the_documented_message() {
        let key = RsaPrivateKey::new(&mut OsRng, 2048).unwrap();
        for pem in [key.to_pkcs1_pem(Default::default()).unwrap(), key.to_pkcs8_pem(Default::default()).unwrap()] {
            let sig = sign(parse_key(&pem).unwrap(), 1703123456789, "GET", "/trade-api/v2/portfolio/orders?limit=5");
            let raw = base64::engine::general_purpose::STANDARD.decode(sig).unwrap();
            let check = VerifyingKey::<Sha256>::new(key.to_public_key());
            check.verify(b"1703123456789GET/trade-api/v2/portfolio/orders", &Signature::try_from(raw.as_slice()).unwrap()).unwrap();
        }
        assert!(parse_key("nonsense").is_err());
    }

    #[test]
    fn orders_rest_and_no_is_the_mirror_of_yes() {
        let yes = order_body("T", "i", true, 0.51, 2);
        assert_eq!((yes["side"].as_str(), yes["price"].as_str(), yes["post_only"].as_bool()), (Some("bid"), Some("0.5100"), Some(true)));
        let no = order_body("T", "i", false, 0.40, 2);
        assert_eq!((no["side"].as_str(), no["price"].as_str(), no["count"].as_str()), (Some("ask"), Some("0.6000"), Some("2.00")));
    }

    #[test]
    fn reads_markets_dates_and_money() {
        let m = read_market(&json!({"ticker": "KXHIGHNY-26DEC23-T40", "event_ticker": "KXHIGHNY-26DEC23", "title": "High", "yes_bid_dollars": "0.4000", "yes_ask_dollars": "0.0000", "strike_type": "greater", "floor_strike": 40, "status": "active", "result": ""})).unwrap();
        assert_eq!((m.yes_bid, m.yes_ask, m.floor), (Some(0.4), None, Some(40.0)));
        assert_eq!(event_date(&m.event).as_deref(), Some("2026-12-23"));
        assert_eq!(event_date("KXFED-26DEC"), None);
        assert!(read_market(&json!({"ticker": "../x"})).is_none());
        assert_eq!(read_balance(&json!({"balance": 1050})), Some(10.5));
        assert!(read_balance(&json!({})).is_none());
        let o = read_order(&json!({"order": {"status": "resting", "fill_count_fp": "1.00"}})).unwrap();
        assert!(o.open && o.filled == 1);
        assert!(read_order(&json!({"order": {"status": "resting"}})).is_none());
    }
}
