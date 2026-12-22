//! What kind of market this is, from hourly candles. Pure functions over
//! [time, open, high, low, close, volume] rows, oldest first.

pub type Bar = [f64; 6];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Trending,
    MeanReverting,
    Shock,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Trending => "TRENDING",
            Kind::MeanReverting => "MEAN_REVERTING",
            Kind::Shock => "SHOCK",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Regime {
    pub kind: Kind,
    /// Annualised Garman-Klass volatility.
    pub vol: f64,
    pub hurst: f64,
}

/// Garman-Klass variance of one candle.
fn gk(b: &Bar) -> Option<f64> {
    let [_, o, h, l, c, _] = *b;
    if !(o > 0.0 && l > 0.0 && c > 0.0 && h >= l) {
        return None;
    }
    Some((0.5 * (h / l).ln().powi(2) - (2.0 * 2f64.ln() - 1.0) * (c / o).ln().powi(2)).max(0.0))
}

pub fn gk_variance(bars: &[Bar]) -> Option<f64> {
    let xs: Vec<f64> = bars.iter().filter_map(gk).collect();
    (!xs.is_empty()).then(|| xs.iter().sum::<f64>() / xs.len() as f64)
}

/// Hurst exponent from the ratio of 6-bar to 1-bar return variance. 0.5 is a
/// random walk, more trends, less reverts.
pub fn hurst(bars: &[Bar]) -> Option<f64> {
    const Q: usize = 6;
    if bars.len() < 60 || bars.iter().any(|b| b[4] <= 0.0) {
        return None;
    }
    let p: Vec<f64> = bars.iter().map(|b| b[4].ln()).collect();
    let mean = (p[p.len() - 1] - p[0]) / (p.len() - 1) as f64;
    let var = |q: usize| p.windows(q + 1).map(|w| (w[q] - w[0] - q as f64 * mean).powi(2)).sum::<f64>() / (p.len() - q) as f64;
    let one = var(1);
    let ratio = var(Q) / (Q as f64 * one);
    (one > 0.0 && ratio > 0.0).then(|| (0.5 + ratio.ln() / (2.0 * (Q as f64).ln())).clamp(0.0, 1.0))
}

pub fn classify(bars: &[Bar]) -> Option<Regime> {
    if bars.len() < 100 {
        return None;
    }
    let (past, recent) = bars.split_at(bars.len() - 3);
    let (usual, latest) = (gk_variance(past)?, gk_variance(recent)?);
    let hurst = hurst(bars)?;
    let kind = if latest > usual * 6.25 {
        Kind::Shock // volatility at 2.5 times its usual level
    } else if hurst >= 0.5 {
        Kind::Trending
    } else {
        Kind::MeanReverting
    };
    Some(Regime { kind, vol: (gk_variance(bars)? * 24.0 * 365.0).sqrt(), hurst })
}

/// Wilder's 14-period RSI of the closes.
pub fn rsi(bars: &[Bar]) -> Option<f64> {
    if bars.len() < 30 {
        return None;
    }
    let (mut up, mut down) = (0.0, 0.0);
    for (i, w) in bars.windows(2).enumerate() {
        let d = w[1][4] - w[0][4];
        let k = if i < 14 { 1.0 / (i + 1) as f64 } else { 1.0 / 14.0 };
        up += k * (d.max(0.0) - up);
        down += k * ((-d).max(0.0) - down);
    }
    if up + down == 0.0 {
        return Some(50.0);
    }
    Some(100.0 * up / (up + down))
}

/// How far the 24-bar volume-weighted price sits above the last close.
pub fn vwap_gap(bars: &[Bar]) -> Option<f64> {
    let last = bars.last()?[4];
    let day = &bars[bars.len().saturating_sub(24)..];
    let volume: f64 = day.iter().map(|b| b[5]).sum();
    if !(volume > 0.0 && last > 0.0) {
        return None;
    }
    Some(day.iter().map(|b| (b[2] + b[3] + b[4]) / 3.0 * b[5]).sum::<f64>() / volume / last - 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(f: impl Fn(usize) -> f64) -> Vec<Bar> {
        (0..200).map(|i| { let (o, c) = (f(i), f(i + 1)); [i as f64, o, o.max(c) * 1.001, o.min(c) * 0.999, c, 10.0] }).collect()
    }

    #[test]
    fn tells_trends_from_chop_and_shocks() {
        let wave = bars(|i| 100.0 * (1.0 + 0.05 * (i as f64 / 20.0).sin()));
        assert_eq!(classify(&wave).unwrap().kind, Kind::Trending);
        let chop = bars(|i| if i % 2 == 0 { 100.0 } else { 101.0 });
        assert_eq!(classify(&chop).unwrap().kind, Kind::MeanReverting);
        let mut shock = chop.clone();
        for b in shock.iter_mut().rev().take(3) {
            b[2] *= 1.08;
        }
        assert_eq!(classify(&shock).unwrap().kind, Kind::Shock);
        assert!(classify(&chop[..50]).is_none());
    }

    #[test]
    fn rsi_and_vwap_point_the_right_way() {
        assert!(rsi(&bars(|i| 300.0 - i as f64)).unwrap() < 5.0);
        assert!(rsi(&bars(|i| 100.0 + i as f64)).unwrap() > 95.0);
        assert!(vwap_gap(&bars(|i| 300.0 - i as f64)).unwrap() > 0.0);
        assert!(vwap_gap(&[]).is_none());
    }
}
