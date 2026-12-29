//! Polymarket US, the exchange Americans may trade on. Its prices are public and need no key.
//! Contracts have readable names, so a Kalshi contract's twin is looked up by name and
//! then checked against the exchange's own terms before the two are ever compared.

use super::{get_now, kalshi, num, parse_utc};
use crate::record;
use serde_json::Value;

const HOST: &str = "https://gateway.polymarket.us/v1";

/// What both exchanges must agree on for two contracts to be the same bet.
#[derive(Clone, Debug, PartialEq)]
pub enum Terms {
    /// The coin's index averaged over the last minute before `close`, at or above `strike`.
    Coin { symbol: &'static str, index: &'static str, close: i64, strike: String },
    /// AAA's national price of regular gas on this day, above `strike`.
    Gas { day: String, strike: String },
}

const COINS: [(&str, &str, &str, &str, f64); 2] = [("KXBTCD", "cpc-btc", "btc", "BRTI", 0.01), ("KXETHD", "cpceth-eth", "eth", "ETHUSD_RTI", 0.01)];
const GAS: [(&str, &str); 3] = [("KXAAAGASD", "day"), ("KXAAAGASW", "week"), ("KXAAAGASM", "month")];

/// The names this Kalshi contract could have at Polymarket US, and what its terms must say.
pub fn twin(m: &kalshi::Market) -> Option<(Vec<String>, Terms)> {
    if m.kind != "greater" {
        return None;
    }
    let (series, floor) = (m.ticker.split('-').next()?, m.floor?);
    if let Some((_, slug, symbol, index, step)) = COINS.iter().find(|c| c.0 == series) {
        // Kalshi writes "$49,200 or above" as above 49,199.99.
        let strike = ((floor + step) * 100.0).round() / 100.0;
        if strike.fract() != 0.0 || m.close % 3600 != 0 {
            return None;
        }
        let strike = format!("{strike:.0}");
        let day = record::date(m.close);
        let hour = m.close.rem_euclid(86_400) / 3600;
        let names = vec![format!("{slug}-above-hr-{day}-{hour:02}00z-{strike}"), format!("{slug}-above-day-{day}-{strike}"), format!("{slug}-above-wk-{day}-{strike}")];
        return Some((names, Terms::Coin { symbol, index, close: m.close, strike }));
    }
    let (_, span) = GAS.iter().find(|g| g.0 == series)?;
    let day = kalshi::event_date(&m.event)?;
    let strike = format!("{floor:.4}");
    Some((vec![format!("aaagaspc-usgas-{span}-{day}-gt{}", strike.replace('.', "pt"))], Terms::Gas { day, strike }))
}

/// `2027-01-04` → `January 4, 2027`, the way the terms write it.
fn long_date(day: &str) -> Option<String> {
    let mut p = day.split('-');
    let (y, m, d) = (p.next()?, p.next()?.parse::<usize>().ok()?, p.next()?.parse::<u8>().ok()?);
    let name = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].get(m.checked_sub(1)?)?;
    Some(format!("{name} {d}, {y}"))
}

/// Whether the contract's own terms say what its name says. A name alone is never trusted.
pub fn same(v: &Value, t: &Terms) -> bool {
    let m = &v["market"];
    let said = m["description"].as_str().unwrap_or("");
    if m["closed"].as_bool() != Some(false) || m["marketSides"].as_array().map_or(true, |s| s.len() != 2) {
        return false;
    }
    match t {
        Terms::Coin { symbol, index, close, strike } => {
            let a = &m["assetPriceTerms"];
            a["marketType"] == "ASSET_PRICE_MARKET_TYPE_ABOVE_BELOW"
                && a["asset"]["symbol"] == *symbol
                && a["indexSymbol"] == *index
                && a["windowEnd"].as_str().and_then(parse_utc) == Some(*close)
                && num(&a["strike"]["value"]) == strike.parse().ok()
                && said.contains("60 ") && said.contains("simple average") && said.contains("greater than or equal to")
        }
        Terms::Gas { day, strike } => long_date(day).is_some_and(|d| said.starts_with("This market will settle to Yes if the US national average price of regular gas is greater than $") && said.contains(&format!("greater than ${strike} for {d}.")) && said.contains("AAA")),
    }
}

/// The contract that is the same bet, if there is one.
pub async fn find(m: &kalshi::Market) -> Option<String> {
    let (names, terms) = twin(m)?;
    for slug in names {
        if get_now(&format!("{HOST}/market/slug/{slug}")).await.is_ok_and(|v| same(&v, &terms)) {
            return Some(slug);
        }
    }
    None
}

/// The best offers now.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Top {
    pub bid: Option<(f64, f64)>,
    pub ask: Option<(f64, f64)>,
}

pub fn read_top(v: &Value) -> Option<Top> {
    let d = &v["marketData"];
    if d["state"] != "MARKET_STATE_OPEN" {
        return None;
    }
    let side = |k: &str| d[k].as_array().into_iter().flatten().filter_map(|x| Some((num(&x["px"]["value"]).filter(|p| *p > 0.0 && *p < 1.0)?, num(&x["qty"]).filter(|q| *q > 0.0)?))).collect::<Vec<_>>();
    Some(Top { bid: side("bids").into_iter().max_by(|a, b| a.0.total_cmp(&b.0)), ask: side("offers").into_iter().min_by(|a, b| a.0.total_cmp(&b.0)) })
}

pub async fn top(slug: &str) -> Result<Top, String> {
    read_top(&get_now(&format!("{HOST}/markets/{slug}/book")).await?).ok_or("Polymarket US is not trading this contract now".into())
}

/// How it was settled: Some(true) for Yes. None until it is.
pub async fn settled(slug: &str) -> Option<bool> {
    let v = get_now(&format!("{HOST}/markets/{slug}/settlement")).await.ok()?;
    match num(&v["settlement"])? {
        x if x == 1.0 => Some(true),
        x if x == 0.0 => Some(false),
        _ => None,
    }
}

/// What an order through its API costs, rounded to the nearest cent as it does.
pub fn fee(price: f64, contracts: u32) -> f64 {
    (0.0695 * f64::from(contracts) * price * (1.0 - price) * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn m(ticker: &str, event: &str, floor: f64, close: &str) -> kalshi::Market {
        kalshi::Market { ticker: ticker.into(), event: event.into(), title: String::new(), yes_bid: None, yes_ask: None, kind: "greater".into(), floor: Some(floor), cap: None, status: "active".into(), result: String::new(), bid_size: 0.0, ask_size: 0.0, close: parse_utc(close).unwrap(), shard: 2 }
    }

    #[test]
    fn names_the_twin_and_checks_its_terms() {
        let k = m("KXBTCD-26DEC2900-T49199.99", "KXBTCD-26DEC2900", 49_199.99, "2026-12-29T05:00:00Z");
        let (names, terms) = twin(&k).unwrap();
        assert_eq!(names[0], "cpc-btc-above-hr-2026-12-29-0500z-49200");
        assert_eq!(names[1], "cpc-btc-above-day-2026-12-29-49200");
        let v = |strike: &str, end: &str, index: &str| json!({"market": {"closed": false, "marketSides": [{}, {}], "description": "60 BRTI prices ... simple average ... greater than or equal to $49,200", "assetPriceTerms": {"marketType": "ASSET_PRICE_MARKET_TYPE_ABOVE_BELOW", "asset": {"symbol": "btc"}, "indexSymbol": index, "windowEnd": end, "strike": {"value": strike}}}});
        assert!(same(&v("49200", "2026-12-29T05:00:00Z", "BRTI"), &terms));
        assert!(!same(&v("49300", "2026-12-29T05:00:00Z", "BRTI"), &terms));
        assert!(!same(&v("49200", "2026-12-29T06:00:00Z", "BRTI"), &terms));
        assert!(!same(&v("49200", "2026-12-29T05:00:00Z", "OTHER"), &terms));
        // Half-dollar strikes and other kinds of contract have no twin.
        assert!(twin(&m("KXBTCD-X", "X", 49_199.49, "2026-12-29T05:00:00Z")).is_none());
        assert!(twin(&kalshi::Market { kind: "between".into(), ..k }).is_none());
    }

    #[test]
    fn matches_gas_by_day_and_price() {
        let (names, terms) = twin(&m("KXAAAGASW-27JAN04-3.5400", "KXAAAGASW-27JAN04", 3.54, "2027-01-04T04:59:00Z")).unwrap();
        assert_eq!(names, ["aaagaspc-usgas-week-2027-01-04-gt3pt5400"]);
        let v = |s: &str| json!({"market": {"closed": false, "marketSides": [{}, {}], "description": s}});
        let good = "This market will settle to Yes if the US national average price of regular gas is greater than $3.5400 for January 4, 2027. Outcome sourced from AAA.";
        assert!(same(&v(good), &terms));
        assert!(!same(&v(&good.replace("January 4", "January 5")), &terms));
        assert!(!same(&v(&good.replace("greater than $3.5400 for", "greater than $3.5400 for any date from January 1 to")), &terms));
    }

    #[test]
    fn reads_the_best_offers_and_the_fee() {
        let x = |p: &str, q: &str| json!({"px": {"value": p}, "qty": q});
        let v = json!({"marketData": {"state": "MARKET_STATE_OPEN", "bids": [x("0.40", "5"), x("0.42", "7")], "offers": [x("0.50", "1"), x("0.46", "3")]}});
        assert_eq!(read_top(&v), Some(Top { bid: Some((0.42, 7.0)), ask: Some((0.46, 3.0)) }));
        assert_eq!(read_top(&json!({"marketData": {"state": "MARKET_STATE_EXPIRED"}})), None);
        assert_eq!(fee(0.5, 10), 0.17);
    }
}
