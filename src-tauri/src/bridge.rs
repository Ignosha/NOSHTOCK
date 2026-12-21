//! Nosh X desk bridge: a minimal MCP server (Streamable HTTP, JSON replies)
//! on 127.0.0.1 that hands the desk's tools to Claude Code.
//!
//! The tools themselves live in the webview, next to the live data, the gate
//! and the ledger. This server only relays: a `tools/call` becomes a
//! `bridge-call` event to the page, and the page answers through
//! `bridge_reply`. A random bearer token, generated each launch, keeps other
//! local programs out.

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const MAX_BODY: usize = 4 * 1024 * 1024;
const CALL_TIMEOUT: Duration = Duration::from_secs(240);

#[derive(Default)]
pub struct Bridge {
    inner: Mutex<Option<Arc<Shared>>>,
}

struct Shared {
    url: String,
    token: String,
    tools: Mutex<Value>,
    pending: Mutex<HashMap<u64, Sender<Value>>>,
    next: AtomicU64,
}

#[derive(Serialize, Clone)]
pub struct BridgeInfo {
    pub url: String,
    pub token: String,
}

/// Delivers a tool call to whoever runs the tools (the page, in the app).
pub type Emit = Arc<dyn Fn(BridgeCall) -> bool + Send + Sync>;

fn serve(listener: TcpListener, shared: Arc<Shared>, emit: Emit) {
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let s = shared.clone();
            let e = emit.clone();
            std::thread::spawn(move || {
                let _ = handle(stream, &s, &e);
            });
        }
    });
}

/// Standalone bridge for protocol tests: tool calls go to `handler`.
pub fn spawn_standalone(tools: Value, handler: impl Fn(&str, &Value) -> Value + Send + Sync + 'static) -> std::io::Result<BridgeInfo> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let shared = Arc::new(Shared {
        url: format!("http://127.0.0.1:{port}/mcp"),
        token: new_token(),
        tools: Mutex::new(tools),
        pending: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
    });
    let s2 = shared.clone();
    let emit: Emit = Arc::new(move |c: BridgeCall| {
        let result = handler(&c.name, &c.arguments);
        if let Some(tx) = s2.pending.lock().ok().and_then(|mut p| p.remove(&c.id)) {
            let _ = tx.send(result);
        }
        true
    });
    let info = BridgeInfo { url: shared.url.clone(), token: shared.token.clone() };
    serve(listener, shared, emit);
    Ok(info)
}

#[derive(Serialize, Clone)]
pub struct BridgeCall {
    id: u64,
    name: String,
    arguments: Value,
}

fn new_token() -> String {
    let mut h = Sha256::new();
    let t = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    h.update(t.as_nanos().to_le_bytes());
    h.update(std::process::id().to_le_bytes());
    let probe = Box::new(0u8);
    h.update((&*probe as *const u8 as usize).to_le_bytes());
    // Mix in bytes from the OS where available.
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let mut b = [0u8; 32];
        if f.read_exact(&mut b).is_ok() {
            h.update(b);
        }
    }
    hex::encode(h.finalize())
}

/// Start the bridge (once per launch) and publish the tool list.
#[tauri::command]
pub fn bridge_start(app: AppHandle, state: State<Bridge>, tools: Value) -> Result<BridgeInfo, String> {
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;
    if let Some(s) = guard.as_ref() {
        *s.tools.lock().map_err(|e| e.to_string())? = tools;
        return Ok(BridgeInfo { url: s.url.clone(), token: s.token.clone() });
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let shared = Arc::new(Shared {
        url: format!("http://127.0.0.1:{port}/mcp"),
        token: new_token(),
        tools: Mutex::new(tools),
        pending: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
    });
    let emit: Emit = Arc::new(move |c: BridgeCall| app.emit("bridge-call", c).is_ok());
    serve(listener, shared.clone(), emit);
    let info = BridgeInfo { url: shared.url.clone(), token: shared.token.clone() };
    *guard = Some(shared);
    Ok(info)
}

/// The page's answer to a `bridge-call` event: an MCP CallToolResult.
#[tauri::command]
pub fn bridge_reply(state: State<Bridge>, id: u64, result: Value) -> Result<(), String> {
    let guard = state.inner.lock().map_err(|e| e.to_string())?;
    let s = guard.as_ref().ok_or("bridge not started")?;
    if let Some(tx) = s.pending.lock().map_err(|e| e.to_string())?.remove(&id) {
        let _ = tx.send(result);
    }
    Ok(())
}

fn respond(stream: &mut TcpStream, status: &str, body: Option<&Value>) -> std::io::Result<()> {
    let text = body.map(|b| b.to_string()).unwrap_or_default();
    let ctype = if body.is_some() { "Content-Type: application/json\r\n" } else { "" };
    let head = format!("HTTP/1.1 {status}\r\n{ctype}Content-Length: {}\r\nConnection: close\r\n\r\n", text.len());
    stream.write_all(head.as_bytes())?;
    stream.write_all(text.as_bytes())
}

/// Read one HTTP request: (method, path, headers lower-cased, body).
fn read_request(stream: &mut TcpStream) -> Option<(String, String, HashMap<String, String>, Vec<u8>)> {
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok()?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split_whitespace();
    let method = first.next()?.to_string();
    let path = first.next()?.to_string();
    let mut headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return None;
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < len {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(len);
    Some((method, path, headers, body))
}

fn handle(mut stream: TcpStream, s: &Shared, emit: &Emit) -> std::io::Result<()> {
    let Some((method, path, headers, body)) = read_request(&mut stream) else {
        return respond(&mut stream, "400 Bad Request", None);
    };
    if !path.starts_with("/mcp") {
        return respond(&mut stream, "404 Not Found", None);
    }
    let authed = headers.get("authorization").map(|v| v == &format!("Bearer {}", s.token)).unwrap_or(false);
    if !authed {
        return respond(&mut stream, "401 Unauthorized", None);
    }
    if method != "POST" {
        // No server-initiated stream: every reply comes back on its POST.
        return respond(&mut stream, "405 Method Not Allowed", None);
    }
    let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
        return respond(&mut stream, "400 Bad Request", Some(&rpc_error(Value::Null, -32700, "parse error")));
    };
    if msg.is_array() {
        return respond(&mut stream, "400 Bad Request", Some(&rpc_error(Value::Null, -32600, "batches are not supported")));
    }
    let Some(id) = msg.get("id").cloned() else {
        // Notification (e.g. notifications/initialized).
        return respond(&mut stream, "202 Accepted", None);
    };
    let reply = dispatch(&msg, id, s, emit);
    respond(&mut stream, "200 OK", Some(&reply))
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn dispatch(msg: &Value, id: Value, s: &Shared, emit: &Emit) -> Value {
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let ok = |result: Value| json!({ "jsonrpc": "2.0", "id": id.clone(), "result": result });
    match method {
        "initialize" => {
            let version = params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("2025-06-18");
            ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "noshtock-desk", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Live tools of the NOSHTOCK trading desk. Numbers come from live sources; orders go only through propose_trade, which the desk's gate judges."
            }))
        }
        "ping" => ok(json!({})),
        "tools/list" => {
            let tools = s.tools.lock().map(|t| t.clone()).unwrap_or(json!([]));
            ok(json!({ "tools": tools }))
        }
        "tools/call" => {
            let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            let call_id = s.next.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = channel();
            if let Ok(mut p) = s.pending.lock() {
                p.insert(call_id, tx);
            }
            if !emit(BridgeCall { id: call_id, name: name.clone(), arguments }) {
                return rpc_error(id, -32603, "desk window is not available");
            }
            match rx.recv_timeout(CALL_TIMEOUT) {
                Ok(result) => ok(result),
                Err(_) => {
                    if let Ok(mut p) = s.pending.lock() {
                        p.remove(&call_id);
                    }
                    ok(json!({ "content": [{ "type": "text", "text": format!("{name} timed out in the desk") }], "isError": true }))
                }
            }
        }
        _ => rpc_error(id, -32601, "method not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_long_and_distinct() {
        let a = new_token();
        let b = new_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }
}
