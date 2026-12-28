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
    pub setup_exe_url: Option<String>,
    pub setup_exe_size: u64,
    #[serde(skip_serializing)]
    pub portable_exe_url: Option<String>,
    pub portable_exe_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub current_version: String,
    pub install_kind: String, // "installed" | "portable"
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

/// Detect whether the user installed via JamptorConnect-Setup.exe (NSIS) or runs the standalone Portable .exe
fn is_nsis_installed() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    if let Some(dir) = exe.parent() {
        if dir.join("uninstall.exe").exists() {
            return true;
        }
        let lower = dir.to_string_lossy().to_lowercase();
        if lower.contains("\\appdata\\local\\jamptor connect")
            || lower.contains("\\programs\\jamptor connect")
            || lower.contains("\\program files\\jamptor connect")
        {
            return true;
        }
    }
    false
}

impl AppUpdater {
    pub fn new(events_tx: broadcast::Sender<String>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("JamptorConnect-Updater/2.2")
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
            install_kind: if is_nsis_installed() { "installed".to_string() } else { "portable".to_string() },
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

        let assets = data["assets"].as_array();
        let find_asset = |predicate: &dyn Fn(&str) -> bool| -> (Option<String>, u64) {
            assets
                .and_then(|arr| {
                    arr.iter().find(|a| {
                        a["name"]
                            .as_str()
                            .map(|n| predicate(&n.to_lowercase()))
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
                .unwrap_or((None, 0))
        };

        let (setup_exe_url, setup_exe_size) = find_asset(&|n| n.ends_with(".exe") && n.contains("setup"));
        let (mut portable_exe_url, mut portable_exe_size) =
            find_asset(&|n| n.ends_with(".exe") && n.contains("portable"));
        if portable_exe_url.is_none() {
            let (fallback_url, fallback_size) = find_asset(&|n| n.ends_with(".exe") && !n.contains("setup"));
            portable_exe_url = fallback_url;
            portable_exe_size = fallback_size;
        }

        let newer = parse_semver(&ver) > parse_semver(CURRENT_VERSION);
        let st = UpdaterStatus {
            current_version: CURRENT_VERSION.to_string(),
            install_kind: if is_nsis_installed() { "installed".to_string() } else { "portable".to_string() },
            latest_release: Some(ReleaseInfo {
                tag_name: tag.clone(),
                version: ver.clone(),
                name,
                body: body.clone(),
                setup_exe_url,
                setup_exe_size,
                portable_exe_url,
                portable_exe_size,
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

        let installed_mode = is_nsis_installed();
        let (exe_url, expected_size, is_setup_installer) = if installed_mode && rel.setup_exe_url.is_some() {
            (rel.setup_exe_url.clone(), rel.setup_exe_size, true)
        } else if rel.portable_exe_url.is_some() {
            (rel.portable_exe_url.clone(), rel.portable_exe_size, false)
        } else {
            (rel.setup_exe_url.clone(), rel.setup_exe_size, true)
        };

        let exe_url = exe_url
            .filter(|u| is_trusted_download_url(u))
            .ok_or_else(|| "Latest release does not include a verified Windows update binary.".to_string())?;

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

        let total = resp.content_length().unwrap_or(expected_size);
        let safe_ver = sanitize_filename_token(&rel.version);
        let dl_path = std::env::temp_dir().join(format!(
            "JamptorConnect-{}-{}.exe",
            if is_setup_installer { "Setup" } else { "Portable" },
            safe_ver
        ));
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

        // Verify PE executable header ("MZ") and minimum size (> 1 MB)
        let header_ok = fs::read(&dl_path)
            .map(|b| b.len() > 1_000_000 && b.starts_with(b"MZ"))
            .unwrap_or(false);
        if !header_ok {
            let _ = fs::remove_file(&dl_path);
            return Err("Downloaded update binary failed integrity check.".to_string());
        }

        let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let bat_path = std::env::temp_dir().join("jamptor-self-update.cmd");
        let bat = if is_setup_installer {
            // Silent NSIS upgrade -> relaunch installed JamptorConnect.exe
            format!(
                "@echo off\r\nping 127.0.0.1 -n 3 > nul\r\n\"{}\" /S\r\ndel /F /Q \"{}\" > nul 2>&1\r\nstart \"\" \"{}\"\r\ndel /F /Q \"%~f0\" > nul 2>&1\r\n",
                dl_path.display(),
                dl_path.display(),
                current_exe.display()
            )
        } else {
            // Portable .exe in-place swap -> relaunch
            format!(
                "@echo off\r\nping 127.0.0.1 -n 3 > nul\r\ncopy /Y \"{}\" \"{}\" > nul\r\nif errorlevel 1 (\r\n  start \"\" \"{}\"\r\n) else (\r\n  del /F /Q \"{}\" > nul 2>&1\r\n  start \"\" \"{}\"\r\n)\r\ndel /F /Q \"%~f0\" > nul 2>&1\r\n",
                dl_path.display(),
                current_exe.display(),
                dl_path.display(),
                dl_path.display(),
                current_exe.display()
            )
        };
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
