#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use reqwest::Client;
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    ptr,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

type Result<T> = std::result::Result<T, String>;

fn file(app: &AppHandle, name: &str) -> Result<PathBuf> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    Ok(root.join(name))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_extension("tmp");
    fs::write(&temp, bytes)
        .and_then(|_| fs::rename(&temp, path))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn load_settings(app: AppHandle) -> Result<Value> {
    let path = file(&app, "settings.json")?;
    let content = match fs::read(path) {
        Ok(data) => data,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(e) => return Err(e.to_string()),
    };
    serde_json::from_slice(&content).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Value) -> Result<()> {
    if !settings.is_object() {
        return Err("Invalid settings".into());
    }
    atomic_write(
        &file(&app, "settings.json")?,
        settings.to_string().as_bytes(),
    )
}

// DPAPI binds the encrypted blob to this Windows account.
fn dpapi(input: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    let source = CRYPT_INTEGER_BLOB {
        cbData: input.len().try_into().map_err(|_| "Invalid key")?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // Both calls borrow source during the call and return a LocalAlloc buffer on success.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &source,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &source,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(bytes)
    }
}

fn read_key(app: &AppHandle) -> Result<String> {
    let data = fs::read(file(app, "gemini-api-key.bin")?).map_err(|_| "No API key saved")?;
    String::from_utf8(dpapi(&data, false)?).map_err(|_| "Cannot read saved key".into())
}

#[tauri::command]
fn key_state(app: AppHandle) -> Value {
    match read_key(&app) {
        Ok(key) => {
            json!({"hasKey": true, "maskedLabel": format!("••••{}", &key[key.len().saturating_sub(4)..])})
        }
        Err(_) => json!({"hasKey": false, "maskedLabel": ""}),
    }
}

#[tauri::command]
fn save_key(app: AppHandle, key: String) -> Result<Value> {
    let key = key.trim();
    if !(8..=4096).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Invalid API key".into());
    }
    atomic_write(
        &file(&app, "gemini-api-key.bin")?,
        &dpapi(key.as_bytes(), true)?,
    )?;
    Ok(key_state(app))
}

#[tauri::command]
fn clear_key(app: AppHandle) -> Result<()> {
    match fs::remove_file(file(&app, "gemini-api-key.bin")?) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

async fn google(client: &Client, key: &str, path: &str, body: Value) -> Result<Value> {
    let response = client
        .post(format!("https://generativelanguage.googleapis.com/{path}"))
        .header("x-goog-api-key", key)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = response.status();
    let data: Value = response
        .json()
        .await
        .map_err(|_| format!("Gemini HTTP {status}"))?;
    if !status.is_success() {
        let message = data["error"]["message"]
            .as_str()
            .unwrap_or("Request rejected");
        return Err(format!(
            "Gemini HTTP {status}: {}",
            message.replace(key, "[redacted]")
        ));
    }
    Ok(data)
}

#[tauri::command]
async fn live_token(
    app: AppHandle,
    client: tauri::State<'_, Client>,
    version: String,
) -> Result<String> {
    if version != "v1beta" && version != "v1alpha" {
        return Err("Invalid API version".into());
    }
    let data = google(
        &client,
        &read_key(&app)?,
        &format!("{version}/auth_tokens"),
        json!({"uses":1}),
    )
    .await?;
    data["name"]
        .as_str()
        .filter(|s| s.starts_with("auth_tokens/"))
        .map(str::to_owned)
        .ok_or("No Live token".into())
}

#[tauri::command]
async fn duplex(app: AppHandle, client: tauri::State<'_, Client>, config: Value) -> Result<Value> {
    if config["model"] != "gemini-live-duplex-1" || config["store"] != false {
        return Err("Invalid Duplex configuration".into());
    }
    let key = read_key(&app)?;
    let interaction = google(&client, &key, "v1beta/interactions", config).await?;
    let id = interaction["id"].as_str().ok_or("Missing interaction ID")?;
    if id.is_empty() || id.contains(['/', '?', '#']) {
        return Err("Invalid interaction ID".into());
    }
    let data = google(
        &client,
        &key,
        &format!("v1beta/interactions/{id}/auth_tokens"),
        json!({}),
    )
    .await?;
    let token = data["auth_token"]
        .as_str()
        .filter(|s| s.starts_with("auth_tokens/"))
        .ok_or("No Duplex token")?;
    Ok(json!({"id": id, "token": token}))
}

#[tauri::command]
async fn probe_latency(client: tauri::State<'_, Client>) -> Result<u64> {
    let start = std::time::Instant::now();
    client
        .head("https://generativelanguage.googleapis.com/")
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    Ok(start.elapsed().as_millis() as u64)
}

fn main() {
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("TLS client");
    tauri::Builder::default()
        .manage(client)
        .invoke_handler(tauri::generate_handler![
            load_settings,
            save_settings,
            key_state,
            save_key,
            clear_key,
            live_token,
            duplex,
            probe_latency
        ])
        .run(tauri::generate_context!())
        .expect("Unable to run Gemini Live Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_key_is_encrypted_and_detects_damage() {
        let key = b"test-credential";
        let mut encrypted = dpapi(key, true).unwrap();
        assert_ne!(encrypted, key);
        assert_eq!(dpapi(&encrypted, false).unwrap(), key);
        *encrypted.last_mut().unwrap() ^= 1;
        assert!(dpapi(&encrypted, false).is_err());
    }
}
