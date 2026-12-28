use serde::Serialize;
use std::net::IpAddr;
use tokio::process::Command;

const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetInterfaceInfo {
    pub name: String,
    pub address: String,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub primary_ip: String,
    pub primary_interface: Option<String>,
    pub interfaces: Vec<NetInterfaceInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirewallStatus {
    pub supported: bool,
    pub has_rule: Option<bool>,
    pub matched_rules: Vec<String>,
    pub command: String,
}

fn score_interface(name: &str, addr: &str) -> i32 {
    let lower = name.to_lowercase();
    let mut score = 50;
    if lower.contains("wi-fi") || lower.contains("wifi") || lower.contains("wlan") {
        score += 30;
    }
    if lower.contains("ethernet") || lower.contains("eth") {
        score += 35;
    }
    for bad in [
        "vethernet", "virtual", "vmware", "vbox", "hyper-v",
        "tailscale", "zerotier", "wsl", "docker", "loopback", "hamachi",
    ] {
        if lower.contains(bad) {
            score -= 40;
        }
    }
    if addr.starts_with("192.168.") {
        score += 20;
    } else if addr.starts_with("10.") {
        score += 10;
    } else if addr.starts_with("172.") {
        score += 5;
    }
    score
}

pub fn get_local_network_info() -> NetworkInfo {
    let mut interfaces = Vec::new();
    if let Ok(list) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in list {
            if let IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !v4.is_link_local() {
                    let addr = v4.to_string();
                    let score = score_interface(&name, &addr);
                    interfaces.push(NetInterfaceInfo { name, address: addr, score });
                }
            }
        }
    }
    interfaces.sort_by(|a, b| b.score.cmp(&a.score));
    let primary = interfaces.first();
    let fallback_ip = local_ip_address::local_ip()
        .ok()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string());

    NetworkInfo {
        primary_ip: primary.map(|p| p.address.clone()).unwrap_or(fallback_ip),
        primary_interface: primary.map(|p| p.name.clone()),
        interfaces,
    }
}

pub fn get_firewall_command(port: u16) -> String {
    let p = port.clamp(1024, 65534);
    let p2 = p + 1;
    format!(
        "New-NetFirewallRule -DisplayName \"Jamptor Connect Bedrock UDP\" -Direction Inbound -Protocol UDP -LocalPort {},{} -Action Allow; New-NetFirewallRule -DisplayName \"Jamptor Connect NetherNet TCP\" -Direction Inbound -Protocol TCP -LocalPort {} -Action Allow",
        p, p2, p
    )
}

pub async fn check_windows_firewall(port: u16) -> FirewallStatus {
    let cmd_str = get_firewall_command(port);
    let ps_script = format!(
        "$rules = Get-NetFirewallPortFilter -Protocol UDP -ErrorAction SilentlyContinue | \
         Where-Object {{ $_.LocalPort -eq '{}' -or $_.LocalPort -eq 'Any' }} | \
         Get-NetFirewallRule -ErrorAction SilentlyContinue | \
         Where-Object {{ $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and ($_.DisplayName -like '*Jamptor*' -or $_.DisplayName -like '*Geyser*' -or $_.DisplayName -like '*PS5JavaBridge*' -or $_.DisplayName -like '*Bedrock*' -or $_.DisplayName -like '*Minecraft*' -or $_.DisplayName -like '*Java*') }} | \
         Select-Object -First 5 -ExpandProperty DisplayName; \
         if ($rules) {{ $rules -join '|' }} else {{ '' }}",
        port
    );

    let out = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps_script])
            .creation_flags(CREATE_NO_WINDOW)
            .output(),
    )
    .await;

    match out {
        Ok(Ok(o)) if o.status.success() => {
            let stdout = String::from_utf8_lossy(&o.stdout);
            let matched: Vec<String> = stdout
                .trim()
                .split('|')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            FirewallStatus {
                supported: true,
                has_rule: Some(!matched.is_empty()),
                matched_rules: matched,
                command: cmd_str,
            }
        }
        _ => FirewallStatus {
            supported: true,
            has_rule: None,
            matched_rules: vec![],
            command: cmd_str,
        },
    }
}

pub async fn apply_windows_firewall_elevated(port: u16) -> Result<(), String> {
    let inner = get_firewall_command(port).replace('\'', "''");
    let ps = format!(
        "Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command','{}'",
        inner
    );
    let status = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .await
        .map_err(|e| format!("Failed launching firewall prompt: {}", e))?;

    if !status.success() {
        return Err("Firewall prompt was cancelled or failed. You can still copy and run the command manually.".to_string());
    }
    Ok(())
}
