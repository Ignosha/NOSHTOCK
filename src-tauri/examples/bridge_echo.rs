//! Protocol check for the Nosh X bridge: serves one `echo` tool and prints
//! `URL TOKEN`, then waits. Used by tests/bridge.mcp.test.ts.
use serde_json::json;

fn main() {
    let tools = json!([{ "name": "echo", "description": "Echo the text back", "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] } }]);
    let info = noshtock_lib::bridge::spawn_standalone(tools, |name, args| {
        json!({ "content": [{ "type": "text", "text": format!("{name}:{}", args.get("text").and_then(|t| t.as_str()).unwrap_or("")) }] })
    })
    .expect("bind");
    println!("{} {}", info.url, info.token);
    std::thread::sleep(std::time::Duration::from_secs(120));
}
