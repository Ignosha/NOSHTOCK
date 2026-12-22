//! Coinbase order book and candles, Kraken perpetual funding, Fear & Greed and
//! DefiLlama. Binance and Bybit futures refuse US addresses, so funding and
//! open interest come from Kraken's public futures feed.

use super::{get, now, num};
use crate::engine::{engine, regime};
use crate::{db, gate};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

/// Spread in basis points and depth imbalance (-1 all sellers … 1 all buyers)
/// over the best 20 levels each side.
pub fn read_book(v: &Value) -> Option<(f64, f64)> {
    let side = |k: &str| -> Option<Vec<(f64, f64)>> {
        let xs: Vec<_> = v[k].as_array()?.iter().take(20).filter_map(|l| Some((num(&l[0])?, num(&l[1])?))).collect();
        (!xs.is_empty()).then_some(xs)
    };
    let (bids, asks) = (side("bids")?, side("asks")?);
    let (bid, ask) = (bids[0].0, asks[0].0);
    if !(bid > 0.0 && ask >= bid) {
        return None;
    }
    let depth = |xs: &[(f64, f64)]| xs.iter().map(|(p, s)| p * s).sum::<f64>();
    let (b, a) = (depth(&bids), depth(&asks));
    if b + a <= 0.0 {
        return None;
    }
    Some(((ask - bid) / ((ask + bid) / 2.0) * 10_000.0, (b - a) / (b + a)))
}

/// Coinbase sends [time, low, high, open, close, volume], newest first.
/// Returns [t, o, h, l, c, v], oldest first.
pub fn read_candles(v: &Value) -> Vec<[f64; 6]> {
    let mut out: Vec<[f64; 6]> = v
        .as_array()
        .map(|rows| rows.iter().filter_map(|r| Some([num(&r[0])?, num(&r[3])?, num(&r[2])?, num(&r[1])?, num(&r[4])?, num(&r[5])?])).collect())
        .unwrap_or_default();
    out.sort_by(|a, b| a[0].total_cmp(&b[0]));
    out
}

/// Is the latest price above the 20-period average of 4-hour closes? Coinbase
/// has no 4-hour candle, so these are built from hourly ones.
pub fn above_trend(hourly: &[[f64; 6]], at: i64) -> Option<bool> {
    let last = hourly.last()?;
    if at - last[0] as i64 > 2 * 3600 {
        return None; // stale
    }
    let mut closes: Vec<(i64, f64)> = Vec::new();
    for b in hourly {
        let bucket = b[0] as i64 / 14_400;
        match closes.last_mut() {
            Some(x) if x.0 == bucket => x.1 = b[4],
            _ => closes.push((bucket, b[4])),
        }
    }
    if closes.len() < 20 {
        return None;
    }
    let avg = closes[closes.len() - 20..].iter().map(|x| x.1).sum::<f64>() / 20.0;
    Some(last[4] > avg)
}

/// Hourly funding as a fraction of price, and open interest, for one perpetual.
pub fn read_funding(v: &Value, coin: &str) -> Option<(f64, f64)> {
    let symbol = format!("PF_{}USD", if coin == "BTC" { "XBT" } else { coin });
    let t = v["tickers"].as_array()?.iter().find(|t| t["symbol"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(&symbol)))?;
    let mark = num(&t["markPrice"]).filter(|m| *m > 0.0)?;
    // Kraken reports the absolute amount paid per coin per hour.
    Some((num(&t["fundingRate"]).unwrap_or(0.0) / mark, num(&t["openInterest"])?))
}

pub fn read_mood(v: &Value) -> Option<(f64, String)> {
    let d = &v["data"][0];
    Some((num(&d["value"])?, d["value_classification"].as_str()?.to_string()))
}

/// Seven-day change in value locked across chains.
pub fn read_tvl_change(v: &Value) -> Option<f64> {
    let xs = v.as_array()?;
    let (last, week) = (num(&xs.last()?["tvl"])?, num(&xs.get(xs.len().checked_sub(8)?)?["tvl"])?);
    (week > 0.0).then_some(last / week - 1.0)
}

#[derive(Serialize)]
pub struct CryptoReport {
    pub checks: Vec<gate::Check>,
    pub imbalance: Option<f64>,
    pub open_interest: Option<f64>,
    pub fear_greed: Option<f64>,
    pub mood: Option<String>,
    pub tvl_7d: Option<f64>,
    pub regime: Option<String>,
    pub volatility: Option<f64>,
    pub hurst: Option<f64>,
    pub rsi: Option<f64>,
}

pub async fn report(db_path: &Path, coin: &str, expected_move: Option<f64>, fee_each_way: f64, breakout: bool) -> Result<CryptoReport, String> {
    let coin = coin.trim().to_ascii_uppercase();
    let coin = coin.trim_end_matches("-USD").to_string();
    if coin.is_empty() || coin.len() > 10 || !coin.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("Invalid coin".into());
    }
    let product = format!("{coin}-USD");
    let cb = "https://api.exchange.coinbase.com/products";
    // Everything at once: a breakout cannot wait for seven replies in a row.
    let urls = [format!("{cb}/{product}/book?level=2"), format!("{cb}/BTC-USD/candles?granularity=3600"), format!("{cb}/{product}/candles?granularity=3600")];
    let (book, bars, own, futures, mood, tvl_7d) = tokio::join!(
        get(db_path, &urls[0], 0),
        get(db_path, &urls[1], 300),
        get(db_path, &urls[2], 300),
        get(db_path, "https://futures.kraken.com/derivatives/api/v3/tickers", 300),
        get(db_path, "https://api.alternative.me/fng/?limit=1", 3600),
        get(db_path, "https://api.llama.fi/v2/historicalChainTvl", 6 * 3600),
    );
    let book = book.ok().and_then(|v| read_book(&v));
    let bars = bars.map(|v| read_candles(&v)).unwrap_or_default();
    let own = own.map(|v| read_candles(&v)).unwrap_or_default();
    let futures = futures.ok().and_then(|v| read_funding(&v, &coin));
    let mood = mood.ok().and_then(|v| read_mood(&v));
    let tvl_7d = tvl_7d.ok().and_then(|v| read_tvl_change(&v));
    let fresh = own.last().is_some_and(|b| now() - b[0] as i64 <= 2 * 3600);
    let state = fresh.then(|| regime::classify(&own)).flatten();
    let slippage_bps = db::slippage(&db::open(db_path)?, "robinhood").unwrap_or(0.0);
    let streamed = engine().live().funding.get(&coin).copied();
    {
        let conn = db::open(db_path)?;
        if let Some((s, i)) = book {
            db::save_book(&conn, &product, now(), s, i)?;
        }
        db::save_candles(&conn, "BTC-USD", &bars)?;
        db::save_candles(&conn, &product, &own)?;
    }
    let checks = gate::crypto_checks(&gate::CryptoReading {
        spread_bps: book.map(|b| b.0),
        btc_above_trend: above_trend(&bars, now()),
        funding: streamed.or(futures.map(|f| f.0)),
        expected_move,
        fee_each_way,
        slippage_bps,
        regime: state.map(|s| s.kind),
        rsi: fresh.then(|| regime::rsi(&own)).flatten(),
        vwap_gap: fresh.then(|| regime::vwap_gap(&own)).flatten(),
        is_btc: coin == "BTC",
        breakout,
    });
    Ok(CryptoReport { checks, imbalance: book.map(|b| b.1), open_interest: futures.map(|f| f.1), fear_greed: mood.as_ref().map(|m| m.0), mood: mood.map(|m| m.1), tvl_7d, regime: state.map(|s| s.kind.name().into()), volatility: state.map(|s| s.vol), hurst: state.map(|s| s.hurst), rsi: regime::rsi(&own) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_books_and_rejects_broken_ones() {
        let (s, i) = read_book(&json!({"bids": [["99", "3", 1]], "asks": [["101", "1", 1]]})).unwrap();
        assert!((s - 200.0).abs() < 1e-9 && i > 0.4);
        assert!(read_book(&json!({"bids": [["101", "1", 1]], "asks": [["99", "1", 1]]})).is_none());
        assert!(read_book(&json!({"bids": [], "asks": [["99", "1", 1]]})).is_none());
        assert!(read_book(&json!({"message": "NotFound"})).is_none());
    }

    #[test]
    fn trend_needs_fresh_and_enough_candles() {
        let at = 14_400 * 100;
        let rising: Vec<[f64; 6]> = (0..100).map(|i| [(at - (99 - i) * 3600) as f64, 0.0, 0.0, 0.0, 100.0 + i as f64, 1.0]).collect();
        assert_eq!(above_trend(&rising, at), Some(true));
        let falling: Vec<[f64; 6]> = rising.iter().map(|b| [b[0], 0.0, 0.0, 0.0, 300.0 - b[4], 1.0]).collect();
        assert_eq!(above_trend(&falling, at), Some(false));
        assert_eq!(above_trend(&rising, at + 3 * 3600), None);
        assert_eq!(above_trend(&rising[70..], at), None);
        assert_eq!(read_candles(&json!([[2, 1, 4, 2, 3, 9], [1, 1, 4, 2, 3, 9]]))[0], [1.0, 2.0, 4.0, 1.0, 3.0, 9.0]);
        assert!(read_candles(&json!({"message": "x"})).is_empty());
    }

    #[test]
    fn funding_is_relative_to_price() {
        let v = json!({"tickers": [{"symbol": "PF_XBTUSD", "markPrice": 50000, "fundingRate": 5.0, "openInterest": 10}]});
        let (f, oi) = read_funding(&v, "BTC").unwrap();
        assert!((f - 0.0001).abs() < 1e-12 && oi == 10.0);
        assert!(read_funding(&v, "ETH").is_none());
    }
}
