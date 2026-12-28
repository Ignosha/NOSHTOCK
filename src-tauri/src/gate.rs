//! The numeric half of the gate: sizing, calibration, correlation and regime.
//! Pure functions. A missing reading is `None`, and `None` is never a pass.

use crate::engine::regime::Kind;
use serde::Serialize;

pub const MIN_ORDER: f64 = 1.0;
pub const MIN_EDGE: f64 = 0.15;
pub const MAX_SPREAD_BPS: f64 = 15.0;
/// Resolved predictions needed before calibration says anything.
pub const CALIBRATION_WINDOW: usize = 30;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Check {
    pub id: String,
    pub label: String,
    pub value: String,
    pub limit: String,
    pub ok: bool,
    pub reason: String,
}

fn check(id: &str, label: &str, value: String, limit: &str, ok: bool, reason: &str) -> Check {
    Check { id: id.into(), label: label.into(), value, limit: limit.into(), ok, reason: reason.into() }
}

/// The most one trade may cost, or none when the account is too small for the $1 floor.
pub fn max_trade(equity: f64) -> Option<f64> {
    let cap = equity * 0.15;
    (cap.is_finite() && cap >= MIN_ORDER).then_some(cap)
}

/// Kalshi's fee for taking a price, rounded up to the cent.
pub fn taker_fee(price: f64, contracts: u32, multiplier: f64) -> f64 {
    ceil_cent(0.07 * multiplier * f64::from(contracts) * price * (1.0 - price))
}
pub fn maker_fee(price: f64, contracts: u32) -> f64 {
    ceil_cent(0.0175 * f64::from(contracts) * price * (1.0 - price))
}
fn ceil_cent(x: f64) -> f64 {
    (x * 100.0 - 1e-9).ceil().max(0.0) / 100.0
}

/// Quarter-Kelly stake in dollars for a contract that costs `price` and pays 1.
/// Between the $1 floor and 15% of equity, so stakes grow and shrink with the account.
pub fn stake(p: f64, price: f64, equity: f64) -> Option<f64> {
    if ![p, price, equity].iter().all(|x| x.is_finite()) || !(0.0..=1.0).contains(&p) || price <= 0.0 || price >= 1.0 || equity <= 0.0 {
        return None;
    }
    let b = (1.0 - price) / price;
    let fraction = 0.25 * (p * b - (1.0 - p)) / b;
    if fraction <= 0.0 {
        return None;
    }
    let cap = max_trade(equity)?;
    Some((fraction * equity).clamp(MIN_ORDER, cap))
}

/// Mean squared error of probabilities against outcomes: 0 is perfect, 0.25 is a coin flip.
pub fn brier(history: &[(f64, bool)]) -> Option<f64> {
    if history.is_empty() {
        return None;
    }
    Some(history.iter().map(|(p, won)| (p - f64::from(u8::from(*won))).powi(2)).sum::<f64>() / history.len() as f64)
}

/// How much of the forecast's distance from 50% the outcomes supported, from 0
/// to 1. Overconfidence gives less than 1; the estimate is never pushed outward.
pub fn trust(history: &[(f64, bool)]) -> f64 {
    if history.len() < CALIBRATION_WINDOW {
        return 1.0;
    }
    let recent = &history[history.len() - CALIBRATION_WINDOW..];
    let spread: f64 = recent.iter().map(|(p, _)| (p - 0.5).powi(2)).sum();
    if spread < 1e-9 {
        return 1.0;
    }
    let agree: f64 = recent.iter().map(|(p, won)| (p - 0.5) * (f64::from(u8::from(*won)) - 0.5)).sum();
    (agree / spread).clamp(0.0, 1.0)
}

pub fn calibrate(p: f64, trust: f64) -> f64 {
    0.5 + (p - 0.5) * trust
}

/// The coin a contract is about, if any: `KXBTCD-26DEC31-T100000` → `BTC`.
pub fn coin_of(ticker: &str) -> Option<&'static str> {
    let series = ticker.split('-').next().unwrap_or("").to_ascii_uppercase();
    let series = series.strip_prefix("KX").unwrap_or(&series).to_string();
    ["BTC", "ETH", "SOL", "XRP", "DOGE"].into_iter().find(|c| series.starts_with(c))
}

/// Holding the coin and betting on its price is one risk taken twice. The owner
/// allows it for Bitcoin (Dec 28, 2026).
pub fn doubled(ticker: &str, held: &[String]) -> Option<String> {
    let coin = coin_of(ticker).filter(|c| *c != "BTC")?;
    held.iter().find(|h| h.to_ascii_uppercase().trim_end_matches("-USD") == coin).map(|h| format!("already holding {h}"))
}

#[derive(Clone, Copy)]
pub struct CryptoReading {
    pub spread_bps: Option<f64>,
    /// Latest BTC price against the 20-period average of 4-hour closes.
    pub btc_above_trend: Option<bool>,
    /// Hourly funding on the perpetual, as a fraction. Positive means longs pay.
    pub funding: Option<f64>,
    pub expected_move: Option<f64>,
    pub fee_each_way: f64,
    /// Average cost of recent fills against the middle of the market.
    pub slippage_bps: f64,
    pub regime: Option<Kind>,
    pub rsi: Option<f64>,
    /// How far the day's volume-weighted price sits above the current one.
    pub vwap_gap: Option<f64>,
    pub is_btc: bool,
    /// A volume breakout has its own signal and a nearer target.
    pub breakout: bool,
}

pub fn crypto_checks(r: &CryptoReading) -> Vec<Check> {
    let pct = |x: f64| format!("{:.2}%", x * 100.0);
    let none = || "unfilled".to_string();
    let cost = r.spread_bps.map(|s| (s + 2.0 * r.slippage_bps.max(0.0)) / 10_000.0 + 2.0 * r.fee_each_way);
    let reverting = r.regime == Some(Kind::MeanReverting) && !r.breakout;
    let dip = r.rsi.is_some_and(|x| x < 30.0) && r.vwap_gap.is_some_and(|x| x > 0.0);
    // In a sideways market the target is the average price, not a trend.
    let expected = if reverting { r.vwap_gap } else { r.expected_move };
    let times = if r.breakout { 2.0 } else { 3.0 };
    vec![
        check("cSpread", "Crypto spread", r.spread_bps.map_or_else(none, |s| format!("{s:.1} bps")), "≤ 15 bps", r.spread_bps.is_some_and(|s| (0.0..=MAX_SPREAD_BPS).contains(&s)), "Coinbase order book."),
        check("cMove", "Move against cost", expected.zip(cost).map_or_else(none, |(m, c)| format!("{} vs {}", pct(m), pct(c))), if r.breakout { "≥ 2× round trip" } else { "≥ 3× round trip" }, expected.zip(cost).is_some_and(|(m, c)| m >= times * c), "The target must pay for spread, both fees and recent slippage several times over."),
        check("cRegime", "Market state", r.regime.map_or_else(none, |k| k.name().into()), "trending, or oversold in a range", r.regime.is_some_and(|k| k != Kind::Shock) && (!reverting || dip), "Shock stops new buys. In a sideways market only an oversold price below its daily average is bought."),
        check("cTrend", "BTC 4-hour trend", r.btc_above_trend.map_or_else(none, |b| if b { "above" } else { "below" }.into()), "above 20-period average", r.btc_above_trend == Some(true) || (r.btc_above_trend.is_some() && reverting && r.is_btc), "Coins fall together when Bitcoin is falling."),
        check("cFunding", "Futures crowding", r.funding.map_or_else(none, |f| format!("{:.4}%/h", f * 100.0)), "≤ 0.01%/h", r.funding.is_some_and(|f| f <= 0.0001), "Kraken perpetual funding. High funding means buyers are crowded and over-leveraged."),
    ]
}

/// Probability the daily high lands in a contract's range. Reported highs are
/// whole degrees, so each bound sits half a degree out.
pub fn high_in_range(forecast: f64, sd: f64, kind: &str, floor: Option<f64>, cap: Option<f64>) -> Option<f64> {
    if !forecast.is_finite() || !(sd > 0.0) {
        return None;
    }
    let below = |x: f64| normal_cdf((x - forecast) / sd);
    let p = match kind {
        "greater" => 1.0 - below(floor? + 0.5),
        "less" => below(cap? - 0.5),
        "between" => below(cap? + 0.5) - below(floor? - 0.5),
        _ => return None,
    };
    Some(p.clamp(0.0, 1.0))
}

/// The same for a day already under way. `seen` is the highest reading so far,
/// which hourly reports can miss by about `slack` degrees; `rest` is the highest
/// temperature still forecast, give or take `sd`.
pub fn high_today(seen: f64, rest: f64, slack: f64, sd: f64, kind: &str, floor: Option<f64>, cap: Option<f64>) -> Option<f64> {
    if !seen.is_finite() || !rest.is_finite() {
        return None;
    }
    let at_most = |k: f64| (2.0 * normal_cdf((k + 0.5 - seen) / slack) - 1.0).max(0.0) * normal_cdf((k + 0.5 - rest) / sd);
    let p = match kind {
        "greater" => 1.0 - at_most(floor?),
        "less" => at_most(cap? - 1.0),
        "between" => at_most(cap?) - at_most(floor? - 1.0),
        _ => return None,
    };
    Some(p.clamp(0.0, 1.0))
}

/// One probability from several plausible models. Where they disagree about
/// whether the market is wrong, the market's own price stands, so an edge
/// exists only when every model sees it.
pub fn agreed(models: &[f64], market: Option<f64>) -> Option<f64> {
    let lo = models.iter().copied().reduce(f64::min)?;
    let hi = models.iter().copied().reduce(f64::max)?;
    Some(market.unwrap_or((lo + hi) / 2.0).clamp(lo, hi))
}

/// Abramowitz and Stegun 26.2.17, accurate to about 1e-7.
pub fn normal_cdf(x: f64) -> f64 {
    let t = 1.0 / (1.0 + 0.2316419 * x.abs());
    let poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    let tail = (-x * x / 2.0).exp() / (2.0 * std::f64::consts::PI).sqrt() * poly;
    if x >= 0.0 { 1.0 - tail } else { tail }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Pick {
    pub yes: bool,
    /// Our resting price for the side we buy.
    pub price: f64,
    pub p: f64,
    pub edge: f64,
    pub stake: f64,
    pub contracts: u32,
    /// A cheap contract worth at least 2.5 times its price.
    pub tail: bool,
}

/// Choose a side, or say why not. The edge is measured against the ask, but the
/// order rests one cent over the best bid and never crosses.
pub fn pick(p_yes: f64, yes_bid: Option<f64>, yes_ask: Option<f64>, equity: f64, hurdle: f64) -> Result<Pick, String> {
    let (bid, ask) = yes_bid.zip(yes_ask).ok_or("no live two-sided quote")?;
    if !(bid > 0.0 && ask < 1.0 && bid < ask) {
        return Err("no live two-sided quote".into());
    }
    let mut best: Option<Pick> = None;
    for (yes, p, b, a) in [(true, p_yes, bid, ask), (false, 1.0 - p_yes, 1.0 - ask, 1.0 - bid)] {
        let edge = p - a - hurdle;
        let tail = (0.04 - 1e-9..=0.18 + 1e-9).contains(&a) && p - hurdle >= 2.5 * a;
        if edge <= MIN_EDGE + 1e-9 && !tail {
            continue;
        }
        let rest = if b + 0.01 < a - 1e-9 { b + 0.01 } else { b };
        let price = (rest * 100.0).round() / 100.0;
        let Some(s) = (if tail { max_trade(equity).map(|_| MIN_ORDER) } else { stake(p, price, equity) }) else { continue };
        let contracts = (s / price + 1e-9).floor() as u32;
        if contracts == 0 || f64::from(contracts) * price > equity {
            continue;
        }
        if best.as_ref().map_or(true, |x| edge > x.edge) {
            best = Some(Pick { yes, price, p, edge, stake: f64::from(contracts) * price, contracts, tail });
        }
    }
    best.ok_or_else(|| "edge is not above 15 points on either side".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quarter_kelly_stays_inside_its_limits() {
        assert_eq!(stake(0.5, 0.5, 10.0), None);
        assert_eq!(stake(0.4, 0.5, 10.0), None);
        assert_eq!(stake(0.52, 0.5, 10.0), Some(1.0));
        assert!((stake(0.95, 0.5, 10.0).unwrap() - 1.5).abs() < 1e-9);
        assert!((stake(0.7, 0.5, 80.0).unwrap() - 8.0).abs() < 1e-9);
        assert_eq!(stake(0.9, 0.5, 5.0), None);
        for bad in [f64::NAN, -0.1, 1.1] {
            assert_eq!(stake(bad, 0.5, 10.0), None);
        }
        assert_eq!(stake(0.9, 1.0, 10.0), None);
    }

    #[test]
    fn overconfidence_is_pulled_toward_a_coin_flip() {
        assert_eq!(brier(&[]), None);
        assert!((brier(&[(1.0, true), (0.5, false)]).unwrap() - 0.125).abs() < 1e-12);
        let half: Vec<_> = (0..30).map(|i| (0.9, i % 2 == 0)).collect();
        assert!(trust(&half) < 1e-9);
        assert!((calibrate(0.9, trust(&half)) - 0.5).abs() < 1e-9);
        assert_eq!(trust(&half[..29]), 1.0);
        let good: Vec<_> = (0..30).map(|_| (0.9, true)).collect();
        assert_eq!(calibrate(0.8, trust(&good)), 0.8);
    }

    #[test]
    fn blocks_the_same_coin_twice() {
        let held = vec!["BTC-USD".to_string(), "ETH-USD".to_string()];
        assert!(doubled("KXETHD-26DEC31-T5000", &held).is_some());
        assert!(doubled("KXSOLD-26DEC31-T500", &held).is_none());
        assert!(doubled("KXBTCD-26DEC31-T100000", &held).is_none()); // allowed by the owner
        assert!(doubled("KXHIGHMIA-26DEC23-T80", &held).is_none());
    }

    #[test]
    fn missing_crypto_readings_never_pass() {
        let blank = CryptoReading { spread_bps: None, btc_above_trend: None, funding: None, expected_move: None, fee_each_way: 0.0095, slippage_bps: 0.0, regime: None, rsi: None, vwap_gap: None, is_btc: true, breakout: false };
        assert!(crypto_checks(&blank).iter().all(|c| !c.ok));
        let good = CryptoReading { spread_bps: Some(1.0), btc_above_trend: Some(true), funding: Some(0.00001), expected_move: Some(0.08), regime: Some(Kind::Trending), ..blank };
        assert!(crypto_checks(&good).iter().all(|c| c.ok));
        let bad = |r: &CryptoReading| crypto_checks(r).into_iter().filter(|c| !c.ok).map(|c| c.id).collect::<Vec<_>>();
        assert_eq!(bad(&CryptoReading { expected_move: Some(0.04), ..good }), ["cMove"]);
        assert!(bad(&CryptoReading { expected_move: Some(0.04), breakout: true, ..good }).is_empty());
        assert_eq!(bad(&CryptoReading { expected_move: Some(0.04), breakout: true, slippage_bps: 20.0, ..good }), ["cMove"]);
        assert_eq!(bad(&CryptoReading { regime: Some(Kind::Shock), ..good }), ["cRegime"]);
        let range = CryptoReading { regime: Some(Kind::MeanReverting), rsi: Some(25.0), vwap_gap: Some(0.06), btc_above_trend: Some(false), ..good };
        assert!(bad(&range).is_empty());
        assert_eq!(bad(&CryptoReading { rsi: Some(50.0), ..range }), ["cRegime"]);
        assert_eq!(bad(&CryptoReading { is_btc: false, ..range }), ["cTrend"]);
    }

    #[test]
    fn temperature_ranges_cover_everything_once() {
        let (f, sd) = (80.0, 3.0);
        let low = high_in_range(f, sd, "less", None, Some(79.0)).unwrap();
        let mid = high_in_range(f, sd, "between", Some(79.0), Some(82.0)).unwrap();
        let high = high_in_range(f, sd, "greater", Some(82.0), None).unwrap();
        assert!((low + mid + high - 1.0).abs() < 1e-6);
        assert!((high_in_range(f, sd, "greater", Some(79.5), None).unwrap() - 0.5).abs() < 1e-6);
        assert_eq!(high_in_range(f, sd, "greater", None, None), None);
        let today = |k: &str, a, b| high_today(80.0, 70.0, 1.0, 2.0, k, a, b).unwrap();
        assert!((today("less", None, Some(79.0)) + today("between", Some(79.0), Some(82.0)) + today("greater", Some(82.0), None) - 1.0).abs() < 1e-6);
        assert!(today("less", None, Some(80.0)) < 1e-6 && today("between", Some(80.0), Some(81.0)) > 0.8);
        assert_eq!(high_in_range(f, sd, "custom", Some(1.0), None), None);
    }

    #[test]
    fn an_edge_needs_every_model() {
        assert_eq!(agreed(&[0.02, 0.19], Some(0.06)), Some(0.06));
        assert_eq!(agreed(&[0.20, 0.30], Some(0.06)), Some(0.20));
        assert_eq!(agreed(&[0.02, 0.04], Some(0.30)), Some(0.04));
        assert_eq!(agreed(&[], Some(0.3)), None);
    }

    #[test]
    fn picks_a_side_only_with_a_real_edge_and_never_crosses() {
        let tail = pick(0.30, Some(0.08), Some(0.10), 10.0, 0.0).unwrap();
        assert!(tail.tail && tail.yes && tail.contracts == 11);
        assert!(pick(0.24, Some(0.08), Some(0.10), 10.0, 0.0).is_err());
        assert!(pick(0.72, Some(0.50), Some(0.55), 10.0, 0.05).is_err());
        assert_eq!((taker_fee(0.5, 1, 1.0), taker_fee(0.5, 100, 1.0), maker_fee(0.5, 1)), (0.02, 1.75, 0.01));
        let yes = pick(0.80, Some(0.50), Some(0.55), 10.0, 0.0).unwrap();
        assert!(yes.yes && yes.price < 0.55 && yes.stake <= 1.5 + 1e-9);
        let no = pick(0.10, Some(0.40), Some(0.45), 10.0, 0.0).unwrap();
        assert!(!no.yes && no.price < 0.60);
        assert!(pick(0.70, Some(0.50), Some(0.55), 10.0, 0.0).is_err());
        assert!(pick(0.90, None, Some(0.55), 10.0, 0.0).is_err());
        assert!(pick(0.90, Some(0.0), Some(0.55), 10.0, 0.0).is_err());
    }
}
