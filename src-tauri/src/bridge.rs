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
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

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
    begin(&state, app, tools, "bridge-call")
}

fn begin(bridge: &Bridge, app: AppHandle, tools: Value, event: &'static str) -> Result<BridgeInfo, String> {
    let mut guard = bridge.inner.lock().map_err(|e| e.to_string())?;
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
    let emit: Emit = Arc::new(move |c: BridgeCall| app.emit(event, c).is_ok());
    serve(listener, shared.clone(), emit);
    let info = BridgeInfo { url: shared.url.clone(), token: shared.token.clone() };
    *guard = Some(shared);
    Ok(info)
}

/// The page's answer to a `bridge-call` event: an MCP CallToolResult.
#[tauri::command]
pub fn bridge_reply(state: State<Bridge>, id: u64, result: Value) -> Result<(), String> {
    finish(&state, id, result)
}

fn finish(bridge: &Bridge, id: u64, result: Value) -> Result<(), String> {
    let guard = bridge.inner.lock().map_err(|e| e.to_string())?;
    let s = guard.as_ref().ok_or("bridge not started")?;
    if let Some(tx) = s.pending.lock().map_err(|e| e.to_string())?.remove(&id) {
        let _ = tx.send(result);
    }
    Ok(())
}

/// A second bridge with its own token and a much shorter tool list, for Claude
/// chats. The NOSHTOCK Connect extension finds it through a file only this
/// user can read.
#[derive(Default)]
pub struct Chat(Bridge);

fn chat_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("chat-link.json"))
}

fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let _ = std::fs::remove_file(path);
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)?.write_all(body)
}

#[tauri::command]
pub fn chat_start(app: AppHandle, state: State<Chat>, tools: Value) -> Result<(), String> {
    let info = begin(&state.0, app.clone(), tools, "chat-call")?;
    write_private(&chat_file(&app)?, &serde_json::to_vec(&info).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn chat_reply(state: State<Chat>, id: u64, result: Value) -> Result<(), String> {
    finish(&state.0, id, result)
}

/// The page refuses every call while the link is off; this also hides the way in.
#[tauri::command]
pub fn chat_stop(app: AppHandle) {
    if let Ok(f) = chat_file(&app) {
        let _ = std::fs::remove_file(f);
    }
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

    #[test]
    #[cfg(unix)]
    fn only_this_user_can_read_the_chat_link() {
        use std::os::unix::fs::PermissionsExt;
        let p = std::env::temp_dir().join(format!("noshtock-chat-{}.json", std::process::id()));
        std::fs::write(&p, "old, readable by all").unwrap();
        write_private(&p, b"new").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read(&p).unwrap(), b"new");
        std::fs::remove_file(p).unwrap();
    }
}
