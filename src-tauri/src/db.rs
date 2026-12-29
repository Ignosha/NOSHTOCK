//! Local SQLite store: cached replies from the free feeds, order book and
//! candle history, and every prediction with its outcome.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::Path;

pub fn open(path: &Path) -> Result<Connection, String> {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    // Readers never wait for a writer, and a write does not wait for the disk.
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;").map_err(|e| e.to_string())?;
    migrate(&db)?;
    crate::engine::futures::migrate(&db)?;
    crate::engine::cross::migrate(&db)?;
    Ok(db)
}

fn migrate(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS candles (product TEXT, t INTEGER, o REAL, h REAL, l REAL, c REAL, v REAL, PRIMARY KEY (product, t));
         CREATE TABLE IF NOT EXISTS books (product TEXT, at INTEGER, spread_bps REAL, imbalance REAL);
         CREATE TABLE IF NOT EXISTS bets (
           id TEXT PRIMARY KEY, ticker TEXT NOT NULL, event TEXT NOT NULL, title TEXT NOT NULL, live INTEGER NOT NULL,
           yes INTEGER NOT NULL, price REAL NOT NULL, contracts INTEGER NOT NULL, p_raw REAL NOT NULL, p_used REAL NOT NULL,
           source TEXT NOT NULL, placed_at INTEGER NOT NULL, state TEXT NOT NULL, order_id TEXT, filled INTEGER NOT NULL DEFAULT 0,
           won INTEGER, pnl REAL, resolved_at INTEGER, kind TEXT NOT NULL, fee REAL NOT NULL, mid REAL, decided_ms INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS fills (venue TEXT, symbol TEXT, side TEXT, decided_ms INTEGER, mid REAL, price REAL, filled_ms INTEGER, bps REAL);",
    )
    .map_err(|e| e.to_string())
}

pub fn cached(db: &Connection, key: &str, newer_than: i64) -> Option<String> {
    db.query_row("SELECT body FROM cache WHERE key = ?1 AND at >= ?2", params![key, newer_than], |r| r.get(0)).optional().ok().flatten()
}

pub fn cache(db: &Connection, key: &str, body: &str, at: i64) -> Result<(), String> {
    db.execute("INSERT INTO cache VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET body = ?2, at = ?3", params![key, body, at]).map_err(|e| e.to_string())?;
    db.execute("DELETE FROM cache WHERE at < ?1", [at - 7 * 86_400]).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_candles(db: &Connection, product: &str, bars: &[[f64; 6]]) -> Result<(), String> {
    for b in bars {
        db.execute("INSERT OR REPLACE INTO candles VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", params![product, b[0] as i64, b[1], b[2], b[3], b[4], b[5]]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn save_book(db: &Connection, product: &str, at: i64, spread_bps: f64, imbalance: f64) -> Result<(), String> {
    db.execute("INSERT INTO books VALUES (?1, ?2, ?3, ?4)", params![product, at, spread_bps, imbalance]).map_err(|e| e.to_string())?;
    db.execute("DELETE FROM books WHERE at < ?1", [at - 30 * 86_400]).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize, Clone, Debug)]
pub struct Bet {
    pub id: String,
    pub ticker: String,
    pub event: String,
    pub title: String,
    pub live: bool,
    pub yes: bool,
    pub price: f64,
    pub contracts: u32,
    pub p_raw: f64,
    pub p_used: f64,
    pub source: String,
    pub placed_at: i64,
    /// sending, resting, filled, cancelled, unknown or resolved
    pub state: String,
    pub order_id: Option<String>,
    pub filled: u32,
    pub won: Option<bool>,
    pub pnl: Option<f64>,
    pub resolved_at: Option<i64>,
    /// forecast, tail, lag, arb, maker or farm
    pub kind: String,
    pub fee: f64,
    /// Middle of the market for our side when the order was decided.
    pub mid: Option<f64>,
    pub decided_ms: i64,
}

const COLS: &str = "id, ticker, event, title, live, yes, price, contracts, p_raw, p_used, source, placed_at, state, order_id, filled, won, pnl, resolved_at, kind, fee, mid, decided_ms";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Bet> {
    Ok(Bet {
        id: r.get(0)?, ticker: r.get(1)?, event: r.get(2)?, title: r.get(3)?, live: r.get(4)?, yes: r.get(5)?, price: r.get(6)?, contracts: r.get(7)?,
        p_raw: r.get(8)?, p_used: r.get(9)?, source: r.get(10)?, placed_at: r.get(11)?, state: r.get(12)?, order_id: r.get(13)?, filled: r.get(14)?,
        won: r.get(15)?, pnl: r.get(16)?, resolved_at: r.get(17)?, kind: r.get(18)?, fee: r.get(19)?, mid: r.get(20)?, decided_ms: r.get(21)?,
    })
}

pub fn bets(db: &Connection) -> Result<Vec<Bet>, String> {
    let mut q = db.prepare(&format!("SELECT {COLS} FROM bets ORDER BY placed_at DESC")).map_err(|e| e.to_string())?;
    let rows = q.query_map([], row).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn put_bet(db: &Connection, b: &Bet) -> Result<(), String> {
    db.execute(
        &format!("INSERT OR REPLACE INTO bets ({COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)"),
        params![b.id, b.ticker, b.event, b.title, b.live, b.yes, b.price, b.contracts, b.p_raw, b.p_used, b.source, b.placed_at, b.state, b.order_id, b.filled, b.won, b.pnl, b.resolved_at, b.kind, b.fee, b.mid, b.decided_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_bet(db: &Connection, id: &str) -> Result<(), String> {
    db.execute("DELETE FROM bets WHERE id = ?1", [id]).map(|_| ()).map_err(|e| e.to_string())
}

/// What a fill cost against the middle of the market, in basis points. Positive is worse.
pub fn shortfall(side: &str, mid: f64, price: f64) -> Option<f64> {
    if !(mid > 0.0 && price > 0.0) {
        return None;
    }
    Some((price / mid - 1.0) * 10_000.0 * if side == "sell" { -1.0 } else { 1.0 })
}

pub fn save_fill(db: &Connection, venue: &str, symbol: &str, side: &str, decided_ms: i64, mid: f64, price: f64, filled_ms: i64) -> Result<(), String> {
    let bps = shortfall(side, mid, price).ok_or("fill has no price to compare")?;
    db.execute("INSERT INTO fills VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)", params![venue, symbol, side, decided_ms, mid, price, filled_ms, bps]).map(|_| ()).map_err(|e| e.to_string())
}

/// Average cost of the last 20 fills at a venue.
pub fn slippage(db: &Connection, venue: &str) -> Option<f64> {
    db.query_row("SELECT AVG(bps) FROM (SELECT bps FROM fills WHERE venue = ?1 ORDER BY filled_ms DESC LIMIT 20)", [venue], |r| r.get(0)).ok().flatten()
}

/// Average milliseconds from decision to confirmed fill, over the last 20.
pub fn speed(db: &Connection, venue: &str) -> Option<f64> {
    db.query_row("SELECT AVG(filled_ms - decided_ms) FROM (SELECT filled_ms, decided_ms FROM fills WHERE venue = ?1 ORDER BY filled_ms DESC LIMIT 20)", [venue], |r| r.get(0)).ok().flatten()
}

/// Forecast for the side bought and whether it won, oldest first. Forecasts
/// count even when the order never filled: the prediction was still made.
pub fn history(db: &Connection, lag: bool) -> Result<Vec<(f64, bool)>, String> {
    let mut q = db.prepare(if lag {
        "SELECT p_raw, won FROM bets WHERE won IS NOT NULL AND kind LIKE 'lag%' ORDER BY resolved_at, id"
    } else {
        "SELECT p_raw, won FROM bets WHERE won IS NOT NULL AND kind IN ('forecast', 'tail') ORDER BY resolved_at, id"
    }).map_err(|e| e.to_string())?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn memory() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        migrate(&db).unwrap();
        db
    }

    #[test]
    fn cache_expires() {
        let db = memory();
        cache(&db, "k", "v", 1000).unwrap();
        assert_eq!(cached(&db, "k", 1000).as_deref(), Some("v"));
        assert_eq!(cached(&db, "k", 1001), None);
        cache(&db, "k", "w", 2000).unwrap();
        assert_eq!(cached(&db, "k", 1500).as_deref(), Some("w"));
    }

    #[test]
    fn predictions_survive_and_score() {
        let db = memory();
        let mut b = Bet { id: "a".into(), ticker: "T".into(), event: "E".into(), title: "t".into(), live: false, yes: true, price: 0.5, contracts: 2, p_raw: 0.8, p_used: 0.8, source: "test".into(), placed_at: 1, state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None, kind: "forecast".into(), fee: 0.0, mid: None, decided_ms: 1 };
        put_bet(&db, &b).unwrap();
        assert!(history(&db, false).unwrap().is_empty());
        b.won = Some(true);
        b.resolved_at = Some(5);
        put_bet(&db, &b).unwrap();
        assert_eq!(history(&db, false).unwrap(), vec![(0.8, true)]);
        assert!(history(&db, true).unwrap().is_empty());
        assert_eq!(slippage(&db, "robinhood"), None);
        save_fill(&db, "robinhood", "BTC", "buy", 1, 100.0, 100.1, 2).unwrap();
        save_fill(&db, "robinhood", "BTC", "sell", 1, 100.0, 99.9, 3).unwrap();
        assert!((slippage(&db, "robinhood").unwrap() - 10.0).abs() < 1e-6);
        assert_eq!(bets(&db).unwrap().len(), 1);
        save_candles(&db, "BTC-USD", &[[1.0, 2.0, 3.0, 1.0, 2.5, 9.0]]).unwrap();
        save_book(&db, "BTC-USD", 1, 2.0, 0.1).unwrap();
    }
}
