use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Mutex};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const REPO_OWNER: &str = "MEZTKING";
const REPO_NAME: &str = "PS5JavaBridge";
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub tag_name: String,
    pub version: String,
    pub name: String,
    pub body: String,
    #[serde(skip_serializing)]
    pub exe_url: Option<String>,
    pub exe_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub current_version: String,
    pub latest_release: Option<ReleaseInfo>,
    pub update_available: bool,
    pub update_summary: String,
    pub target_label: Option<String>,
    pub release_notes: String,
}

#[derive(Clone)]
pub struct AppUpdater {
    last: Arc<Mutex<Option<UpdaterStatus>>>,
    events_tx: broadcast::Sender<String>,
    http: reqwest::Client,
}

fn parse_semver(v: &str) -> (u32, u32, u32) {
    let clean = v.trim().trim_start_matches(['v', 'V']).split('-').next().unwrap_or("0.0.0");
    let mut it = clean.split('.').map(|s| s.parse::<u32>().unwrap_or(0));
    (it.next().unwrap_or(0), it.next().unwrap_or(0), it.next().unwrap_or(0))
}

fn is_trusted_download_url(url: &str) -> bool {
    url.starts_with("https://github.com/")
        || url.starts_with("https://objects.githubusercontent.com/")
        || url.starts_with("https://release-assets.githubusercontent.com/")
}

fn sanitize_filename_token(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .take(24)
        .collect();
    if cleaned.is_empty() { "latest".to_string() } else { cleaned }
}

impl AppUpdater {
    pub fn new(events_tx: broadcast::Sender<String>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("JamptorConnect-Updater/2.1")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            last: Arc::new(Mutex::new(None)),
            events_tx,
            http,
        }
    }

    pub async fn cached_or_default(&self) -> UpdaterStatus {
        if let Some(s) = self.last.lock().await.clone() {
            return s;
        }
        UpdaterStatus {
            current_version: CURRENT_VERSION.to_string(),
            latest_release: None,
            update_available: false,
            update_summary: format!("Running v{}", CURRENT_VERSION),
            target_label: Some(format!("v{}", CURRENT_VERSION)),
            release_notes: String::new(),
        }
    }

    pub async fn check(&self) -> Result<UpdaterStatus, String> {
        let url = format!("https://api.github.com/repos/{}/{}/releases/latest", REPO_OWNER, REPO_NAME);
        let resp = self
            .http
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|_| "Could not reach update server.".to_string())?;

        if !resp.status().is_success() {
            return Err(format!("Update server returned HTTP {}", resp.status()));
        }
        let data: Value = resp.json().await.map_err(|_| "Invalid update metadata.".to_string())?;
        let tag = data["tag_name"].as_str().unwrap_or("").to_string();
        let ver = tag.trim_start_matches(['v', 'V']).to_string();
        let name = data["name"].as_str().unwrap_or(&tag).to_string();
        let body = data["body"].as_str().unwrap_or("").to_string();

        let (exe_url, exe_size) = data["assets"]
            .as_array()
            .and_then(|arr| {
                arr.iter().find(|a| {
                    a["name"]
                        .as_str()
                        .map(|n| n.to_lowercase().ends_with(".exe"))
                        .unwrap_or(false)
                })
            })
            .map(|a| {
                (
                    a["browser_download_url"]
                        .as_str()
                        .filter(|u| is_trusted_download_url(u))
                        .map(|s| s.to_string()),
                    a["size"].as_u64().unwrap_or(0),
                )
            })
            .unwrap_or((None, 0));

        let newer = parse_semver(&ver) > parse_semver(CURRENT_VERSION);
        let st = UpdaterStatus {
            current_version: CURRENT_VERSION.to_string(),
            latest_release: Some(ReleaseInfo {
                tag_name: tag.clone(),
                version: ver.clone(),
                name,
                body: body.clone(),
                exe_url,
                exe_size,
            }),
            update_available: newer,
            update_summary: if newer {
                format!("New version {} is available!", tag)
            } else {
                format!("You are on the latest version (v{}).", CURRENT_VERSION)
            },
            target_label: Some(tag),
            release_notes: body,
        };

        *self.last.lock().await = Some(st.clone());
        let _ = self.events_tx.send(json!({ "type": "updaterStatus", "payload": st }).to_string());
        Ok(st)
    }

    pub async fn download_and_prepare_swap(&self) -> Result<(String, String), String> {
        let check = self.check().await?;
        let rel = check
            .latest_release
            .ok_or_else(|| "No release available.".to_string())?;
        if !check.update_available {
            return Err("Already up to date.".to_string());
        }
        let exe_url = rel
            .exe_url
            .filter(|u| is_trusted_download_url(u))
            .ok_or_else(|| "Latest release does not include a verified Windows .exe.".to_string())?;

        let emit = |pct: u32, detail: &str| {
            let _ = self.events_tx.send(
                json!({
                    "type": "downloadProgress",
                    "payload": { "target": "app", "phase": "downloading", "percent": pct, "detail": detail }
                })
                .to_string(),
            );
        };

        emit(5, "Downloading Jamptor Connect update...");
        let resp = self.http.get(&exe_url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Download failed (HTTP {})", resp.status()));
        }

        let total = resp.content_length().unwrap_or(rel.exe_size);
        let safe_ver = sanitize_filename_token(&rel.version);
        let dl_path = std::env::temp_dir().join(format!("JamptorConnect-update-{}.exe", safe_ver));
        let mut file = fs::File::create(&dl_path).map_err(|e| e.to_string())?;
        let mut received: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;
            let pct = if total > 0 { (5 + (received * 90) / total).min(96) as u32 } else { 55 };
            emit(pct, &format!("Downloading update ({:.1} MB)...", received as f64 / 1_048_576.0));
        }
        drop(file);

        // Verify PE executable header ("MZ") and minimum size (> 1 MB) before swapping
        let header_ok = fs::read(&dl_path)
            .map(|b| b.len() > 1_000_000 && b.starts_with(b"MZ"))
            .unwrap_or(false);
        if !header_ok {
            let _ = fs::remove_file(&dl_path);
            return Err("Downloaded update binary failed integrity check.".to_string());
        }

        let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let bat_path = std::env::temp_dir().join("jamptor-self-update.cmd");
        let bat = format!(
            "@echo off\r\nping 127.0.0.1 -n 3 > nul\r\ncopy /Y \"{}\" \"{}\" > nul\r\nif errorlevel 1 (\r\n  start \"\" \"{}\"\r\n) else (\r\n  del /F /Q \"{}\" > nul 2>&1\r\n  start \"\" \"{}\"\r\n)\r\ndel /F /Q \"%~f0\" > nul 2>&1\r\n",
            dl_path.display(),
            current_exe.display(),
            dl_path.display(),
            dl_path.display(),
            current_exe.display()
        );
        fs::write(&bat_path, bat).map_err(|e| e.to_string())?;

        let _ = self.events_tx.send(
            json!({ "type": "downloadProgress", "payload": { "target": "app", "phase": "done", "percent": 100 } }).to_string(),
        );

        Ok((rel.version, bat_path.to_string_lossy().to_string()))
    }

    pub fn launch_swap_and_exit(bat_path: String) {
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", &bat_path])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        std::process::exit(0);
    }
}
