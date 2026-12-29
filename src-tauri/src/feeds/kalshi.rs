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
use crate::host::reqwest::Method;

const HOST: &str = "https://external-api.kalshi.com";
const ROOT: &str = "/trade-api/v2";
/// Crypto contracts are paid from their own pot of cash.
pub const CRYPTO_SHARD: u32 = 2;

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
    pub bid_size: f64,
    pub ask_size: f64,
    /// Unix seconds.
    pub close: i64,
    /// Kalshi keeps cash in separate pots; a bet is paid only from its own market's pot.
    pub shard: u32,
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
        bid_size: num(&m["yes_bid_size_fp"]).unwrap_or(0.0),
        ask_size: num(&m["yes_ask_size_fp"]).unwrap_or(0.0),
        close: super::parse_utc(m["close_time"].as_str().unwrap_or("")).unwrap_or(0),
        shard: m["exchange_index"].as_u64().map_or_else(|| usual_shard(m["ticker"].as_str().unwrap_or("")), |x| x as u32),
    })
}

/// Where Kalshi puts new markets, for replies that leave the pot out.
fn usual_shard(ticker: &str) -> u32 {
    let crypto = ["KXBTC", "KXETH", "KXSOL", "KXXRP", "KXDOGE"].iter().any(|c| ticker.starts_with(c));
    if crypto { CRYPTO_SHARD } else { 0 }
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

/// One page of markets and the cursor for the next.
pub async fn page(db_path: &Path, query: &str) -> Result<(Vec<Market>, String), String> {
    let v = get(db_path, &format!("{HOST}{ROOT}/markets?{query}"), 0).await?;
    Ok((v["markets"].as_array().ok_or("no market list")?.iter().filter_map(read_market).collect(), v["cursor"].as_str().unwrap_or("").to_string()))
}

/// Whether Kalshi says that only one contract in this event can win.
pub async fn one_winner(db_path: &Path, event: &str) -> Result<bool, String> {
    if !valid(event) {
        return Err("Invalid event".into());
    }
    get(db_path, &format!("{HOST}{ROOT}/events/{event}"), 3_600).await?["event"]["mutually_exclusive"].as_bool().ok_or("Kalshi did not say whether one contract wins".into())
}

/// Whether resting orders pay a fee in this series, and its fee multiplier.
pub async fn series_fee(db_path: &Path, ticker: &str) -> Result<(bool, f64), String> {
    let series = ticker.split('-').next().filter(|s| valid(s)).ok_or("Invalid series")?;
    let v = get(db_path, &format!("{HOST}{ROOT}/series/{series}"), 86_400).await?;
    let kind = v["series"]["fee_type"].as_str().ok_or("fee type not readable")?;
    Ok((kind != "quadratic", num(&v["series"]["fee_multiplier"]).ok_or("fee multiplier not readable")?))
}

/// Yes and No bids, best first.
pub async fn book(db_path: &Path, ticker: &str) -> Result<[Vec<(f64, f64)>; 2], String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    Ok(read_book(&get(db_path, &format!("{HOST}{ROOT}/markets/{ticker}/orderbook"), 0).await?))
}
fn read_book(v: &Value) -> [Vec<(f64, f64)>; 2] {
    let side = |k: &str| {
        let mut xs: Vec<(f64, f64)> = v["orderbook_fp"][k].as_array().into_iter().flatten().filter_map(|x| Some((num(&x[0])?, num(&x[1])?))).collect();
        xs.sort_by(|a, b| b.0.total_cmp(&a.0));
        xs
    };
    [side("yes_dollars"), side("no_dollars")]
}

/// The same, ahead of the queue, for a price that is needed this second.
pub async fn book_now(ticker: &str) -> Result<[Vec<(f64, f64)>; 2], String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    Ok(read_book(&super::get_now(&format!("{HOST}{ROOT}/markets/{ticker}/orderbook")).await?))
}
/// One page of markets, ahead of the queue.
pub async fn page_now(query: &str) -> Result<Vec<Market>, String> {
    let v = super::get_now(&format!("{HOST}{ROOT}/markets?{query}")).await?;
    Ok(v["markets"].as_array().ok_or("no market list")?.iter().filter_map(read_market).collect())
}

#[derive(Clone, Debug)]
pub struct Program {
    pub ticker: String,
    pub target: f64,
    pub discount: f64,
    pub reward: f64,
    pub end: i64,
}

pub fn read_program(v: &Value) -> Option<Program> {
    Some(Program {
        ticker: v["market_ticker"].as_str().filter(|t| valid(t))?.into(),
        target: num(&v["target_size_fp"]).filter(|t| *t > 0.0)?,
        discount: num(&v["discount_factor_bps"])? / 10_000.0,
        reward: num(&v["period_reward"])? / 10_000.0,
        end: super::parse_utc(v["end_date"].as_str()?)?,
    })
}

pub async fn programs(db_path: &Path) -> Result<Vec<Program>, String> {
    let mut out = vec![];
    let mut cursor = String::new();
    for _ in 0..10 {
        let v = get(db_path, &format!("{HOST}{ROOT}/incentive_programs?status=active&type=liquidity&limit=1000{}{cursor}", if cursor.is_empty() { "" } else { "&cursor=" }), 600).await?;
        out.extend(v["incentive_programs"].as_array().ok_or("no incentive list")?.iter().filter_map(read_program));
        cursor = v["next_cursor"].as_str().unwrap_or("").to_string();
        if cursor.is_empty() {
            break;
        }
    }
    Ok(out)
}

/// The same list for orders that cannot wait their turn.
pub async fn open_markets_now(series: &str) -> Result<Vec<Market>, String> {
    let v = super::get_now(&format!("{HOST}{ROOT}/markets?status=open&limit=200&series_ticker={series}")).await?;
    Ok(v["markets"].as_array().ok_or("no market list")?.iter().filter_map(read_market).collect())
}

/// Fresh quotes for named contracts in one request, ahead of the queue.
pub async fn quotes_now(tickers: &[String]) -> Result<Vec<Market>, String> {
    if tickers.is_empty() || tickers.iter().any(|t| !valid(t)) {
        return Ok(vec![]);
    }
    let v = super::get_now(&format!("{HOST}{ROOT}/markets?limit=1000&tickers={}", tickers.join(","))).await?;
    Ok(v["markets"].as_array().ok_or("no market list")?.iter().filter_map(read_market).collect())
}

pub async fn market(db_path: &Path, ticker: &str) -> Result<Market, String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    let v = get(db_path, &format!("{HOST}{ROOT}/markets/{ticker}"), 0).await?;
    read_market(&v["market"]).ok_or_else(|| "contract not readable".into())
}

#[derive(Clone)]
pub struct Keys {
    pub id: String,
    pub pem: String,
}

fn parse_key(pem: &str) -> Result<RsaPrivateKey, String> {
    RsaPrivateKey::from_pkcs1_pem(pem.trim()).or_else(|_| RsaPrivateKey::from_pkcs8_pem(pem.trim())).map_err(|_| "The Kalshi private key is not a readable RSA key.".to_string())
}

/// Reading the key takes longer than signing with it, so the parsed key is kept.
fn ready_key(pem: &str) -> Result<RsaPrivateKey, String> {
    static READY: std::sync::Mutex<Option<(String, RsaPrivateKey)>> = std::sync::Mutex::new(None);
    let mut ready = READY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((p, k)) = ready.as_ref() {
        if p == pem {
            return Ok(k.clone());
        }
    }
    let k = parse_key(pem)?;
    *ready = Some((pem.to_string(), k.clone()));
    Ok(k)
}

/// RSA-PSS over timestamp + method + path, without the query string.
fn sign(key: RsaPrivateKey, ts: u128, method: &str, path: &str) -> String {
    let path = path.split('?').next().unwrap_or(path);
    let sig = BlindedSigningKey::<Sha256>::new(key).sign_with_rng(&mut OsRng, format!("{ts}{method}{path}").as_bytes());
    base64::engine::general_purpose::STANDARD.encode(sig.to_bytes())
}

pub fn ws_headers(keys: &Keys) -> Result<Vec<(&'static str, String)>, String> {
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis();
    let sig = sign(ready_key(&keys.pem)?, ts, "GET", "/trade-api/ws/v2");
    Ok(vec![("kalshi-access-key", keys.id.trim().to_string()), ("kalshi-access-timestamp", ts.to_string()), ("kalshi-access-signature", sig)])
}

async fn call(keys: &Keys, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let full = format!("{ROOT}{path}");
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis();
    let signature = sign(ready_key(&keys.pem)?, ts, method.as_str(), &full);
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

/// A request to the futures side of the exchange.
pub async fn margin(keys: &Keys, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    call(keys, if method == "POST" { Method::POST } else { Method::GET }, path, body).await
}

/// All the cash, and how much of it is in each pot.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cash {
    pub total: f64,
    pub pots: Vec<(u32, f64)>,
}

impl Cash {
    /// What a bet on this pot could use. Without a breakdown, all of it.
    pub fn on(&self, shard: u32) -> f64 {
        if self.pots.is_empty() { self.total } else { self.pots.iter().find(|p| p.0 == shard).map_or(0.0, |p| p.1).min(self.total) }
    }
}

pub async fn cash(keys: &Keys) -> Result<Cash, String> {
    let v = call(keys, Method::GET, "/portfolio/balance", None).await?;
    let total = read_balance(&v).ok_or("Kalshi balance not readable")?;
    let pots = v["balance_breakdown"].as_array().into_iter().flatten().filter_map(|p| Some((p["exchange_index"].as_u64()? as u32, num(&p["balance"])?))).collect();
    Ok(Cash { total, pots })
}

pub async fn balance(keys: &Keys) -> Result<f64, String> {
    Ok(cash(keys).await?.total)
}

fn move_body(id: &str, from: u32, to: u32, dollars: f64) -> Value {
    // The amount is in hundredths of a cent. Both ends are this account's own event contracts.
    json!({"source": "event_contract", "destination": "event_contract", "amount": (dollars * 100.0 + 1e-6).floor() as i64 * 100, "client_transfer_id": id, "source_exchange_shard": from, "destination_exchange_shard": to})
}

/// Move cash between two pots of the same Kalshi account. It never leaves the account.
pub async fn move_cash(keys: &Keys, id: &str, from: u32, to: u32, dollars: f64) -> Result<(), String> {
    if from == to || !(0.01..=1_000_000.0).contains(&dollars) {
        return Err("nothing to move".into());
    }
    call(keys, Method::POST, "/portfolio/intra_exchange_instance_transfer", Some(move_body(id, from, to, dollars))).await.map(|_| ())
}

fn read_balance(v: &Value) -> Option<f64> {
    num(&v["balance_dollars"]).or_else(|| num(&v["balance"]).map(|cents| cents / 100.0)).filter(|b| *b >= 0.0)
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Style {
    /// Rests at our price, never crosses, and Kalshi itself removes it at this
    /// time, so a lost connection cannot leave it behind.
    Rest(i64),
    /// All of it now, or none.
    AllNow,
    /// Whatever is there now.
    Now,
}

/// The book is quoted in Yes: buying No at 40¢ is offering Yes at 60¢.
pub fn order_body(ticker: &str, id: &str, yes: bool, price: f64, contracts: u32, style: Style) -> Value {
    let mut v = json!({
        "ticker": ticker,
        "client_order_id": id,
        "side": if yes { "bid" } else { "ask" },
        "count": format!("{contracts}.00"),
        "price": format!("{:.4}", if yes { price } else { 1.0 - price }),
        "time_in_force": match style { Style::Rest(_) => "good_till_canceled", Style::AllNow => "fill_or_kill", Style::Now => "immediate_or_cancel" },
        "self_trade_prevention_type": "taker_at_cross",
    });
    if let Style::Rest(until) = style {
        v["expiration_time"] = json!(until);
        v["post_only"] = json!(true);
        v["cancel_order_on_pause"] = json!(true);
    }
    v
}

/// Sell a position at the best price there is, without ever opening a new one.
pub async fn close(keys: &Keys, ticker: &str, id: &str, yes: bool, contracts: u32) -> Result<(u32, f64), String> {
    let mut body = order_body(ticker, id, !yes, 0.99, contracts, Style::Now);
    body["reduce_only"] = json!(true);
    let v = call(keys, Method::POST, "/portfolio/events/orders", Some(body)).await?;
    let filled = num(&v["fill_count"]).unwrap_or(0.0).floor() as u32;
    let at = num(&v["average_fill_price"]).unwrap_or(0.0);
    Ok((filled, if yes { at } else { 1.0 - at }))
}

pub async fn place(keys: &Keys, ticker: &str, id: &str, yes: bool, price: f64, contracts: u32, style: Style) -> Result<(String, u32), String> {
    let v = call(keys, Method::POST, "/portfolio/events/orders", Some(order_body(ticker, id, yes, price, contracts, style))).await?;
    let order = if v["order"].is_object() { &v["order"] } else { &v };
    order["order_id"].as_str().filter(|x| valid(x)).map(|x| (x.to_string(), num(&order["fill_count"]).unwrap_or(0.0).floor() as u32)).ok_or_else(|| "Kalshi returned no order id".into())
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

/// Our own order by the id we gave it, for when Kalshi's reply was lost.
/// `Ok(None)`: Kalshi has no such order, so it never arrived.
pub async fn find_order(keys: &Keys, ticker: &str, client_id: &str) -> Result<Option<(String, OrderState)>, String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    let mut cursor = String::new();
    for _ in 0..10 {
        let v = call(keys, Method::GET, &format!("/portfolio/orders?ticker={ticker}&limit=200{}{cursor}", if cursor.is_empty() { "" } else { "&cursor=" }), None).await?;
        let page = v["orders"].as_array().ok_or("Kalshi orders not readable")?;
        if let Some(found) = pick_order(page, client_id)? {
            return Ok(Some(found));
        }
        cursor = v["cursor"].as_str().unwrap_or("").to_string();
        if cursor.is_empty() {
            return Ok(None);
        }
    }
    Err("too many orders to search".into())
}

fn pick_order(page: &[Value], client_id: &str) -> Result<Option<(String, OrderState)>, String> {
    let Some(o) = page.iter().find(|o| o["client_order_id"] == client_id) else { return Ok(None) };
    let id = o["order_id"].as_str().filter(|x| valid(x)).ok_or("Kalshi order not readable")?;
    Ok(Some((id.to_string(), read_order(o).ok_or("Kalshi order not readable")?)))
}

/// Whether a decided contract has been paid out yet. Asked again every 2 minutes.
pub async fn paid(db_path: &Path, ticker: &str) -> Result<bool, String> {
    if !valid(ticker) {
        return Err("Invalid contract".into());
    }
    let v = get(db_path, &format!("{HOST}{ROOT}/markets/{ticker}"), 120).await?;
    Ok(matches!(v["market"]["status"].as_str(), Some("finalized" | "settled")))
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
    fn cash_sits_in_pots() {
        let c = Cash { total: 6.4, pots: vec![(0, 6.4), (2, 0.0)] };
        assert_eq!((c.on(0), c.on(2), c.on(3)), (6.4, 0.0, 0.0));
        assert_eq!(Cash { total: 6.4, pots: vec![] }.on(2), 6.4);
        assert_eq!(move_body("x", 0, 2, 3.2)["amount"], 32_000); // $3.20 in hundredths of a cent
        let m = |v| read_market(&v).unwrap().shard;
        assert_eq!(m(json!({"ticker": "KXBTC15M-X", "exchange_index": 0})), 0);
        assert_eq!((m(json!({"ticker": "KXBTC15M-X"})), m(json!({"ticker": "KXHIGHNY-X"}))), (2, 0));
    }

    #[test]
    fn finds_an_order_whose_reply_was_lost() {
        let page = [json!({"client_order_id": "other", "order_id": "a", "status": "resting", "fill_count_fp": "0.00"}), json!({"client_order_id": "mine", "order_id": "b", "status": "canceled", "fill_count_fp": "2.00"})];
        let (id, o) = pick_order(&page, "mine").unwrap().unwrap();
        assert_eq!((id.as_str(), o.filled, o.open), ("b", 2, false));
        assert!(pick_order(&page, "gone").unwrap().is_none());
        assert!(pick_order(&[json!({"client_order_id": "mine"})], "mine").is_err());
    }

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
        let yes = order_body("T", "i", true, 0.51, 2, Style::Rest(99));
        assert_eq!(yes["expiration_time"].as_i64(), Some(99));
        assert!(order_body("T", "i", true, 0.51, 2, Style::AllNow)["post_only"].is_null());
        assert_eq!((yes["side"].as_str(), yes["price"].as_str(), yes["post_only"].as_bool()), (Some("bid"), Some("0.5100"), Some(true)));
        let no = order_body("T", "i", false, 0.40, 2, Style::Rest(99));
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
