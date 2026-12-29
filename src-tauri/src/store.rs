use crate::paths::data_dir;
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub java_host: String,
    pub java_port: u16,
    pub auth_type: String,
    #[serde(default = "default_bedrock_port")]
    pub bedrock_port: u16,
    #[serde(default = "default_webrtc_port")]
    pub webrtc_port: u16,
    #[serde(default = "default_transport")]
    pub transport: String,
    #[serde(default = "default_motd1")]
    pub motd1: String,
    #[serde(default = "default_motd2")]
    pub motd2: String,
    #[serde(default = "default_motd1")]
    pub server_name: String,
    #[serde(default = "default_max_players")]
    pub max_players: u32,
    #[serde(default)]
    pub above_bedrock_nether: bool,
    #[serde(default = "default_cooldown")]
    pub show_cooldown: String,
    #[serde(default)]
    pub xbox_achievements: bool,
    #[serde(default)]
    pub notes: String,
}

fn default_bedrock_port() -> u16 { 19132 }
fn default_webrtc_port() -> u16 { 19133 }
fn default_transport() -> String { "both".to_string() }
fn default_motd1() -> String { "Jamptor Connect".to_string() }
fn default_motd2() -> String { "Jamptor Connect Crossplay".to_string() }
fn default_max_players() -> u32 { 20 }
fn default_cooldown() -> String { "crosshair".to_string() }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub java_host: Option<String>,
    pub java_port: Option<u16>,
    pub auth_type: Option<String>,
    pub bedrock_port: Option<u16>,
    pub webrtc_port: Option<u16>,
    pub transport: Option<String>,
    pub motd1: Option<String>,
    pub motd2: Option<String>,
    pub server_name: Option<String>,
    pub max_players: Option<u32>,
    pub above_bedrock_nether: Option<bool>,
    pub show_cooldown: Option<String>,
    pub xbox_achievements: Option<bool>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    pub active_profile_id: String,
    #[serde(default = "default_java_path")]
    pub selected_java_path: String,
    #[serde(default)]
    pub remembered_gamertags: Vec<String>,
    #[serde(default)]
    pub last_relay_host: String,
    #[serde(default = "default_bedrock_port")]
    pub last_relay_port: u16,
    pub profiles: Vec<ServerProfile>,
}

fn default_java_path() -> String { "auto".to_string() }

impl Default for StoreData {
    fn default() -> Self {
        Self {
            active_profile_id: "local-java".to_string(),
            selected_java_path: "auto".to_string(),
            remembered_gamertags: vec![],
            last_relay_host: String::new(),
            last_relay_port: 19132,
            profiles: vec![
                ServerProfile {
                    id: "local-java".to_string(),
                    name: "Local Java Server (This PC)".to_string(),
                    java_host: "127.0.0.1".to_string(),
                    java_port: 25565,
                    auth_type: "online".to_string(),
                    bedrock_port: 19132,
                    webrtc_port: 19133,
                    transport: "both".to_string(),
                    motd1: "Jamptor Connect".to_string(),
                    motd2: "Local Java Edition World".to_string(),
                    server_name: "Jamptor Connect".to_string(),
                    max_players: 20,
                    above_bedrock_nether: true,
                    show_cooldown: "crosshair".to_string(),
                    xbox_achievements: false,
                    notes: "Java server running on this PC.".to_string(),
                },
                ServerProfile {
                    id: "remote-smp".to_string(),
                    name: "Friend / PebbleHost Java SMP".to_string(),
                    java_host: "play.example.com".to_string(),
                    java_port: 25565,
                    auth_type: "online".to_string(),
                    bedrock_port: 19132,
                    webrtc_port: 19133,
                    transport: "both".to_string(),
                    motd1: "Java SMP via Jamptor Connect".to_string(),
                    motd2: "Jamptor Connect Crossplay".to_string(),
                    server_name: "Jamptor Connect".to_string(),
                    max_players: 50,
                    above_bedrock_nether: false,
                    show_cooldown: "crosshair".to_string(),
                    xbox_achievements: false,
                    notes: "Edit this with your Java server IP and port.".to_string(),
                },
            ],
        }
    }
}

fn store_path() -> PathBuf {
    data_dir().join("profiles.json")
}

pub fn load_store() -> StoreData {
    let p = store_path();
    if let Ok(raw) = fs::read_to_string(&p) {
        if let Ok(mut parsed) = serde_json::from_str::<StoreData>(&raw) {
            if parsed.profiles.is_empty() {
                parsed.profiles = StoreData::default().profiles;
            }
            if !parsed.profiles.iter().any(|x| x.id == parsed.active_profile_id) {
                parsed.active_profile_id = parsed.profiles[0].id.clone();
            }
            return parsed;
        }
    }
    let def = StoreData::default();
    save_store(&def);
    def
}

pub fn save_store(store: &StoreData) {
    let _ = fs::create_dir_all(data_dir());
    if let Ok(json) = serde_json::to_string_pretty(store) {
        let _ = fs::write(store_path(), json);
    }
}

pub fn get_active_profile(store: &StoreData) -> ServerProfile {
    store
        .profiles
        .iter()
        .find(|p| p.id == store.active_profile_id)
        .cloned()
        .unwrap_or_else(|| store.profiles[0].clone())
}

pub fn upsert_profile(input: ProfileInput) -> (StoreData, ServerProfile) {
    let mut store = load_store();
    let id = input
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            let n: u32 = rand::thread_rng().gen();
            format!("srv-{:08x}", n)
        });

    let name = input
        .name
        .unwrap_or_else(|| "Java Server".to_string())
        .trim()
        .chars()
        .take(64)
        .collect::<String>();
    let name = if name.is_empty() { "Java Server".to_string() } else { name };

    let java_host: String = input
        .java_host
        .unwrap_or_else(|| "127.0.0.1".to_string())
        .trim()
        .chars()
        .filter(|c| !c.is_control() && *c != ' ')
        .take(253)
        .collect();
    let java_host = if java_host.is_empty() { "127.0.0.1".to_string() } else { java_host };
    let java_port = input.java_port.unwrap_or(25565).max(1);
    let auth_type = match input.auth_type.as_deref() {
        Some("offline") => "offline".to_string(),
        Some("floodgate") => "floodgate".to_string(),
        _ => "online".to_string(),
    };
    let bedrock_port = input.bedrock_port.unwrap_or(19132).clamp(1024, 65534);
    let webrtc_port = input
        .webrtc_port
        .unwrap_or(bedrock_port.saturating_add(1))
        .clamp(1024, 65535);

    let clean = ServerProfile {
        id: id.clone(),
        name: name.clone(),
        java_host,
        java_port,
        auth_type,
        bedrock_port,
        webrtc_port,
        transport: input.transport.unwrap_or_else(|| "both".to_string()),
        motd1: input.motd1.unwrap_or_else(|| name.clone()).chars().filter(|c| !c.is_control()).take(64).collect(),
        motd2: input
            .motd2
            .unwrap_or_else(|| "Jamptor Connect Crossplay".to_string())
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect(),
        server_name: input.server_name.unwrap_or(name).chars().filter(|c| !c.is_control()).take(64).collect(),
        max_players: input.max_players.unwrap_or(20).clamp(1, 1000),
        above_bedrock_nether: input.above_bedrock_nether.unwrap_or(false),
        show_cooldown: input.show_cooldown.unwrap_or_else(|| "crosshair".to_string()),
        xbox_achievements: input.xbox_achievements.unwrap_or(false),
        notes: input.notes.unwrap_or_default().chars().take(300).collect(),
    };

    if let Some(pos) = store.profiles.iter().position(|p| p.id == id) {
        store.profiles[pos] = clean.clone();
    } else {
        store.profiles.push(clean.clone());
    }
    save_store(&store);
    (store, clean)
}

pub fn set_active_profile(id: &str) -> Result<(StoreData, ServerProfile), String> {
    let mut store = load_store();
    let found = store
        .profiles
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| "Server profile not found".to_string())?;
    store.active_profile_id = id.to_string();
    save_store(&store);
    Ok((store, found))
}

pub fn delete_profile(id: &str) -> Result<StoreData, String> {
    let mut store = load_store();
    if store.profiles.len() <= 1 {
        return Err("Cannot delete the last remaining server.".to_string());
    }
    store.profiles.retain(|p| p.id != id);
    if store.active_profile_id == id {
        store.active_profile_id = store.profiles[0].id.clone();
    }
    save_store(&store);
    Ok(store)
}

pub fn set_remembered_gamertags(gamertags: Vec<String>) -> StoreData {
    let mut store = load_store();
    let mut seen = HashSet::new();
    let mut clean = Vec::new();
    for raw in gamertags {
        let tag: String = raw.trim().chars().take(32).collect();
        if tag.is_empty() {
            continue;
        }
        if seen.insert(tag.to_lowercase()) {
            clean.push(tag);
        }
        if clean.len() >= 20 {
            break;
        }
    }
    store.remembered_gamertags = clean;
    save_store(&store);
    store
}

pub fn set_last_relay(host: &str, port: u16) -> StoreData {
    let mut store = load_store();
    store.last_relay_host = host
        .trim()
        .chars()
        .filter(|c| !c.is_control() && *c != ' ')
        .take(253)
        .collect();
    store.last_relay_port = port.max(1);
    save_store(&store);
    store
}
