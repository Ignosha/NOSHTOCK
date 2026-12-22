//! Local SQLite store: cached replies from the free feeds, order book and
//! candle history, and every prediction with its outcome.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::Path;

pub fn open(path: &Path) -> Result<Connection, String> {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    migrate(&db)?;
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
           won INTEGER, pnl REAL, resolved_at INTEGER);",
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
}

const COLS: &str = "id, ticker, event, title, live, yes, price, contracts, p_raw, p_used, source, placed_at, state, order_id, filled, won, pnl, resolved_at";

fn row(r: &rusqlite::Row) -> rusqlite::Result<Bet> {
    Ok(Bet {
        id: r.get(0)?, ticker: r.get(1)?, event: r.get(2)?, title: r.get(3)?, live: r.get(4)?, yes: r.get(5)?, price: r.get(6)?, contracts: r.get(7)?,
        p_raw: r.get(8)?, p_used: r.get(9)?, source: r.get(10)?, placed_at: r.get(11)?, state: r.get(12)?, order_id: r.get(13)?, filled: r.get(14)?,
        won: r.get(15)?, pnl: r.get(16)?, resolved_at: r.get(17)?,
    })
}

pub fn bets(db: &Connection) -> Result<Vec<Bet>, String> {
    let mut q = db.prepare(&format!("SELECT {COLS} FROM bets ORDER BY placed_at DESC LIMIT 500")).map_err(|e| e.to_string())?;
    let rows = q.query_map([], row).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn put_bet(db: &Connection, b: &Bet) -> Result<(), String> {
    db.execute(
        &format!("INSERT OR REPLACE INTO bets ({COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)"),
        params![b.id, b.ticker, b.event, b.title, b.live, b.yes, b.price, b.contracts, b.p_raw, b.p_used, b.source, b.placed_at, b.state, b.order_id, b.filled, b.won, b.pnl, b.resolved_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Forecast for the side bought and whether it won, oldest first. Forecasts
/// count even when the order never filled: the prediction was still made.
pub fn history(db: &Connection) -> Result<Vec<(f64, bool)>, String> {
    let mut q = db.prepare("SELECT p_raw, won FROM bets WHERE won IS NOT NULL ORDER BY resolved_at, id").map_err(|e| e.to_string())?;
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
        let mut b = Bet { id: "a".into(), ticker: "T".into(), event: "E".into(), title: "t".into(), live: false, yes: true, price: 0.5, contracts: 2, p_raw: 0.8, p_used: 0.8, source: "test".into(), placed_at: 1, state: "resting".into(), order_id: None, filled: 0, won: None, pnl: None, resolved_at: None };
        put_bet(&db, &b).unwrap();
        assert!(history(&db).unwrap().is_empty());
        b.won = Some(true);
        b.resolved_at = Some(5);
        put_bet(&db, &b).unwrap();
        assert_eq!(history(&db).unwrap(), vec![(0.8, true)]);
        assert_eq!(bets(&db).unwrap().len(), 1);
        save_candles(&db, "BTC-USD", &[[1.0, 2.0, 3.0, 1.0, 2.5, 9.0]]).unwrap();
        save_book(&db, "BTC-USD", 1, 2.0, 0.1).unwrap();
    }
}
