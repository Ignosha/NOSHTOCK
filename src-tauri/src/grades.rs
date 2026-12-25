//! Which strategies have earned real money.
//!
//! Every strategy also runs on paper with the same signals, and paper only
//! counts a fill when the price was still there a second later. A strategy
//! moves between four stages by its results:
//!
//! * `trial`: real money at the smallest size, because tests on past markets or its own paper results supported it
//! * `proven`: at least 20 real results with a clear profit, so sized by what it has actually earned
//! * `paper`: no real money yet
//! * `stopped`: real money lost it the right to trade
//!
//! The size of a proven bet is Kelly's rule with the *measured* return in place
//! of the hoped-for one, cut in half:
//!
//! ```text
//! fraction = 0.5 x (average return - one standard error) / (what a win pays per $1)
//! ```
//!
//! and strategies are ranked by growth: bets a day x average ln(1 + fraction x return).

use crate::db::Bet;
use serde::Serialize;

/// Strategies whose rule made money on settled markets. Others start on paper.
pub const TRIAL: [&str; 1] = ["arb"];

/// What the tests on settled markets said about the ones that stay on paper.
fn tested(kind: &str) -> &'static str {
    match kind {
        "lag" => "lost 14% a bet when tested on six weeks of real trades",
        "lag-fav" => "lost 1.5% a bet over 5,153 bets on six weeks of real trades",
        "lag-sure" => "lost 0.8% a bet over 3,125 bets on six weeks of real trades",
        "forecast" | "tail" => "lost 12% a bet when tested on 90 days of settled markets",
        "poly" => "lost about 11% a bet against Polymarket on two weeks of real trades, though its prices there were up to a minute old",
        "post" => "made about 1% a bet if first in line and lost 1 to 4% if last, on six weeks of real trades",
        "news" => "won 290 of 296 on past inflation and gas reports, too few to rule out luck",
        "maker" => "its fair price comes from the weather estimate, which tested worse than the market",
        _ => "",
    }
}
/// Marks paper bets whose price was checked again before counting as filled.
pub const CHECKED: &str = "price still there after 1s";
const ENOUGH: usize = 20;
const CAP: f64 = 0.20;
/// Real money one strategy may lose in all before it is stopped.
const MOST_LOST: f64 = 4.0;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Grade {
    pub kind: String,
    pub stage: &'static str,
    pub why: String,
    pub real_bets: usize,
    pub real_won: usize,
    pub real_pnl: f64,
    pub paper_bets: usize,
    pub paper_won: usize,
    /// Average return per $1 bet, real and paper together, after fees.
    pub average: f64,
    /// How many standard errors the average is from zero.
    pub t: f64,
    /// Share of the account a proven bet may use.
    pub fraction: f64,
    /// Expected growth of the account per day at that size.
    pub growth: f64,
}

fn per_dollar(b: &Bet) -> Option<f64> {
    let cost = f64::from(b.filled) * b.price;
    b.pnl.filter(|_| cost > 0.0 && b.won.is_some()).map(|p| p / cost)
}

fn spread(r: &[f64]) -> (f64, f64) {
    let n = r.len() as f64;
    if r.len() < 2 {
        return (r.first().copied().unwrap_or(0.0), f64::INFINITY);
    }
    let m = r.iter().sum::<f64>() / n;
    let var = r.iter().map(|x| (x - m).powi(2)).sum::<f64>() / (n - 1.0);
    // A run of identical wins is not certainty: never less than one loss's worth of doubt.
    (m, (var.sqrt() / n.sqrt()).max((1.0 + m.max(0.0)) / n))
}

pub fn grade(kind: &str, bets: &[Bet]) -> Grade {
    let mine: Vec<&Bet> = bets.iter().filter(|b| b.kind == kind && (b.live || kind != "lag" || b.source.contains(CHECKED))).collect();
    let results = |live: bool| mine.iter().filter(|b| b.live == live).filter_map(|b| per_dollar(b)).collect::<Vec<_>>();
    let (real, paper) = (results(true), results(false));
    let wins = |live: bool| mine.iter().filter(|b| b.live == live && b.won == Some(true) && b.filled > 0).count();
    let real_pnl: f64 = mine.iter().filter(|b| b.live).filter_map(|b| b.pnl).sum();
    let all: Vec<f64> = real.iter().chain(&paper).copied().collect();
    let (average, se) = spread(&all);
    let (real_avg, real_se) = spread(&real);
    let t = if se.is_finite() { average / se } else { 0.0 };
    // Twenty wins in a row at 90 cents is what luck looks like. What counts is how
    // many losses there should have been by now if the prices were fair.
    let due: f64 = mine.iter().filter(|b| per_dollar(b).is_some()).map(|b| 1.0 - b.price).sum();
    let known = tested(kind);
    // What a large test found takes more than a good week to overturn.
    let (enough, bar): (f64, f64) = if known.is_empty() { (6.0, 1.3) } else { (20.0, 2.5) };
    let (stage, why) = if real.len() >= 6 && real_avg + real_se < 0.0 {
        ("stopped", format!("real bets lost {:.0}% on average over {}", -real_avg * 100.0, real.len()))
    } else if real_pnl <= -MOST_LOST {
        ("stopped", format!("real bets are down ${:.2}", -real_pnl))
    } else if real.len() >= ENOUGH && real_avg > 0.0 && due >= 10.0 && t >= bar.max(2.0) {
        ("proven", format!("earned {:.1}% a bet over {}, {} of them real", average * 100.0, all.len(), real.len()))
    } else if all.len() >= ENOUGH && t <= -1.0 {
        ("paper", format!("lost {:.0}% a bet over {}", -average * 100.0, all.len()))
    } else if due >= enough && t >= bar {
        ("trial", format!("earned {:.1}% a bet over {}; small real bets until {ENOUGH} real results", average * 100.0, all.len()))
    } else if TRIAL.contains(&kind) {
        ("trial", format!("small real bets until {ENOUGH} real results; has {}", real.len()))
    } else {
        ("paper", format!("{known}{}needs a clear profit where {enough:.0} losses would be normal; so far {due:.1}", if known.is_empty() { "" } else { "; " }))
    };
    // What a win pays per $1, from the prices actually paid.
    let paid = mine.iter().filter(|b| per_dollar(b).is_some()).map(|b| b.price).collect::<Vec<_>>();
    let odds = if paid.is_empty() { 1.0 } else { let p = paid.iter().sum::<f64>() / paid.len() as f64; (1.0 - p) / p };
    let fraction = if stage == "proven" { (0.5 * (average - se) / odds).clamp(0.0, CAP) } else { 0.0 };
    let first = mine.iter().filter(|b| per_dollar(b).is_some()).map(|b| b.placed_at).min();
    let last = mine.iter().filter_map(|b| b.resolved_at).max();
    let days = first.zip(last).map_or(1.0, |(a, b)| ((b - a) as f64 / 86_400.0).max(1.0));
    let growth = if fraction > 0.0 { all.iter().map(|r| (1.0 + fraction * r).max(1e-6).ln()).sum::<f64>() / days } else { 0.0 };
    Grade { kind: kind.into(), stage, why, real_bets: real.len(), real_won: wins(true), real_pnl, paper_bets: paper.len(), paper_won: wins(false), average, t, fraction, growth }
}

pub fn all(bets: &[Bet]) -> Vec<Grade> {
    let mut kinds: Vec<&str> = bets.iter().map(|b| b.kind.as_str()).chain(TRIAL).filter(|k| *k != "farm").collect();
    kinds.sort_unstable();
    kinds.dedup();
    let mut out: Vec<Grade> = kinds.into_iter().map(|k| grade(k, bets)).collect();
    out.sort_by(|a, b| (b.growth, b.average).partial_cmp(&(a.growth, a.average)).unwrap_or(std::cmp::Ordering::Equal));
    out
}

impl Grade {
    /// Dollars a real bet may use now, or why none. `trials`: the person chose to
    /// let strategies still on paper bet $1. One that was stopped stays stopped.
    pub fn stake(&self, total: f64, trials: bool) -> Result<f64, String> {
        match self.stage {
            "trial" => Ok(1.0),
            "paper" if trials => Ok(1.0),
            "proven" => Ok((self.fraction * total).max(1.0)),
            _ => Err(format!("{}: {}", if self.stage == "stopped" { "stopped" } else { "paper only" }, self.why)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bet(kind: &str, live: bool, won: bool, at: i64) -> Bet {
        let price = 0.6;
        Bet {
            id: format!("{kind}{live}{at}"), ticker: "T".into(), event: "E".into(), title: String::new(), live, yes: true, price, contracts: 2, p_raw: 0.9, p_used: 0.9,
            source: CHECKED.into(), placed_at: at, state: "resolved".into(), order_id: None, filled: 2, won: Some(won), pnl: Some(if won { 0.78 } else { -1.22 }),
            resolved_at: Some(at + 60), kind: kind.into(), fee: 0.02, mid: None, decided_ms: at * 1000,
        }
    }
    fn run(kind: &str, live: bool, results: &[(bool, usize)]) -> Vec<Bet> {
        results.iter().flat_map(|(w, n)| std::iter::repeat(*w).take(*n)).enumerate().map(|(i, w)| bet(kind, live, w, i as i64 * 3600)).collect()
    }

    #[test]
    fn money_follows_results() {
        assert_eq!(grade("arb", &[]).stage, "trial");
        assert_eq!(grade("lag", &[]).stage, "paper");
        assert_eq!(grade("forecast", &[]).stage, "paper");
        assert!(grade("forecast", &[]).stake(20.0, false).is_err());
        assert_eq!(grade("forecast", &[]).stake(20.0, true), Ok(1.0));
        // Paper alone earns small real bets, and only real results earn bigger ones.
        let paper = run("new-idea", false, &[(true, 27), (false, 3)]);
        assert_eq!(grade("new-idea", &paper).stage, "trial");
        assert_eq!(grade("new-idea", &paper).stake(100.0, false), Ok(1.0));
        let mut both = paper.clone();
        both.extend(run("new-idea", true, &[(true, 18), (false, 2)]));
        let good = grade("new-idea", &both);
        assert_eq!(good.stage, "proven");
        assert!(good.fraction > 0.0 && good.fraction <= CAP && good.growth > 0.0);
        assert!(good.stake(100.0, false).unwrap() > 1.0 && good.stake(1.0, false).unwrap() == 1.0);
        // Twenty straight wins at 90 cents: two losses were due, so it says little.
        let mut lucky = run("new-idea", false, &[(true, 20)]);
        lucky.iter_mut().for_each(|b| (b.price, b.pnl) = (0.9, Some(0.18)));
        assert_eq!(grade("new-idea", &lucky).stage, "paper");
        // A strategy that failed a large test needs more proof than that.
        assert_eq!(grade("forecast", &run("forecast", false, &[(true, 27), (false, 3)])).stage, "paper");
        // Six real losses in a row end it, whatever paper says.
        let mut bad = run("lag", false, &[(true, 40)]);
        bad.extend(run("lag", true, &[(false, 6)]));
        assert_eq!(grade("lag", &bad).stage, "stopped");
        // A few lucky wins prove nothing.
        assert_eq!(grade("arb", &run("arb", true, &[(true, 5)])).stage, "trial");
        assert_eq!(grade("lag", &run("lag", false, &[(true, 9), (false, 21)])).stage, "paper");
    }

    #[test]
    fn unchecked_paper_fills_do_not_count() {
        let mut old = run("lag", false, &[(true, 30)]);
        old.iter_mut().for_each(|b| b.source = "Live exchange price against the strike".into());
        assert_eq!(grade("lag", &old).paper_bets, 0);
        assert_eq!(all(&old).iter().filter(|g| g.kind == "farm").count(), 0);
    }
}
