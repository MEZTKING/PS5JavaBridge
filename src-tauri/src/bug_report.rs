use crate::geyser::GeyserStatus;
use crate::java_detector::JavaDetectionResult;
use crate::lan_relay::RelayStatus;
use crate::network::FirewallStatus;
use crate::packs::PackRecord;
use crate::updater::CURRENT_VERSION;
use chrono::Utc;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

include!(concat!(env!("OUT_DIR"), "/webhook_cfg.rs"));

#[derive(Clone)]
pub struct BugReporter {
    last_sent: Arc<Mutex<Option<Instant>>>,
    http: reqwest::Client,
}

fn decode_webhook_url() -> Option<String> {
    if WEBHOOK_MASKED.is_empty() || WEBHOOK_KEY.is_empty() {
        return None;
    }
    let bytes: Vec<u8> = WEBHOOK_MASKED
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ WEBHOOK_KEY[i % WEBHOOK_KEY.len()])
        .collect();
    let s = String::from_utf8(bytes).ok()?;
    if s.starts_with("https://discord.com/api/webhooks/") {
        Some(s)
    } else {
        None
    }
}

fn sanitize_logs_for_report(lines: &[String]) -> String {
    let tail: Vec<String> = lines
        .iter()
        .rev()
        .take(25)
        .rev()
        .map(|l| {
            // Redact any Microsoft device codes or tokens from logs before sending
            if l.to_lowercase().contains("enter the code") || l.to_lowercase().contains("token") {
                "[redacted auth log line]".to_string()
            } else {
                l.chars().take(180).collect()
            }
        })
        .collect();
    let joined = tail.join("\n");
    if joined.len() > 1400 {
        joined.chars().skip(joined.len() - 1400).collect()
    } else {
        joined
    }
}

impl BugReporter {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .user_agent("JamptorConnect-BugReport/2.5")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            last_sent: Arc::new(Mutex::new(None)),
            http,
        }
    }

    pub fn is_configured(&self) -> bool {
        decode_webhook_url().is_some()
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn send_report(
        &self,
        summary: &str,
        details: &str,
        include_diagnostics: bool,
        geyser: &GeyserStatus,
        relay: &RelayStatus,
        java: &JavaDetectionResult,
        firewall: &FirewallStatus,
        packs: &[PackRecord],
        recent_logs: &[String],
    ) -> Result<(), String> {
        let webhook = decode_webhook_url()
            .ok_or_else(|| "Bug reporting is not enabled in this build.".to_string())?;

        let clean_summary: String = summary.trim().chars().take(150).collect();
        let clean_details: String = details.trim().chars().take(1200).collect();
        if clean_summary.is_empty() && clean_details.is_empty() {
            return Err("Please describe what went wrong before sending.".to_string());
        }

        // Rate limit: max 1 report every 30 seconds
        {
            let mut guard = self.last_sent.lock().await;
            if let Some(prev) = *guard {
                if prev.elapsed() < Duration::from_secs(30) {
                    let wait = 30 - prev.elapsed().as_secs();
                    return Err(format!("Please wait {}s before sending another bug report.", wait));
                }
            }
            *guard = Some(Instant::now());
        }

        let mut fields = vec![
            json!({ "name": "App Version", "value": format!("v{}", CURRENT_VERSION), "inline": true }),
            json!({ "name": "OS", "value": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH), "inline": true }),
        ];

        if include_diagnostics {
            let java_str = java
                .recommended
                .as_ref()
                .map(|j| format!("Java {} ({})", j.major, j.version))
                .unwrap_or_else(|| "No Java 21+".to_string());
            let geyser_ver = geyser
                .installed_meta
                .meta
                .as_ref()
                .map(|m| format!("v{} #{}", m.version, m.build))
                .unwrap_or_else(|| if geyser.installed_meta.installed { "Installed".to_string() } else { "Not installed".to_string() });
            let fw_str = match firewall.has_rule {
                Some(true) => "Allowed".to_string(),
                Some(false) => "No rule found".to_string(),
                None => "Unknown".to_string(),
            };
            let xbox_str = if geyser.installed_meta.xbox_broadcast.enabled { "Enabled" } else { "Disabled" };

            fields.push(json!({ "name": "Java Runtime", "value": java_str, "inline": true }));
            fields.push(json!({ "name": "Bridge State", "value": format!("{} ({})", geyser.state, geyser_ver), "inline": true }));
            fields.push(json!({ "name": "LAN Relay", "value": if relay.running { "Running" } else { "Off" }, "inline": true }));
            fields.push(json!({ "name": "Firewall / Packs / Friend", "value": format!("FW: {} | Packs: {} | Xbox: {}", fw_str, packs.len(), xbox_str), "inline": false }));
        }

        let mut desc = if !clean_details.is_empty() {
            clean_details
        } else {
            clean_summary.clone()
        };

        if include_diagnostics && !recent_logs.is_empty() {
            let log_block = sanitize_logs_for_report(recent_logs);
            if !log_block.is_empty() {
                desc.push_str(&format!("\n\n**Recent Activity Logs:**\n```text\n{}\n```", log_block));
            }
        }

        let payload = json!({
            "username": "Jamptor Connect Bug Reporter",
            "embeds": [{
                "title": format!("🐛 {}", if clean_summary.is_empty() { "Bug Report".to_string() } else { clean_summary }),
                "description": desc.chars().take(3900).collect::<String>(),
                "color": 16098851,
                "fields": fields,
                "timestamp": Utc::now().to_rfc3339()
            }]
        });

        let resp = self
            .http
            .post(&webhook)
            .json(&payload)
            .send()
            .await
            .map_err(|_| "Could not reach bug report server. Check your internet connection.".to_string())?;

        if !resp.status().is_success() {
            return Err(format!("Bug report could not be delivered (HTTP {}).", resp.status()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_roundtrip_decodes_cleanly() {
        let url = decode_webhook_url();
        assert!(url.is_some());
        assert!(url.unwrap().starts_with("https://discord.com/api/webhooks/"));
    }
}
