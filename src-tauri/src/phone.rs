//! Messages to the person's phone through ntfy.sh, a free service with no account.
//!
//! A topic is like a private address: whoever knows it can read it and answer.
//! It is random, made on this computer, and only the person puts it on their
//! phone. Messages carry no account numbers, keys or sign-ins.

use crate::feeds::client;
use serde::Deserialize;
use serde_json::{json, Value};

const HOST: &str = "https://ntfy.sh";

fn topic_ok(t: &str) -> bool {
    t.len() >= 24 && t.len() <= 60 && t.starts_with("noshtock-") && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn answers(topic: &str) -> String {
    format!("{topic}-r")
}

#[derive(Deserialize)]
pub struct Button {
    label: String,
    /// What the phone sends back.
    says: String,
}

pub fn message(topic: &str, title: &str, text: &str, buttons: &[Button]) -> Value {
    let cut = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let actions: Vec<Value> = buttons.iter().take(3).map(|b| json!({"action": "http", "label": cut(&b.label, 30), "url": format!("{HOST}/{}", answers(topic)), "method": "POST", "body": cut(&b.says, 120), "clear": true})).collect();
    json!({"topic": topic, "title": cut(title, 120), "message": cut(text, 3000), "actions": actions})
}

#[tauri::command]
pub async fn phone_send(topic: String, title: String, text: String, buttons: Vec<Button>) -> Result<(), String> {
    if !topic_ok(&topic) {
        return Err("The phone link is not set up.".into());
    }
    let r = client()?.post(HOST).body(message(&topic, &title, &text, &buttons).to_string()).send().await.map_err(|e| format!("Phone: {}", e.without_url()))?;
    if r.status().is_success() { Ok(()) } else { Err(format!("Phone: HTTP {}", r.status().as_u16())) }
}

/// What the phone answered since a time (Unix seconds).
#[tauri::command]
pub async fn phone_answers(topic: String, since: i64) -> Result<Vec<String>, String> {
    if !topic_ok(&topic) {
        return Err("The phone link is not set up.".into());
    }
    let r = client()?.get(format!("{HOST}/{}/json?poll=1&since={since}", answers(&topic))).send().await.map_err(|e| format!("Phone: {}", e.without_url()))?;
    if !r.status().is_success() {
        return Err(format!("Phone: HTTP {}", r.status().as_u16()));
    }
    Ok(read_answers(&r.text().await.map_err(|e| e.to_string())?))
}

fn read_answers(text: &str) -> Vec<String> {
    text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|v| v["event"] == "message").filter_map(|v| v["message"].as_str().map(|m| m.chars().take(120).collect())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_our_random_topics_are_used() {
        assert!(topic_ok("noshtock-abcdefgh234567ab"));
        for t in ["", "noshtock-short", "noshtock-abcdefgh234567ab/x", "alerts-abcdefgh234567abcd", "noshtock-ABCDEFGH234567AB"] {
            assert!(!topic_ok(t), "{t}");
        }
    }

    #[test]
    fn answers_come_back_on_their_own_topic() {
        let m = message("noshtock-abcdefgh234567ab", "T", "x", &[Button { label: "Approve".into(), says: "approve 1".into() }]);
        assert_eq!(m["actions"][0]["url"], "https://ntfy.sh/noshtock-abcdefgh234567ab-r");
        assert_eq!(read_answers("{\"event\":\"open\"}\n{\"event\":\"message\",\"message\":\"approve 1\"}\nnot json"), ["approve 1"]);
    }
}
