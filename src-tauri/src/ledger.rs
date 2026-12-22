//! The append-only, SHA-256 hash-chained decision ledger.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Serialize, serde::Deserialize, Clone)]
pub struct LedgerRecord {
    pub seq: u64,
    pub ts: u64,
    pub prev: String,
    pub hash: String,
    /// The entry exactly as the page sent it. Hashed as bytes, so the
    /// receipt does not depend on JSON key ordering.
    pub payload: String,
}

pub fn link_hash(seq: u64, ts: u64, prev: &str, payload: &str) -> String {
    let mut h = Sha256::new();
    h.update(format!("{seq}|{ts}|{prev}|").as_bytes());
    h.update(payload.as_bytes());
    hex::encode(h.finalize())
}

pub fn read_records(path: &PathBuf) -> Result<Vec<LedgerRecord>, String> {
    if !path.exists() {
        return Ok(vec![]);
    }
    let f = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut out = vec![];
    for (i, line) in BufReader::new(f).lines().enumerate() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let rec: LedgerRecord = serde_json::from_str(&line)
            .map_err(|e| format!("ledger line {} unreadable: {e}", i + 1))?;
        out.push(rec);
    }
    Ok(out)
}

/// The newest record, read from the end so a long ledger never slows an order down.
pub fn last_record(path: &PathBuf) -> Result<Option<LedgerRecord>, String> {
    use std::io::{Seek, SeekFrom};
    if !path.exists() {
        return Ok(None);
    }
    let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let mut span = 64 * 1024;
    loop {
        let from = len.saturating_sub(span);
        f.seek(SeekFrom::Start(from)).map_err(|e| e.to_string())?;
        let mut bytes = vec![];
        f.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        while bytes.last().is_some_and(|b| b.is_ascii_whitespace()) {
            bytes.pop();
        }
        if bytes.is_empty() {
            return Ok(None);
        }
        match bytes.iter().rposition(|b| *b == b'\n') {
            // The whole last line is in hand only if we can see where it starts.
            None if from > 0 => span *= 4,
            at => return serde_json::from_slice(&bytes[at.map_or(0, |i| i + 1)..]).map(Some).map_err(|e| format!("last ledger line unreadable: {e}")),
        }
    }
}

static LOCK: Mutex<()> = Mutex::new(());

pub fn append(path: &PathBuf, payload: String) -> Result<LedgerRecord, String> {
    serde_json::from_str::<serde_json::Value>(&payload)
        .map_err(|e| format!("payload is not JSON: {e}"))?;
    let _guard = LOCK.lock().map_err(|e| e.to_string())?;
    let (seq, prev) = match last_record(path)? {
        Some(r) => (r.seq + 1, r.hash.clone()),
        None => (0, GENESIS.to_string()),
    };
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let hash = link_hash(seq, ts, &prev, &payload);
    let rec = LedgerRecord { seq, ts, prev, hash, payload };
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{}", serde_json::to_string(&rec).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    Ok(rec)
}

