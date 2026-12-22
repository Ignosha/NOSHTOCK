//! Sudden volume with buyers in control and price leaving a quiet range, on
//! every coin that both Robinhood and Coinbase trade. The order itself goes
//! through the desk's gate like any other.

use super::{engine, ws_state::{now_ms, BASE}};
use crate::feeds::{crypto, get, now};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Emitter;

const LOOKBACK: usize = 50;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    pub coin: String,
    pub price: f64,
    pub z: f64,
    pub share: f64,
    pub upper: f64,
    pub squeeze: bool,
    /// Average true range of a five-minute candle.
    pub atr5: f64,
    pub fire: bool,
}

/// Five-minute windows ending now, newest first: (high, low, close, volume).
fn windows(bars: &[[f64; 6]], at: i64) -> Option<Vec<(f64, f64, f64, f64)>> {
    if bars.first()?[0] as i64 > at - (LOOKBACK as i64 + 1) * 300 {
        return None;
    }
    let mut out = Vec::with_capacity(LOOKBACK);
    let mut end = bars.len();
    for k in 0..LOOKBACK as i64 {
        // Whole minutes only: the current minute counts as the latest one.
        let from = at.div_euclid(60) * 60 - (k * 5 + 4) * 60;
        let start = bars[..end].partition_point(|b| (b[0] as i64) < from);
        let xs = &bars[start..end];
        let close = bars[..end].last()?[4];
        // Nobody traded: the price stands still and the volume is zero.
        out.push((xs.iter().map(|b| b[2]).fold(close, f64::max), xs.iter().map(|b| b[3]).fold(close, f64::min), close, xs.iter().map(|b| b[5]).sum()));
        end = start;
        if end == 0 {
            break;
        }
    }
    (out.len() == LOOKBACK).then_some(out)
}

fn stats(xs: impl Iterator<Item = f64> + Clone) -> (f64, f64) {
    let n = xs.clone().count() as f64;
    let mean = xs.clone().sum::<f64>() / n;
    (mean, (xs.map(|x| (x - mean).powi(2)).sum::<f64>() / n).sqrt())
}

pub fn read(coin: &str, bars: &[[f64; 6]], share: f64, at: i64) -> Option<Signal> {
    let w = windows(bars, at)?;
    let (mean, sd) = stats(w[1..37].iter().map(|x| x.3));
    if !(sd > 0.0) {
        return None;
    }
    let z = (w[0].3 - mean) / sd;
    let band = |i: usize| stats(w[i..i + 20].iter().map(|x| x.2));
    let (mid, dev) = band(1);
    let upper = mid + 2.0 * dev;
    let width = |i: usize| { let (m, s) = band(i); s / m };
    let mut widths: Vec<f64> = (1..30).map(width).collect();
    let now_width = widths[0];
    widths.sort_by(f64::total_cmp);
    let squeeze = now_width <= widths[widths.len() / 2] * 1.0001;
    let atr5 = (1..15).map(|i| (w[i].0 - w[i].1).max((w[i].0 - w[i + 1].2).abs()).max((w[i].1 - w[i + 1].2).abs())).sum::<f64>() / 14.0;
    let price = w[0].2;
    Some(Signal { coin: coin.into(), price, z, share, upper, squeeze, atr5, fire: z >= 3.0 && share >= 0.65 && price > upper && squeeze && atr5 > 0.0 })
}

/// Stream every coin that Robinhood offers and Coinbase lists.
pub async fn set_coins(db: PathBuf, pairs: Vec<String>) {
    let Ok(v) = get(&db, "https://api.exchange.coinbase.com/products", 86_400).await else { return };
    let listed: Vec<&str> = v.as_array().into_iter().flatten().filter(|p| p["status"].as_str() == Some("online") && p["trading_disabled"].as_bool() != Some(true)).filter_map(|p| p["id"].as_str()?.strip_suffix("-USD")).collect();
    let mut coins: Vec<String> = pairs.iter().map(|p| p.trim_end_matches("-USD").to_string()).chain(BASE.iter().map(|c| c.to_string())).filter(|c| listed.contains(&c.as_str())).collect();
    coins.sort();
    coins.dedup();
    let mut l = engine().live_mut();
    if !coins.is_empty() && l.coins != coins {
        l.coins = coins;
        l.coins_changed = true;
    }
}

async fn seed(db: &Path, coin: &str) {
    if let Ok(v) = get(db, &format!("https://api.exchange.coinbase.com/products/{coin}-USD/candles?granularity=60"), 0).await {
        engine().live_mut().seed(coin, crypto::read_candles(&v), now_ms());
    }
}

pub async fn run(db: PathBuf) {
    let mut fired: HashMap<String, i64> = HashMap::new();
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let missing: Vec<String> = { let l = engine().live(); l.coins.iter().filter(|c| l.books.contains_key(*c) && !l.seeded.contains(*c)).take(4).cloned().collect() };
        for c in &missing {
            seed(&db, c).await;
        }
        let signals: Vec<Signal> = {
            let l = engine().live();
            if l.silent(false, now_ms()).is_some() {
                continue;
            }
            l.coins.iter().filter_map(|c| {
                let bars: Vec<_> = l.bars.get(c)?.iter().copied().collect();
                read(c, &bars, l.books.get(c)?.share()?, now())
            }).collect()
        };
        engine().note("breakout", format!("{} coins watched, strongest volume {:.1}σ", signals.len(), signals.iter().map(|s| s.z).fold(0.0, f64::max)));
        for s in signals.into_iter().filter(|s| s.fire) {
            if now() - fired.get(&s.coin).copied().unwrap_or(0) < 900 {
                continue;
            }
            fired.insert(s.coin.clone(), now());
            engine().opp("Breakout", s.coin.clone(), format!("volume {:.1}σ, buyers {:.0}% of the book, above {:.6}", s.z, s.share * 100.0, s.upper), "sent to the gate".into());
            if let Some(app) = super::app() {
                let _ = app.emit("breakout", &s);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quiet() -> Vec<[f64; 6]> {
        (0..300).map(|i| { let p = 100.0 + if i % 10 < 5 { 0.02 } else { -0.02 }; [(i * 60) as f64, p, p + 0.05, p - 0.05, p, 10.0 + (i % 7) as f64] }).collect()
    }

    #[test]
    fn fires_only_when_everything_lines_up() {
        let at = 299 * 60 + 30;
        assert!(!read("X", &quiet(), 0.9, at).unwrap().fire);
        let mut b = quiet();
        for x in b.iter_mut().rev().take(3) {
            x[2] = 101.0;
            x[4] = 101.0;
            x[5] = 200.0;
        }
        let s = read("X", &b, 0.7, at).unwrap();
        assert!(s.fire && s.z >= 3.0 && s.atr5 > 0.0, "{s:?}");
        assert!(!read("X", &b, 0.6, at).unwrap().fire);
        assert!(read("X", &b[200..], 0.7, at).is_none());
    }
}
