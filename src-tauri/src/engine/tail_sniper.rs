//! Cheap contracts, 4 to 18 cents, that official weather data says are worth at
//! least 2.5 times their price. $1 each, three at most. FRED and GDELT publish
//! no probabilities, so other markets need an estimate from Nosh X.

use super::engine;
use crate::events::{self, Report};
use crate::gate;
use std::path::PathBuf;
use std::time::Duration;

pub async fn run(db: PathBuf) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let (priced, errors) = events::weather(&db).await;
        engine().note("tail", errors.first().cloned().unwrap_or_else(|| format!("{} weather contracts priced", priced.len())));
        for x in priced {
            // The size here only decides whether this is a tail; the gate sizes the bet.
            let Ok(pick) = gate::pick(x.p, x.market.yes_bid, x.market.yes_ask, 10.0, events::hurdle(&db)) else { continue };
            if !pick.tail {
                continue;
            }
            let status = match engine().desk(&db) {
                None => "seen; trading is off".into(),
                Some(d) => {
                    let _one = events::LOCK.lock().await;
                    let mut r = Report::default();
                    let s = events::consider(&d, &x.market, x.p, "National Weather Service forecast and station readings", &mut r).await.unwrap_or_else(|e| e);
                    super::record(r);
                    s
                }
            };
            engine().opp("Tail bet", format!("{} {}", events::side(pick.yes), x.market.title), format!("{:.0}¢, estimated at {:.0}%{}", pick.price * 100.0, pick.p * 100.0, if x.today { " · settles today" } else { "" }), status);
        }
    }
}
