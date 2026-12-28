//! The saved sign-ins, in the computer's own credential store.
//!
//! macOS may answer a read with a password box and wait for a person. So the page
//! asks from a side thread, never the one that draws the window, and a value read
//! or saved once is remembered until the app quits, so nothing is asked twice.

use std::collections::HashMap;
use std::sync::Mutex;

static KNOWN: Mutex<Option<HashMap<String, Option<String>>>> = Mutex::new(None);

fn remember(name: &str, value: Option<String>) {
    KNOWN.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(name.into(), value);
}

fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(crate::KEYRING_SERVICE, name).map_err(|e| e.to_string())
}

/// What is stored right now, whatever was remembered.
pub fn stored(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn read(name: &str) -> Result<Option<String>, String> {
    let known = KNOWN.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|k| k.get(name).cloned());
    if let Some(v) = known {
        return Ok(v);
    }
    let v = stored(name)?;
    remember(name, v.clone());
    Ok(v)
}

pub fn write(name: &str, value: &str) -> Result<(), String> {
    entry(name)?.set_password(value).map_err(|e| e.to_string())?;
    remember(name, Some(value.into()));
    Ok(())
}

pub fn erase(name: &str) -> Result<(), String> {
    match entry(name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(e.to_string()),
    }
    remember(name, None);
    Ok(())
}

async fn aside<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn secret_get(name: String) -> Result<Option<String>, String> {
    aside(move || read(&name)).await
}
#[tauri::command]
pub async fn secret_set(name: String, value: String) -> Result<(), String> {
    aside(move || write(&name, &value)).await
}
#[tauri::command]
pub async fn secret_delete(name: String) -> Result<(), String> {
    aside(move || erase(&name)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_value_is_not_asked_for_again() {
        remember("noshtock.test.known", Some("a".into()));
        assert_eq!(read("noshtock.test.known"), Ok(Some("a".into())));
        remember("noshtock.test.known", None);
        assert_eq!(read("noshtock.test.known"), Ok(None));
    }
}
