use crate::paths::{geyser_dir, portable_java_dir};
use crate::store::ServerProfile;
use chrono::Utc;
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{broadcast, Mutex};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const GEYSER_API_LATEST: &str =
    "https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest";
const XBOX_DOWNLOAD_URL: &str =
    "https://github.com/MCXboxBroadcast/Broadcaster/releases/latest/download/MCXboxBroadcastExtension.jar";
const ADOPTIUM_JAVA21_URL: &str =
    "https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse";

fn re_ansi() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;]*[a-zA-Z]").unwrap())
}
fn re_auth_code() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:enter the code|code:)\s+([A-Z0-9-]{6,16})").unwrap())
}
fn re_auth_hint() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)microsoft\.com/link|login\.live\.com|xbox|sign in").unwrap())
}
fn re_auth_url() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(https://\S+(?:microsoft\.com|live\.com)/\S+)").unwrap())
}
fn re_player_join() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\]\s*([^\s(]+)(?:\s*\(logged in as:\s*([^)]+)\))?\s+has connected to the Java server")
            .unwrap()
    })
}
fn re_player_leave() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\]\s*([^\s(]+)(?:\s*\([^)]*\))?\s+has disconnected from").unwrap())
}

fn verify_jar_magic(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else { return false };
    bytes.len() > 100_000 && bytes.starts_with(b"PK\x03\x04")
}

fn atomic_replace(tmp: &Path, dest: &Path) -> Result<(), String> {
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(tmp, dest).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeyserBuildMeta {
    pub version: String,
    pub build: u64,
    pub sha256: Option<String>,
    pub downloaded_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XboxBroadcastStatus {
    pub installed: bool,
    pub enabled: bool,
    pub restart_needed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledMeta {
    pub installed: bool,
    pub jar_size: u64,
    pub config_exists: bool,
    pub has_saved_tokens: bool,
    pub xbox_broadcast: XboxBroadcastStatus,
    pub meta: Option<GeyserBuildMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedPlayer {
    pub bedrock_name: String,
    pub java_name: String,
    pub connected_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAuthCode {
    pub code: String,
    pub url: String,
    pub kind: String,
    pub detected_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub source: String,
    pub level: String,
    pub timestamp: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeyserStatus {
    pub state: String,
    pub running: bool,
    pub started_at: Option<i64>,
    pub active_profile: Option<ServerProfile>,
    pub players: Vec<ConnectedPlayer>,
    pub pending_auth_code: Option<PendingAuthCode>,
    pub installed_meta: InstalledMeta,
}

struct GeyserInner {
    state: String,
    started_at: Option<i64>,
    active_profile: Option<ServerProfile>,
    java_path: Option<String>,
    remembered: Vec<String>,
    stdin: Option<ChildStdin>,
    child_pid: Option<u32>,
    user_stopped: bool,
    crash_restarts: u32,
    players: HashMap<String, ConnectedPlayer>,
    pending_auth: Option<PendingAuthCode>,
    logs: VecDeque<LogEntry>,
    downloading: bool,
}

#[derive(Clone)]
pub struct GeyserManager {
    inner: Arc<Mutex<GeyserInner>>,
    events_tx: broadcast::Sender<String>,
    http: reqwest::Client,
}

fn geyser_jar_path() -> PathBuf { geyser_dir().join("Geyser-Standalone.jar") }
fn geyser_config_path() -> PathBuf { geyser_dir().join("config.yml") }
fn geyser_meta_path() -> PathBuf { geyser_dir().join("meta.json") }
fn saved_tokens_path() -> PathBuf { geyser_dir().join("saved-refresh-tokens.json") }
fn ext_active_path() -> PathBuf { geyser_dir().join("extensions").join("MCXboxBroadcastExtension.jar") }
fn ext_disabled_path() -> PathBuf { geyser_dir().join("extensions-disabled").join("MCXboxBroadcastExtension.jar") }

fn strip_ansi(s: &str) -> String {
    re_ansi().replace_all(s, "").trim_end_matches('\r').to_string()
}

impl GeyserManager {
    pub fn new(events_tx: broadcast::Sender<String>) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("JamptorConnect/2.1")
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            inner: Arc::new(Mutex::new(GeyserInner {
                state: "stopped".to_string(),
                started_at: None,
                active_profile: None,
                java_path: None,
                remembered: vec![],
                stdin: None,
                child_pid: None,
                user_stopped: false,
                crash_restarts: 0,
                players: HashMap::new(),
                pending_auth: None,
                logs: VecDeque::with_capacity(400),
                downloading: false,
            })),
            events_tx,
            http,
        }
    }

    pub fn xbox_status(&self, running: bool) -> XboxBroadcastStatus {
        let active = ext_active_path();
        let disabled = ext_disabled_path();
        let enabled = fs::metadata(&active).map(|m| m.len() > 100_000).unwrap_or(false);
        let cached = fs::metadata(&disabled).map(|m| m.len() > 100_000).unwrap_or(false);
        XboxBroadcastStatus {
            installed: enabled || cached,
            enabled,
            restart_needed: running,
        }
    }

    pub fn installed_meta(&self) -> InstalledMeta {
        let _ = fs::create_dir_all(geyser_dir());
        let jar_size = fs::metadata(geyser_jar_path()).map(|m| m.len()).unwrap_or(0);
        let meta = fs::read_to_string(geyser_meta_path())
            .ok()
            .and_then(|s| serde_json::from_str::<GeyserBuildMeta>(&s).ok());
        InstalledMeta {
            installed: jar_size > 100_000,
            jar_size,
            config_exists: geyser_config_path().exists(),
            has_saved_tokens: saved_tokens_path().exists(),
            xbox_broadcast: self.xbox_status(false),
            meta,
        }
    }

    pub async fn status(&self) -> GeyserStatus {
        let g = self.inner.lock().await;
        GeyserStatus {
            state: g.state.clone(),
            running: g.state == "running" || g.state == "starting",
            started_at: g.started_at,
            active_profile: g.active_profile.clone(),
            players: g.players.values().cloned().collect(),
            pending_auth_code: g.pending_auth.clone(),
            installed_meta: self.installed_meta(),
        }
    }

    pub async fn recent_logs(&self) -> Vec<LogEntry> {
        let g = self.inner.lock().await;
        g.logs.iter().cloned().collect()
    }

    pub async fn emit_status(&self) {
        let st = self.status().await;
        let _ = self.events_tx.send(json!({ "type": "geyserStatus", "payload": st }).to_string());
    }

    pub fn emit_progress(&self, target: &str, phase: &str, percent: u32, detail: &str) {
        let _ = self.events_tx.send(
            json!({
                "type": "downloadProgress",
                "payload": { "target": target, "phase": phase, "percent": percent, "detail": detail }
            })
            .to_string(),
        );
    }

    pub async fn append_log(&self, level: &str, message: &str, source: &str) {
        let clean = strip_ansi(message);
        if clean.trim().is_empty() {
            return;
        }
        let entry = LogEntry {
            source: source.to_string(),
            level: level.to_string(),
            timestamp: Utc::now().to_rfc3339(),
            message: clean.clone(),
        };
        {
            let mut g = self.inner.lock().await;
            g.logs.push_back(entry.clone());
            while g.logs.len() > 400 {
                g.logs.pop_front();
            }
        }
        let _ = self.events_tx.send(json!({ "type": "log", "payload": entry }).to_string());
        self.parse_log_line(&clean).await;
    }

    async fn parse_log_line(&self, line: &str) {
        let mut status_changed = false;
        let mut auth_event: Option<Option<PendingAuthCode>> = None;

        {
            let mut g = self.inner.lock().await;
            if g.state == "starting" && (line.contains("Done (") || line.contains("Started Geyser on")) {
                g.state = "running".to_string();
                g.crash_restarts = 0;
                status_changed = true;
            }

            // Detect Microsoft / Xbox device code using pre-compiled regexes
            if let Some(caps) = re_auth_code().captures(line) {
                if re_auth_hint().is_match(line) {
                    let url = re_auth_url()
                        .captures(line)
                        .and_then(|c| c.get(1))
                        .map(|m| m.as_str().trim_end_matches(&['.', ',', ')'][..]).to_string())
                        .unwrap_or_else(|| "https://www.microsoft.com/link".to_string());
                    let is_xbox = line.to_lowercase().contains("mcxboxbroadcast")
                        || line.to_lowercase().contains("xbox");
                    let auth = PendingAuthCode {
                        code: caps[1].trim().to_string(),
                        url,
                        kind: if is_xbox { "xbox-broadcast".to_string() } else { "java-login".to_string() },
                        detected_at: Utc::now().timestamp_millis(),
                    };
                    g.pending_auth = Some(auth.clone());
                    auth_event = Some(Some(auth));
                    status_changed = true;
                }
            }

            // Detect player joined
            if let Some(caps) = re_player_join().captures(line) {
                let bedrock_name = caps[1].to_string();
                let java_name = caps.get(2).map(|m| m.as_str().to_string()).unwrap_or_else(|| bedrock_name.clone());
                g.players.insert(
                    bedrock_name.clone(),
                    ConnectedPlayer {
                        bedrock_name,
                        java_name,
                        connected_at: Utc::now().timestamp_millis(),
                    },
                );
                g.pending_auth = None;
                auth_event = Some(None);
                status_changed = true;
            }

            // Detect player disconnected
            if let Some(caps) = re_player_leave().captures(line) {
                if g.players.remove(&caps[1]).is_some() {
                    status_changed = true;
                }
            }
        }

        if let Some(ev) = auth_event {
            let _ = self.events_tx.send(json!({ "type": "authCode", "payload": ev }).to_string());
        }
        if status_changed {
            self.emit_status().await;
        }
    }

    pub fn apply_profile_to_config(&self, profile: &ServerProfile, remembered: &[String]) -> Result<(), String> {
        fs::create_dir_all(geyser_dir()).map_err(|e| e.to_string())?;
        let cfg_path = geyser_config_path();

        let mut root: serde_yaml::Mapping = fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|s| serde_yaml::from_str::<serde_yaml::Value>(&s).ok())
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default();

        let transport = if profile.transport == "nethernet" { "nethernet" } else { "both" };
        let webrtc_port = if transport == "both" { profile.webrtc_port } else { 0 };

        // bedrock section (Geyser v12)
        let mut bedrock = root
            .get("bedrock")
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default();
        bedrock.insert("address".into(), "0.0.0.0".into());
        bedrock.insert("port".into(), (profile.bedrock_port as i64).into());
        bedrock.insert("webrtc-port".into(), (webrtc_port as i64).into());
        bedrock.insert("transport".into(), transport.into());
        if !bedrock.contains_key("signaling") {
            let mut sig = serde_yaml::Mapping::new();
            sig.insert("mode".into(), "builtin".into());
            sig.insert("stun-discovery".into(), true.into());
            bedrock.insert("signaling".into(), serde_yaml::Value::Mapping(sig));
        }
        root.insert("bedrock".into(), serde_yaml::Value::Mapping(bedrock));

        // java section (Geyser v12)
        let mut java = root
            .get("java")
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default();
        java.insert("address".into(), profile.java_host.clone().into());
        java.insert("port".into(), (profile.java_port as i64).into());
        java.insert("auth-type".into(), profile.auth_type.clone().into());
        root.insert("java".into(), serde_yaml::Value::Mapping(java));

        // motd section (Geyser v12)
        let mut motd = root
            .get("motd")
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default();
        motd.insert("primary-motd".into(), profile.motd1.clone().into());
        motd.insert("secondary-motd".into(), profile.motd2.clone().into());
        motd.insert("passthrough-motd".into(), false.into());
        motd.insert("max-players".into(), (profile.max_players as i64).into());
        motd.insert("passthrough-player-counts".into(), true.into());
        root.insert("motd".into(), serde_yaml::Value::Mapping(motd));

        // gameplay section
        let mut gameplay = root
            .get("gameplay")
            .and_then(|v| v.as_mapping().cloned())
            .unwrap_or_default();
        gameplay.insert("server-name".into(), profile.server_name.clone().into());
        gameplay.insert("cooldown-type".into(), "crosshair".into());
        gameplay.insert("nether-roof-workaround".into(), profile.above_bedrock_nether.into());
        root.insert("gameplay".into(), serde_yaml::Value::Mapping(gameplay));

        // Remember Microsoft Login (saved-user-logins)
        let logins: Vec<serde_yaml::Value> = if remembered.is_empty() {
            vec!["ThisExampleUsernameShouldBeLongEnoughToNeverBeAnXboxUsername".into()]
        } else {
            remembered.iter().map(|s| serde_yaml::Value::String(s.clone())).collect()
        };
        root.insert("saved-user-logins".into(), serde_yaml::Value::Sequence(logins));
        root.insert("config-version".into(), 12i64.into());

        // Clean legacy v4 keys if present
        root.remove("remote");
        root.remove("max-players");

        let dumped = serde_yaml::to_string(&serde_yaml::Value::Mapping(root)).map_err(|e| e.to_string())?;
        fs::write(&cfg_path, dumped).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn download_geyser(&self) -> Result<InstalledMeta, String> {
        {
            let mut g = self.inner.lock().await;
            if g.downloading {
                return Err("GeyserMC download already in progress.".to_string());
            }
            if g.state != "stopped" {
                return Err("Stop the bridge before updating GeyserMC.".to_string());
            }
            g.downloading = true;
        }

        let res = self.download_geyser_inner().await;
        {
            let mut g = self.inner.lock().await;
            g.downloading = false;
        }
        self.emit_progress("geyser", "done", 100, "");
        self.emit_status().await;
        res
    }

    async fn download_geyser_inner(&self) -> Result<InstalledMeta, String> {
        fs::create_dir_all(geyser_dir()).map_err(|e| e.to_string())?;
        self.emit_progress("geyser", "downloading", 5, "Checking latest GeyserMC build...");

        let info: Value = self
            .http
            .get(GEYSER_API_LATEST)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;

        let version = info["version"].as_str().unwrap_or("latest").to_string();
        let build = info["build"].as_u64().unwrap_or(0);
        let expected_sha = info["downloads"]["standalone"]["sha256"].as_str().map(|s| s.to_string());
        let dl_url = format!(
            "https://download.geysermc.org/v2/projects/geyser/versions/{}/builds/{}/downloads/standalone",
            version, build
        );

        self.append_log("info", &format!("Downloading GeyserMC v{} (build #{})...", version, build), "system").await;
        let resp = self.http.get(&dl_url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("GeyserMC download HTTP {}", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let tmp_path = geyser_dir().join("Geyser-Standalone.jar.tmp");
        let mut file = fs::File::create(&tmp_path).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut received: u64 = 0;
        let mut stream = resp.bytes_stream();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| e.to_string())?;
            hasher.update(&bytes);
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;
            let pct = if total > 0 { ((received * 98) / total).min(98) as u32 } else { 50 };
            self.emit_progress("geyser", "downloading", pct, &format!("Downloading GeyserMC ({:.1} MB)...", received as f64 / 1_048_576.0));
        }
        drop(file);

        let computed = hex::encode(hasher.finalize());
        if let Some(exp) = &expected_sha {
            if !computed.eq_ignore_ascii_case(exp) {
                let _ = fs::remove_file(&tmp_path);
                return Err("SHA-256 verification failed for Geyser-Standalone.jar".to_string());
            }
        }

        if !verify_jar_magic(&tmp_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err("Downloaded Geyser-Standalone.jar failed integrity check.".to_string());
        }

        let final_path = geyser_jar_path();
        atomic_replace(&tmp_path, &final_path)?;

        let meta = GeyserBuildMeta {
            version: version.clone(),
            build,
            sha256: Some(computed),
            downloaded_at: Utc::now().to_rfc3339(),
        };
        let _ = fs::write(geyser_meta_path(), serde_json::to_string_pretty(&meta).unwrap_or_default());
        self.append_log("info", &format!("Installed GeyserMC v{} build #{} (SHA-256 verified).", version, build), "system").await;
        Ok(self.installed_meta())
    }

    pub async fn download_portable_java21(&self) -> Result<(), String> {
        let pdir = portable_java_dir();
        fs::create_dir_all(&pdir).map_err(|e| e.to_string())?;
        let zip_path = pdir.join("temurin21-jre.zip");

        self.emit_progress("java", "downloading", 5, "Downloading Portable Java 21 JRE...");
        let resp = self.http.get(ADOPTIUM_JAVA21_URL).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            self.emit_progress("java", "done", 100, "");
            return Err(format!("Adoptium API HTTP {}", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = fs::File::create(&zip_path).map_err(|e| e.to_string())?;
        let mut received: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;
            let pct = if total > 0 { ((received * 88) / total).min(88) as u32 } else { 45 };
            self.emit_progress("java", "downloading", pct, &format!("Downloading Java 21 ({:.1} MB)...", received as f64 / 1_048_576.0));
        }
        drop(file);

        self.emit_progress("java", "extracting", 92, "Extracting Java 21 JRE...");
        let cmd = format!(
            "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
            zip_path.to_string_lossy().replace('\'', "''"),
            pdir.to_string_lossy().replace('\'', "''")
        );
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&zip_path);
        self.emit_progress("java", "done", 100, "");
        if !status.success() {
            return Err("Failed extracting Portable Java 21 JRE.".to_string());
        }
        Ok(())
    }

    pub async fn enable_xbox_broadcast(&self) -> Result<XboxBroadcastStatus, String> {
        let active = ext_active_path();
        let disabled = ext_disabled_path();
        fs::create_dir_all(geyser_dir().join("extensions")).map_err(|e| e.to_string())?;
        let running = self.inner.lock().await.state != "stopped";

        if fs::metadata(&active).map(|m| m.len() > 100_000).unwrap_or(false) {
            return Ok(self.xbox_status(running));
        }
        if fs::metadata(&disabled).map(|m| m.len() > 100_000).unwrap_or(false) {
            fs::rename(&disabled, &active).map_err(|e| e.to_string())?;
            self.emit_status().await;
            return Ok(self.xbox_status(running));
        }

        self.emit_progress("xbox", "downloading", 5, "Downloading MCXboxBroadcast Extension...");
        let resp = self.http.get(XBOX_DOWNLOAD_URL).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            self.emit_progress("xbox", "done", 100, "");
            return Err(format!("Failed downloading MCXboxBroadcast (HTTP {})", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let tmp = geyser_dir().join("extensions").join("MCXboxBroadcastExtension.jar.tmp");
        let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut received: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            received += bytes.len() as u64;
            let pct = if total > 0 { ((received * 98) / total).min(98) as u32 } else { 50 };
            self.emit_progress("xbox", "downloading", pct, &format!("Downloading Friend Extension ({:.1} MB)...", received as f64 / 1_048_576.0));
        }
        drop(file);
        if !verify_jar_magic(&tmp) {
            let _ = fs::remove_file(&tmp);
            self.emit_progress("xbox", "done", 100, "");
            return Err("Downloaded MCXboxBroadcastExtension.jar failed integrity check.".to_string());
        }
        atomic_replace(&tmp, &active)?;
        self.emit_progress("xbox", "done", 100, "");
        self.emit_status().await;
        Ok(self.xbox_status(running))
    }

    pub async fn disable_xbox_broadcast(&self) -> Result<XboxBroadcastStatus, String> {
        let active = ext_active_path();
        let disabled = ext_disabled_path();
        let running = self.inner.lock().await.state != "stopped";
        if active.exists() {
            fs::create_dir_all(geyser_dir().join("extensions-disabled")).map_err(|e| e.to_string())?;
            let _ = fs::remove_file(&disabled);
            fs::rename(&active, &disabled).map_err(|e| e.to_string())?;
            self.emit_status().await;
        }
        Ok(self.xbox_status(running))
    }

    pub async fn clear_saved_tokens(&self) -> bool {
        if saved_tokens_path().exists() {
            let _ = fs::remove_file(saved_tokens_path());
            self.emit_status().await;
            return true;
        }
        false
    }

    pub async fn dismiss_auth(&self) {
        self.inner.lock().await.pending_auth = None;
        let _ = self.events_tx.send(json!({ "type": "authCode", "payload": null }).to_string());
    }

    pub fn start(
        &self,
        profile: ServerProfile,
        java_path: String,
        remembered: Vec<String>,
    ) -> Pin<Box<dyn Future<Output = Result<GeyserStatus, String>> + Send + '_>> {
        Box::pin(async move {
            self.start_inner(profile, java_path, remembered).await
        })
    }

    async fn start_inner(&self, profile: ServerProfile, java_path: String, remembered: Vec<String>) -> Result<GeyserStatus, String> {
        {
            let g = self.inner.lock().await;
            if g.state != "stopped" {
                return Err(format!("Bridge is already {}.", g.state));
            }
        }
        if !self.installed_meta().installed {
            self.download_geyser().await?;
        }
        self.apply_profile_to_config(&profile, &remembered)?;

        let mut child = Command::new(&java_path)
            .args(["-Xms256M", "-Xmx1024M", "-jar", "Geyser-Standalone.jar", "nogui"])
            .current_dir(geyser_dir())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed launching Java: {}", e))?;

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let pid = child.id();

        {
            let mut g = self.inner.lock().await;
            g.state = "starting".to_string();
            g.started_at = Some(Utc::now().timestamp_millis());
            g.active_profile = Some(profile.clone());
            g.java_path = Some(java_path.clone());
            g.remembered = remembered.clone();
            g.stdin = stdin;
            g.child_pid = pid;
            g.user_stopped = false;
            g.pending_auth = None;
            g.players.clear();
        }
        self.emit_status().await;
        self.append_log("info", &format!("Starting GeyserMC for \"{}\" ({}:{})...", profile.name, profile.java_host, profile.java_port), "system").await;

        if let Some(out) = stdout {
            let mgr = self.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(out).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let lower = line.to_lowercase();
                    let lvl = if lower.contains("error") || lower.contains("severe") {
                        "error"
                    } else if lower.contains("warn") {
                        "warn"
                    } else {
                        "info"
                    };
                    mgr.append_log(lvl, &line, "geyser").await;
                }
            });
        }

        if let Some(err) = stderr {
            let mgr = self.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    mgr.append_log("error", &line, "geyser").await;
                }
            });
        }

        let mgr = self.clone();
        tokio::spawn(async move {
            let exit_code = child.wait().await.ok().and_then(|s| s.code());
            let should_restart: Option<(ServerProfile, String, Vec<String>, u32)> = {
                let mut g = mgr.inner.lock().await;
                let unexpected = !g.user_stopped && exit_code != Some(0);
                g.state = "stopped".to_string();
                g.started_at = None;
                g.stdin = None;
                g.child_pid = None;
                g.pending_auth = None;
                g.players.clear();
                if unexpected && g.crash_restarts < 5 {
                    g.crash_restarts += 1;
                    let attempt = g.crash_restarts;
                    match (g.active_profile.clone(), g.java_path.clone()) {
                        (Some(p), Some(j)) => Some((p, j, g.remembered.clone(), attempt)),
                        _ => None,
                    }
                } else {
                    g.crash_restarts = 0;
                    None
                }
            };
            mgr.emit_status().await;
            mgr.append_log("info", &format!("GeyserMC stopped (exit code: {:?}).", exit_code), "system").await;

            if let Some((prof, jp, rem, attempt)) = should_restart {
                let delay = (2500 * attempt as u64).min(10000);
                mgr.append_log("warn", &format!("Watchdog: Auto-restarting bridge in {:.1}s (attempt {}/5)...", delay as f64 / 1000.0, attempt), "system").await;
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                let still_ok = {
                    let g = mgr.inner.lock().await;
                    g.state == "stopped" && !g.user_stopped
                };
                if still_ok {
                    let _ = mgr.start(prof, jp, rem).await;
                }
            }
        });

        Ok(self.status().await)
    }

    pub async fn stop(&self) -> GeyserStatus {
        let mut already_stopped = false;
        let (stdin_opt, pid_opt) = {
            let mut g = self.inner.lock().await;
            g.user_stopped = true;
            g.crash_restarts = 0;
            g.pending_auth = None;
            if g.state == "stopped" {
                already_stopped = true;
                (None, None)
            } else {
                g.state = "stopping".to_string();
                (g.stdin.take(), g.child_pid)
            }
        };
        if already_stopped {
            return self.status().await;
        }
        self.emit_status().await;

        if let Some(mut stdin) = stdin_opt {
            let _ = stdin.write_all(b"geyser stop\n").await;
            let _ = stdin.flush().await;
        }

        // Wait up to 5s for graceful stop, then force-terminate by PID
        for _ in 0..25 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let is_stopped = { self.inner.lock().await.state == "stopped" };
            if is_stopped {
                return self.status().await;
            }
        }
        if let Some(pid) = pid_opt {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F", "/T"])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .await;
        }
        {
            let mut g = self.inner.lock().await;
            g.state = "stopped".to_string();
            g.started_at = None;
            g.child_pid = None;
            g.players.clear();
        }
        self.emit_status().await;
        self.status().await
    }
}
