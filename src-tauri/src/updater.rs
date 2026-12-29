use crate::geyser::GeyserManager;
use crate::lan_relay::LanRelay;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub current_version: String,
    pub latest_release: Option<ReleaseInfo>,
    pub update_available: bool,
    pub auto_updating: bool,
    pub pending_install: bool,
    pub update_summary: String,
    pub target_label: Option<String>,
    pub release_notes: String,
}

struct UpdaterInner {
    last: Option<UpdaterStatus>,
    downloading: bool,
    ready_installer: Option<(String, PathBuf)>, // (version, downloaded Setup.exe path)
}

#[derive(Clone)]
pub struct AppUpdater {
    inner: Arc<Mutex<UpdaterInner>>,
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

fn build_nsis_swap_script(installer_path: &PathBuf) -> Result<PathBuf, String> {
    let pid = std::process::id();
    let local_appdata = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let installed_exe = PathBuf::from(&local_appdata)
        .join("Jamptor Connect")
        .join("JamptorConnect.exe");
    let fallback_exe = std::env::current_exe().unwrap_or_else(|_| installed_exe.clone());

    let bat_path = std::env::temp_dir().join(format!("jamptor-auto-update-{}.cmd", pid));
    // 1. Wait reliably until current PID has fully exited (up to 25s) so zero files are locked
    // 2. Run JamptorConnect-Setup.exe with /S /UPDATE and /WAIT so NSIS finishes completely
    // 3. Relaunch the newly installed JamptorConnect.exe cleanly and delete temp files
    let bat = format!(
        "@echo off\r\n\
         setlocal\r\n\
         for /L %%i in (1,1,25) do (\r\n\
           tasklist /FI \"PID eq {pid}\" 2>nul | find \"{pid}\" >nul\r\n\
           if errorlevel 1 goto :run_install\r\n\
           ping -n 2 127.0.0.1 >nul\r\n\
         )\r\n\
         :run_install\r\n\
         start \"\" /WAIT \"{installer}\" /S /UPDATE\r\n\
         del /F /Q \"{installer}\" >nul 2>&1\r\n\
         if exist \"{installed}\" (\r\n\
           start \"\" \"{installed}\"\r\n\
         ) else (\r\n\
           start \"\" \"{fallback}\"\r\n\
         )\r\n\
         del /F /Q \"%~f0\" >nul 2>&1\r\n",
        pid = pid,
        installer = installer_path.display(),
        installed = installed_exe.display(),
        fallback = fallback_exe.display(),
    );
    fs::write(&bat_path, bat).map_err(|e| e.to_string())?;
    Ok(bat_path)
}

impl AppUpdater {
    pub fn new(events_tx: broadcast::Sender<String>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("JamptorConnect-Updater/2.4")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            inner: Arc::new(Mutex::new(UpdaterInner {
                last: None,
                downloading: false,
                ready_installer: None,
            })),
            events_tx,
            http,
        }
    }

    pub async fn cached_or_default(&self) -> UpdaterStatus {
        let g = self.inner.lock().await;
        if let Some(s) = g.last.clone() {
            return s;
        }
        UpdaterStatus {
            current_version: CURRENT_VERSION.to_string(),
            latest_release: None,
            update_available: false,
            auto_updating: g.downloading,
            pending_install: g.ready_installer.is_some(),
            update_summary: format!("Running v{}", CURRENT_VERSION),
            target_label: Some(format!("v{}", CURRENT_VERSION)),
            release_notes: String::new(),
        }
    }

    async fn broadcast_status(&self, st: &UpdaterStatus) {
        let _ = self.events_tx.send(json!({ "type": "updaterStatus", "payload": st }).to_string());
    }

    pub async fn has_pending_install(&self) -> bool {
        self.inner.lock().await.ready_installer.is_some()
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

        let (setup_exe_url, setup_exe_size) = data["assets"]
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|a| {
                        a["name"]
                            .as_str()
                            .map(|n| n.to_lowercase().ends_with(".exe") && n.to_lowercase().contains("setup"))
                            .unwrap_or(false)
                    })
                    .or_else(|| {
                        arr.iter().find(|a| {
                            a["name"]
                                .as_str()
                                .map(|n| n.to_lowercase().ends_with(".exe"))
                                .unwrap_or(false)
                        })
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
        let st = {
            let mut g = self.inner.lock().await;
            let pending = g.ready_installer.as_ref().map(|(v, _)| v == &ver).unwrap_or(false);
            let s = UpdaterStatus {
                current_version: CURRENT_VERSION.to_string(),
                latest_release: Some(ReleaseInfo {
                    tag_name: tag.clone(),
                    version: ver.clone(),
                    name,
                    body: body.clone(),
                    setup_exe_url,
                    setup_exe_size,
                }),
                update_available: newer,
                auto_updating: g.downloading,
                pending_install: pending,
                update_summary: if newer {
                    if pending {
                        format!("Update {} downloaded — installing automatically when bridge stops.", tag)
                    } else {
                        format!("New version {} available — updating automatically...", tag)
                    }
                } else {
                    format!("You are on the latest version (v{}).", CURRENT_VERSION)
                },
                target_label: Some(tag),
                release_notes: body,
            };
            g.last = Some(s.clone());
            s
        };

        self.broadcast_status(&st).await;
        Ok(st)
    }

    pub async fn ensure_downloaded(&self) -> Result<(String, PathBuf), String> {
        let check = self.check().await?;
        let rel = check
            .latest_release
            .ok_or_else(|| "No release available.".to_string())?;
        if !check.update_available {
            return Err("Already up to date.".to_string());
        }

        // Reuse already-downloaded verified installer if present
        {
            let g = self.inner.lock().await;
            if let Some((ver, path)) = &g.ready_installer {
                if ver == &rel.version && path.exists() {
                    return Ok((ver.clone(), path.clone()));
                }
            }
            if g.downloading {
                return Err("Update is already downloading...".to_string());
            }
        }

        let exe_url = rel
            .setup_exe_url
            .filter(|u| is_trusted_download_url(u))
            .ok_or_else(|| "Latest release does not include JamptorConnect-Setup.exe.".to_string())?;

        {
            let mut g = self.inner.lock().await;
            g.downloading = true;
            if let Some(ref mut s) = g.last {
                s.auto_updating = true;
                s.update_summary = format!("Downloading update {}...", rel.tag_name);
            }
            if let Some(s) = g.last.clone() {
                drop(g);
                self.broadcast_status(&s).await;
            }
        }

        let result = self.download_installer_inner(&rel.version, &exe_url, rel.setup_exe_size).await;

        {
            let mut g = self.inner.lock().await;
            g.downloading = false;
            match &result {
                Ok((ver, path)) => {
                    g.ready_installer = Some((ver.clone(), path.clone()));
                    if let Some(ref mut s) = g.last {
                        s.auto_updating = false;
                        s.pending_install = true;
                        s.update_summary = format!("Update v{} ready — installing now...", ver);
                    }
                }
                Err(_) => {
                    if let Some(ref mut s) = g.last {
                        s.auto_updating = false;
                    }
                }
            }
            if let Some(s) = g.last.clone() {
                drop(g);
                self.broadcast_status(&s).await;
            }
        }

        result
    }

    async fn download_installer_inner(
        &self,
        version: &str,
        exe_url: &str,
        expected_size: u64,
    ) -> Result<(String, PathBuf), String> {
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
        let resp = self.http.get(exe_url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            let _ = self.events_tx.send(
                json!({ "type": "downloadProgress", "payload": { "target": "app", "phase": "done", "percent": 100 } }).to_string(),
            );
            return Err(format!("Download failed (HTTP {})", resp.status()));
        }

        let total = resp.content_length().unwrap_or(expected_size);
        let safe_ver = sanitize_filename_token(version);
        let dl_path = std::env::temp_dir().join(format!("JamptorConnect-Setup-{}.exe", safe_ver));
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

        let header_ok = fs::read(&dl_path)
            .map(|b| b.len() > 1_000_000 && b.starts_with(b"MZ"))
            .unwrap_or(false);
        if !header_ok {
            let _ = fs::remove_file(&dl_path);
            let _ = self.events_tx.send(
                json!({ "type": "downloadProgress", "payload": { "target": "app", "phase": "done", "percent": 100 } }).to_string(),
            );
            return Err("Downloaded update installer failed integrity check.".to_string());
        }

        let _ = self.events_tx.send(
            json!({ "type": "downloadProgress", "payload": { "target": "app", "phase": "done", "percent": 100 } }).to_string(),
        );
        Ok((version.to_string(), dl_path))
    }

    pub async fn prepare_install_now(&self) -> Result<(String, PathBuf), String> {
        let (ver, installer_path) = self.ensure_downloaded().await?;
        let bat = build_nsis_swap_script(&installer_path)?;
        Ok((ver, bat))
    }

    /// Background auto-update cycle:
    /// - Checks for a newer version
    /// - Automatically downloads it
    /// - If GeyserMC & LAN Relay are stopped, installs & relaunches immediately!
    /// - If currently playing, keeps it ready and installs automatically as soon as the bridge stops!
    pub async fn auto_check_and_update(&self, geyser: &GeyserManager, relay: &LanRelay) {
        let Ok(check) = self.check().await else { return };
        if !check.update_available {
            return;
        }
        let Ok((ver, installer_path)) = self.ensure_downloaded().await else { return };

        let busy = geyser.status().await.running || relay.status().await.running;
        if busy {
            let mut g = self.inner.lock().await;
            if let Some(ref mut s) = g.last {
                s.update_summary = format!(
                    "Update v{} downloaded — will install automatically when you stop the bridge.",
                    ver
                );
            }
            if let Some(s) = g.last.clone() {
                drop(g);
                self.broadcast_status(&s).await;
            }
            return;
        }

        if let Ok(bat) = build_nsis_swap_script(&installer_path) {
            let _ = self.events_tx.send(
                json!({ "type": "autoUpdatingNow", "payload": { "version": ver } }).to_string(),
            );
            tokio::time::sleep(Duration::from_millis(800)).await;
            let _ = geyser.stop().await;
            let _ = relay.stop().await;
            Self::launch_swap_and_exit(bat);
        }
    }

    pub fn launch_swap_and_exit(bat_path: PathBuf) {
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", &bat_path.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        std::process::exit(0);
    }
}
