//! Live prices held in memory, fed by public WebSocket streams.
//!
//! Binance refuses US addresses, so the second global price and the funding
//! rate come from Kraken. Kalshi's stream needs the person's own key.

use super::{engine, regime::Regime};
use crate::feeds::{kalshi, num};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http::HeaderValue, Message};

pub const COINBASE: &str = "Coinbase";
pub const KRAKEN: &str = "Kraken";
pub const KRAKEN_FUTURES: &str = "Kraken futures";
pub const KALSHI: &str = "Kalshi";
/// A primary feed quieter than this stops new orders.
pub const SILENT_MS: i64 = 5_000;
pub const BASE: [&str; 4] = ["BTC", "ETH", "SOL", "XRP"];

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Default, Clone)]
pub struct Feed {
    pub last_ms: i64,
    pub latency_ms: Option<i64>,
    pub note: String,
}

const SCALE: f64 = 1e8;

#[derive(Default)]
pub struct Book {
    bids: BTreeMap<u64, f64>,
    asks: BTreeMap<u64, f64>,
}

impl Book {
    fn set(&mut self, bid: bool, price: f64, size: f64) {
        let side = if bid { &mut self.bids } else { &mut self.asks };
        let key = (price * SCALE).round() as u64;
        if size > 0.0 {
            side.insert(key, size);
        } else {
            side.remove(&key);
        }
    }
    pub fn top(&self) -> Option<(f64, f64)> {
        let (b, a) = (*self.bids.keys().next_back()? as f64 / SCALE, *self.asks.keys().next()? as f64 / SCALE);
        (b > 0.0 && b < a).then_some((b, a))
    }
    pub fn mid(&self) -> Option<f64> {
        self.top().map(|(b, a)| (b + a) / 2.0)
    }
    /// Mid price leaned toward the thinner side.
    pub fn micro(&self) -> Option<f64> {
        let (b, a) = self.top()?;
        let (bs, az) = (*self.bids.values().next_back()?, *self.asks.values().next()?);
        Some((b * az + a * bs) / (bs + az))
    }
    /// Buyers' share of the money resting in the best five levels, 0 to 1.
    pub fn share(&self) -> Option<f64> {
        self.top()?;
        let sum = |it: &mut dyn Iterator<Item = (&u64, &f64)>| it.take(5).map(|(p, s)| *p as f64 * s).sum::<f64>();
        let (b, a) = (sum(&mut self.bids.iter().rev()), sum(&mut self.asks.iter()));
        (b + a > 0.0).then(|| b / (b + a))
    }
}

#[derive(Default)]
pub struct Live {
    pub feeds: HashMap<&'static str, Feed>,
    pub books: HashMap<String, Book>,
    pub ticks: HashMap<(&'static str, String), VecDeque<(i64, f64)>>,
    /// One-minute candles by coin, oldest first.
    pub bars: HashMap<String, VecDeque<[f64; 6]>>,
    pub seeded: HashSet<String>,
    pub funding: HashMap<String, f64>,
    pub regimes: HashMap<String, Regime>,
    /// Hourly candles by coin, oldest first.
    pub hourly: HashMap<String, Vec<[f64; 6]>>,
    /// Robinhood's latest price by coin.
    pub broker: HashMap<String, (i64, f64)>,
    /// Coins to stream from Coinbase, and whether that list just changed.
    pub coins: Vec<String>,
    pub coins_changed: bool,
    /// Yes and No bids by contract, in ten-thousandths of a dollar.
    kalshi: HashMap<String, (BTreeMap<i64, f64>, BTreeMap<i64, f64>)>,
    pub watch: HashSet<String>,
    subscribed: HashSet<String>,
    seq: HashMap<i64, i64>,
    /// Sudden news by scope, with when the pause ends (seconds) and why.
    pub shocks: HashMap<String, (i64, String)>,
}

fn coin(product: &Value) -> Option<String> {
    product.as_str()?.split(['-', '/']).next().map(String::from)
}

impl Live {
    pub fn alive(&mut self, name: &'static str, at: i64) {
        let f = self.feeds.entry(name).or_default();
        f.last_ms = at;
        f.note.clear();
    }

    /// The first primary feed that has gone quiet.
    pub fn silent(&self, kalshi: bool, at: i64) -> Option<String> {
        [COINBASE, KRAKEN, KALSHI].into_iter().filter(|n| kalshi || *n != KALSHI).find_map(|n| match self.feeds.get(n) {
            Some(f) if f.last_ms > 0 && at - f.last_ms <= SILENT_MS => None,
            Some(f) if f.last_ms > 0 => Some(format!("{n} has been silent for {}s", (at - f.last_ms) / 1000)),
            _ => Some(format!("{n} is not connected yet")),
        })
    }

    pub fn tick(&mut self, venue: &'static str, coin: &str, at: i64, price: f64) {
        let q = self.ticks.entry((venue, coin.to_string())).or_default();
        if q.back().is_some_and(|(t, _)| at - t < 100) {
            return;
        }
        q.push_back((at, price));
        // Keep one point older than the window: a quiet price is still a price.
        while q.len() > 1 && at - q[1].0 > 20_000 {
            q.pop_front();
        }
    }

    pub fn price(&self, venue: &'static str, coin: &str) -> Option<f64> {
        self.ticks.get(&(venue, coin.to_string()))?.back().map(|x| x.1)
    }

    /// Change over the last ten seconds.
    pub fn drift(&self, venue: &'static str, coin: &str, at: i64) -> Option<f64> {
        let q = self.ticks.get(&(venue, coin.to_string()))?;
        let then = q.iter().rev().find(|(t, _)| at - t >= 10_000)?;
        Some(q.back()?.1 / then.1 - 1.0)
    }

    /// Both global venues must have moved the same way by this much.
    pub fn global_move(&self, coin: &str, at: i64) -> Option<f64> {
        let (a, b) = (self.drift(COINBASE, coin, at)?, self.drift(KRAKEN, coin, at)?);
        Some(if a.signum() == b.signum() { a.signum() * a.abs().min(b.abs()) } else { 0.0 })
    }

    /// Global price over Robinhood's latest quote, if that quote is recent.
    pub fn lead(&self, coin: &str, at: i64) -> Option<f64> {
        let (t, rh) = *self.broker.get(coin)?;
        let global = (self.price(COINBASE, coin)? + self.price(KRAKEN, coin)?) / 2.0;
        (at - t <= 60_000 && rh > 0.0).then(|| global / rh - 1.0)
    }

    pub fn trade(&mut self, coin: &str, at: i64, price: f64, size: f64) {
        let minute = (at / 60_000 * 60) as f64;
        let bars = self.bars.entry(coin.to_string()).or_default();
        match bars.back_mut() {
            Some(b) if b[0] == minute => {
                b[2] = b[2].max(price);
                b[3] = b[3].min(price);
                b[4] = price;
                b[5] += size;
            }
            Some(b) if b[0] > minute => {}
            _ => bars.push_back([minute, price, price, price, price, size]),
        }
        while bars.len() > 400 {
            bars.pop_front();
        }
    }

    /// Put downloaded history behind the minutes seen live.
    pub fn seed(&mut self, coin: &str, history: Vec<[f64; 6]>, at: i64) {
        let minute = (at / 60_000 * 60) as f64;
        let bars = self.bars.entry(coin.to_string()).or_default();
        let live: Vec<_> = bars.iter().copied().filter(|b| b[0] >= minute).collect();
        *bars = history.into_iter().filter(|b| b[0] < minute).chain(live).collect();
        self.seeded.insert(coin.to_string());
    }

    pub fn kalshi_top(&self, ticker: &str) -> Option<(f64, f64)> {
        self.kalshi_quote(ticker).map(|q| (q.0, q.2))
    }

    /// Streamed Yes bid, its size, Yes ask, its size.
    pub fn kalshi_quote(&self, ticker: &str) -> Option<(f64, f64, f64, f64)> {
        let (yes, no) = self.kalshi.get(ticker)?;
        let ((b, bs), (n, az)) = (yes.iter().next_back()?, no.iter().next_back()?);
        let (b, a) = (*b as f64 / 1e4, 1.0 - *n as f64 / 1e4);
        (b < a).then_some((b, *bs, a, *az))
    }
}

type Reader = fn(&mut Live, &Value, i64) -> Result<(), String>;

pub fn read_coinbase(l: &mut Live, v: &Value, at: i64) -> Result<(), String> {
    match v["type"].as_str().unwrap_or("") {
        "error" => return Err(v["message"].as_str().unwrap_or("refused").chars().take(120).collect()),
        "snapshot" => {
            let c = coin(&v["product_id"]).ok_or("no product")?;
            let mut book = Book::default();
            for (key, bid) in [("bids", true), ("asks", false)] {
                for x in v[key].as_array().into_iter().flatten() {
                    if let (Some(p), Some(s)) = (num(&x[0]), num(&x[1])) {
                        book.set(bid, p, s);
                    }
                }
            }
            l.books.insert(c, book);
        }
        "l2update" => {
            let c = coin(&v["product_id"]).ok_or("no product")?;
            let Some(book) = l.books.get_mut(&c) else { return Ok(()) };
            for x in v["changes"].as_array().into_iter().flatten() {
                if let (Some(p), Some(s)) = (num(&x[1]), num(&x[2])) {
                    book.set(x[0].as_str() == Some("buy"), p, s);
                }
            }
            if let Some(m) = book.micro() {
                l.tick(COINBASE, &c, at, m);
            } else if !book.bids.is_empty() && !book.asks.is_empty() {
                return Err(format!("{c} book crossed"));
            }
        }
        "match" => {
            if let (Some(c), Some(p), Some(s)) = (coin(&v["product_id"]), num(&v["price"]), num(&v["size"])) {
                l.trade(&c, at, p, s);
            }
        }
        _ => {}
    }
    l.alive(COINBASE, at);
    Ok(())
}

pub fn read_kraken(l: &mut Live, v: &Value, at: i64) -> Result<(), String> {
    if v["success"].as_bool() == Some(false) {
        return Err(v["error"].as_str().unwrap_or("refused").chars().take(120).collect());
    }
    if v["channel"].as_str() == Some("ticker") {
        for x in v["data"].as_array().into_iter().flatten() {
            if let (Some(c), Some(b), Some(a)) = (coin(&x["symbol"]), num(&x["bid"]), num(&x["ask"])) {
                if b > 0.0 && a >= b {
                    l.tick(KRAKEN, &c, at, (a + b) / 2.0);
                }
            }
        }
    }
    l.alive(KRAKEN, at);
    Ok(())
}

pub fn read_futures(l: &mut Live, v: &Value, at: i64) -> Result<(), String> {
    if v["feed"].as_str() == Some("ticker") {
        if let Some(c) = v["product_id"].as_str().and_then(|p| p.strip_prefix("PF_")?.strip_suffix("USD")) {
            // A zero rate is left out of the message.
            l.funding.insert(if c == "XBT" { "BTC".into() } else { c.into() }, num(&v["relative_funding_rate"]).unwrap_or(0.0));
        }
    }
    l.alive(KRAKEN_FUTURES, at);
    Ok(())
}

pub fn read_kalshi(l: &mut Live, v: &Value, at: i64) -> Result<(), String> {
    if let (Some(sid), Some(seq)) = (v["sid"].as_i64(), v["seq"].as_i64()) {
        if l.seq.insert(sid, seq).is_some_and(|old| seq != old + 1) {
            return Err("missed a message".into());
        }
    }
    let m = &v["msg"];
    let key = |x: &Value| num(x).map(|p| (p * 1e4).round() as i64);
    match v["type"].as_str().unwrap_or("") {
        "error" => return Err(m["msg"].as_str().unwrap_or("refused").chars().take(120).collect()),
        "orderbook_snapshot" => {
            let side = |k: &str| m[k].as_array().into_iter().flatten().filter_map(|x| Some((key(&x[0])?, num(&x[1])?))).collect();
            l.kalshi.insert(m["market_ticker"].as_str().ok_or("no ticker")?.into(), (side("yes_dollars_fp"), side("no_dollars_fp")));
        }
        "orderbook_delta" => {
            if let (Some(book), Some(p), Some(d)) = (l.kalshi.get_mut(m["market_ticker"].as_str().unwrap_or("")), key(&m["price_dollars"]), num(&m["delta_fp"])) {
                let side = if m["side"].as_str() == Some("yes") { &mut book.0 } else { &mut book.1 };
                let n = side.get(&p).copied().unwrap_or(0.0) + d;
                if n > 1e-9 {
                    side.insert(p, n);
                } else {
                    side.remove(&p);
                }
            }
        }
        _ => {}
    }
    l.alive(KALSHI, at);
    Ok(())
}

struct Source {
    name: &'static str,
    url: &'static str,
    headers: Vec<(&'static str, String)>,
    subs: Vec<String>,
    read: Reader,
}

/// One connection, until it fails, goes quiet or has to be rebuilt.
async fn session(s: Source) -> Result<(), String> {
    let mut req = s.url.into_client_request().map_err(|e| e.to_string())?;
    for (k, v) in &s.headers {
        req.headers_mut().insert(*k, HeaderValue::from_str(v).map_err(|_| "bad header")?);
    }
    let (ws, _) = timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(req)).await.map_err(|_| "connection timed out")?.map_err(|e| e.to_string())?;
    let (mut tx, mut rx) = ws.split();
    for sub in s.subs {
        tx.send(Message::Text(sub)).await.map_err(|e| e.to_string())?;
    }
    let mut beat = tokio::time::interval(Duration::from_secs(2));
    let mut heard = now_ms();
    let mut id = 1;
    loop {
        tokio::select! {
            got = rx.next() => match got {
                None | Some(Ok(Message::Close(_))) => return Err("closed by the exchange".into()),
                Some(Err(e)) => return Err(e.to_string()),
                Some(Ok(Message::Text(t))) => {
                    heard = now_ms();
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        (s.read)(&mut engine().live_mut(), &v, heard)?;
                        if s.name == COINBASE || s.name == KALSHI {
                            super::hot_path::wake();
                        }
                    }
                }
                Some(Ok(Message::Pong(p))) => {
                    let at = now_ms();
                    let sent = std::str::from_utf8(&p).ok().and_then(|x| x.parse::<i64>().ok());
                    let mut l = engine().live_mut();
                    // Kalshi says nothing while its books are still, so its pong is the sign of life.
                    if s.name == KALSHI {
                        l.alive(KALSHI, at);
                        heard = at;
                    }
                    l.feeds.entry(s.name).or_default().latency_ms = sent.map(|t| at - t);
                }
                Some(Ok(_)) => {}
            },
            _ = beat.tick() => {
                if now_ms() - heard > 15_000 {
                    return Err("no data for 15 seconds".into());
                }
                if s.name == COINBASE && std::mem::take(&mut engine().live_mut().coins_changed) {
                    return Ok(());
                }
                if s.name == KALSHI {
                    let new: Vec<String> = {
                        let mut l = engine().live_mut();
                        let new: Vec<String> = l.watch.difference(&l.subscribed).cloned().collect();
                        l.subscribed.extend(new.iter().cloned());
                        new
                    };
                    if !new.is_empty() {
                        id += 1;
                        tx.send(Message::Text(json!({"id": id, "cmd": "subscribe", "params": {"channels": ["orderbook_delta"], "market_tickers": new}}).to_string())).await.map_err(|e| e.to_string())?;
                    }
                }
                tx.send(Message::Ping(now_ms().to_string().into_bytes())).await.map_err(|e| e.to_string())?;
            }
        }
    }
}

fn source(name: &'static str) -> Option<Source> {
    let e = engine();
    Some(match name {
        COINBASE => {
            let products: Vec<String> = {
                let mut l = e.live_mut();
                l.books.clear();
                l.seeded.clear();
                l.coins_changed = false;
                if l.coins.is_empty() {
                    l.coins = BASE.iter().map(|c| c.to_string()).collect();
                }
                l.coins.iter().map(|c| format!("{c}-USD")).collect()
            };
            Source { name, url: "wss://ws-feed.exchange.coinbase.com", headers: vec![], subs: vec![json!({"type": "subscribe", "product_ids": products, "channels": ["level2_batch", "matches", "heartbeat"]}).to_string()], read: read_coinbase }
        }
        KRAKEN => {
            let symbols: Vec<String> = BASE.iter().map(|c| format!("{c}/USD")).collect();
            Source { name, url: "wss://ws.kraken.com/v2", headers: vec![], subs: vec![json!({"method": "subscribe", "params": {"channel": "ticker", "symbol": symbols, "event_trigger": "bbo"}}).to_string()], read: read_kraken }
        }
        KRAKEN_FUTURES => {
            let ids: Vec<String> = BASE.iter().map(|c| format!("PF_{}USD", if *c == "BTC" { "XBT" } else { c })).collect();
            Source { name, url: "wss://futures.kraken.com/ws/v1", headers: vec![], subs: vec![json!({"event": "subscribe", "feed": "ticker", "product_ids": ids}).to_string(), json!({"event": "subscribe", "feed": "heartbeat"}).to_string()], read: read_futures }
        }
        _ => {
            let headers = kalshi::ws_headers(&e.keys()?).ok()?;
            let mut l = e.live_mut();
            l.kalshi.clear();
            l.seq.clear();
            l.subscribed.clear();
            Source { name, url: "wss://external-api-ws.kalshi.com/trade-api/ws/v2", headers, subs: vec![], read: read_kalshi }
        }
    })
}

/// Keep one stream connected for as long as the app runs.
pub async fn keep(name: &'static str) {
    let mut wait = 1;
    loop {
        let Some(s) = source(name) else {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        let start = now_ms();
        if let Err(e) = session(s).await {
            engine().live_mut().feeds.entry(name).or_default().note = e;
        }
        wait = if now_ms() - start > 60_000 { 1 } else { (wait * 2).min(30) };
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_a_book_and_measures_pressure() {
        let mut l = Live::default();
        read_coinbase(&mut l, &json!({"type": "snapshot", "product_id": "BTC-USD", "bids": [["100", "3"], ["99", "1"]], "asks": [["101", "1"], ["102", "1"]]}), 1).unwrap();
        assert_eq!(l.books["BTC"].top(), Some((100.0, 101.0)));
        assert!(l.books["BTC"].share().unwrap() > 0.6);
        assert!((l.books["BTC"].micro().unwrap() - 100.75).abs() < 1e-9);
        read_coinbase(&mut l, &json!({"type": "l2update", "product_id": "BTC-USD", "changes": [["buy", "100", "0"], ["sell", "100.5", "2"]]}), 200).unwrap();
        assert_eq!(l.books["BTC"].top(), Some((99.0, 100.5)));
        assert!(read_coinbase(&mut l, &json!({"type": "l2update", "product_id": "BTC-USD", "changes": [["buy", "105", "1"]]}), 400).is_err());
        assert!(read_coinbase(&mut l, &json!({"type": "error", "message": "no"}), 500).is_err());
    }

    #[test]
    fn a_quiet_feed_trips_the_switch() {
        let mut l = Live::default();
        assert!(l.silent(false, 10_000).unwrap().contains("not connected"));
        l.alive(COINBASE, 10_000);
        l.alive(KRAKEN, 10_000);
        assert_eq!(l.silent(false, 15_000), None);
        assert!(l.silent(false, 15_001).is_some());
        assert!(l.silent(true, 12_000).unwrap().starts_with(KALSHI));
    }

    #[test]
    fn lead_needs_both_venues_and_a_recent_quote() {
        let mut l = Live::default();
        for v in [COINBASE, KRAKEN] {
            l.tick(v, "BTC", 0, 100.0);
            l.tick(v, "BTC", 11_000, 100.5);
        }
        assert!((l.global_move("BTC", 11_000).unwrap() - 0.005).abs() < 1e-9);
        assert_eq!(l.lead("BTC", 11_000), None);
        l.broker.insert("BTC".into(), (11_000, 100.0));
        assert!((l.lead("BTC", 11_000).unwrap() - 0.005).abs() < 1e-9);
        assert_eq!(l.lead("BTC", 90_000), None);
        l.tick(KRAKEN, "BTC", 12_000, 99.0);
        assert_eq!(l.global_move("BTC", 12_000), Some(0.0));
    }

    #[test]
    fn candles_join_history_to_live_trades() {
        let mut l = Live::default();
        l.trade("SOL", 120_500, 10.0, 1.0);
        l.trade("SOL", 121_000, 12.0, 2.0);
        l.seed("SOL", vec![[60.0, 1.0, 1.0, 1.0, 1.0, 1.0], [120.0, 9.0, 9.0, 9.0, 9.0, 9.0]], 122_000);
        assert_eq!(l.bars["SOL"].iter().map(|b| b[0]).collect::<Vec<_>>(), [60.0, 120.0]);
        assert_eq!(l.bars["SOL"][1], [120.0, 10.0, 12.0, 10.0, 12.0, 3.0]);
    }

    #[test]
    fn kalshi_book_follows_deltas_and_notices_gaps() {
        let mut l = Live::default();
        read_kalshi(&mut l, &json!({"type": "orderbook_snapshot", "sid": 1, "seq": 1, "msg": {"market_ticker": "T", "yes_dollars_fp": [["0.4000", "5.00"]], "no_dollars_fp": [["0.5000", "5.00"]]}}), 1).unwrap();
        assert_eq!(l.kalshi_top("T"), Some((0.4, 0.5)));
        read_kalshi(&mut l, &json!({"type": "orderbook_delta", "sid": 1, "seq": 2, "msg": {"market_ticker": "T", "price_dollars": "0.4200", "delta_fp": "1.00", "side": "yes"}}), 2).unwrap();
        assert_eq!(l.kalshi_top("T"), Some((0.42, 0.5)));
        assert!(read_kalshi(&mut l, &json!({"type": "orderbook_delta", "sid": 1, "seq": 4, "msg": {}}), 3).is_err());
    }
}
