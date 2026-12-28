use crate::pingers::RAKNET_MAGIC;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{lookup_host, UdpSocket};
use tokio::sync::{broadcast, watch, Mutex};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfig {
    pub remote_host: String,
    #[serde(default = "default_port")]
    pub remote_port: u16,
    #[serde(default = "default_port")]
    pub local_port: u16,
}

fn default_port() -> u16 { 19132 }

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStats {
    pub lan_pings_received: u64,
    pub packets_to_remote: u64,
    pub packets_to_client: u64,
    pub bytes_relayed: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub running: bool,
    pub config: Option<RelayConfig>,
    pub stats: RelayStats,
}

struct RelayInner {
    running: bool,
    config: Option<RelayConfig>,
    stats: RelayStats,
    stop_tx: Option<watch::Sender<bool>>,
}

#[derive(Clone)]
pub struct LanRelay {
    inner: Arc<Mutex<RelayInner>>,
    events_tx: broadcast::Sender<String>,
}

fn rewrite_pong(msg: &[u8], local_port: u16) -> Vec<u8> {
    if msg.len() < 35 || msg[0] != 0x1c || msg[17..33] != RAKNET_MAGIC {
        return msg.to_vec();
    }
    let str_len = u16::from_be_bytes([msg[33], msg[34]]) as usize;
    if 35 + str_len > msg.len() {
        return msg.to_vec();
    }
    let raw = String::from_utf8_lossy(&msg[35..35 + str_len]);
    let mut parts: Vec<String> = raw.split(';').map(|s| s.to_string()).collect();
    if parts.len() < 11 {
        return msg.to_vec();
    }
    parts[10] = local_port.to_string();
    if parts.len() > 11 {
        parts[11] = local_port.saturating_add(1).to_string();
    }
    let new_info = parts.join(";");
    let info_bytes = new_info.as_bytes();
    let mut out = Vec::with_capacity(35 + info_bytes.len());
    out.extend_from_slice(&msg[..33]);
    out.extend_from_slice(&(info_bytes.len() as u16).to_be_bytes());
    out.extend_from_slice(info_bytes);
    out
}

impl LanRelay {
    pub fn new(events_tx: broadcast::Sender<String>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(RelayInner {
                running: false,
                config: None,
                stats: RelayStats::default(),
                stop_tx: None,
            })),
            events_tx,
        }
    }

    pub async fn status(&self) -> RelayStatus {
        let g = self.inner.lock().await;
        RelayStatus {
            running: g.running,
            config: g.config.clone(),
            stats: g.stats.clone(),
        }
    }

    async fn emit_status(&self) {
        let st = self.status().await;
        let _ = self.events_tx.send(json!({ "type": "relayStatus", "payload": st }).to_string());
    }

    pub async fn start(&self, cfg: RelayConfig) -> Result<RelayStatus, String> {
        let host = cfg.remote_host.trim().to_string();
        if host.is_empty() {
            return Err("Remote Geyser/Bedrock server IP is required.".to_string());
        }

        self.stop().await;

        let remote_addr: SocketAddr = lookup_host(format!("{}:{}", host, cfg.remote_port))
            .await
            .map_err(|e| format!("Could not resolve {}: {}", host, e))?
            .find(|a| a.is_ipv4())
            .ok_or_else(|| format!("No IPv4 address found for {}", host))?;

        let local_sock = UdpSocket::bind(format!("0.0.0.0:{}", cfg.local_port))
            .await
            .map_err(|e| format!("Could not bind UDP {}: {} (Stop local Bridge first if using port 19132)", cfg.local_port, e))?;
        let _ = local_sock.set_broadcast(true);
        let local_sock = Arc::new(local_sock);

        let (stop_tx, mut stop_rx) = watch::channel(false);
        {
            let mut g = self.inner.lock().await;
            g.running = true;
            g.config = Some(cfg.clone());
            g.stats = RelayStats::default();
            g.stop_tx = Some(stop_tx);
        }

        let inner_ref = self.inner.clone();
        let events_tx = self.events_tx.clone();
        let local_port = cfg.local_port;

        tokio::spawn(async move {
            let sessions: Arc<Mutex<HashMap<SocketAddr, (Arc<UdpSocket>, Instant)>>> =
                Arc::new(Mutex::new(HashMap::new()));
            let mut buf = [0u8; 4096];

            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    res = local_sock.recv_from(&mut buf) => {
                        let Ok((len, client_addr)) = res else { continue };
                        let data = &buf[..len];
                        let is_ping = len > 0 && (data[0] == 0x01 || data[0] == 0x02);

                        {
                            let mut g = inner_ref.lock().await;
                            if is_ping { g.stats.lan_pings_received += 1; }
                            g.stats.packets_to_remote += 1;
                            g.stats.bytes_relayed += len as u64;
                        }

                        let upstream_sock = {
                            let mut map = sessions.lock().await;
                            // Prune idle sessions > 60s
                            map.retain(|_, (_, last)| last.elapsed() < Duration::from_secs(60));
                            if let Some((s, last)) = map.get_mut(&client_addr) {
                                *last = Instant::now();
                                s.clone()
                            } else {
                                let Ok(new_s) = UdpSocket::bind("0.0.0.0:0").await else { continue };
                                let new_s = Arc::new(new_s);
                                map.insert(client_addr, (new_s.clone(), Instant::now()));

                                // Spawn reader for upstream -> PS5 client
                                let up_read = new_s.clone();
                                let local_send = local_sock.clone();
                                let inner_up = inner_ref.clone();
                                let mut up_stop = stop_rx.clone();
                                tokio::spawn(async move {
                                    let mut rbuf = [0u8; 4096];
                                    loop {
                                        tokio::select! {
                                            _ = up_stop.changed() => { if *up_stop.borrow() { break; } }
                                            r = tokio::time::timeout(Duration::from_secs(65), up_read.recv_from(&mut rbuf)) => {
                                                let Ok(Ok((rlen, _))) = r else { break };
                                                let outgoing = if rlen > 0 && rbuf[0] == 0x1c {
                                                    rewrite_pong(&rbuf[..rlen], local_port)
                                                } else {
                                                    rbuf[..rlen].to_vec()
                                                };
                                                {
                                                    let mut g = inner_up.lock().await;
                                                    g.stats.packets_to_client += 1;
                                                    g.stats.bytes_relayed += outgoing.len() as u64;
                                                }
                                                let _ = local_send.send_to(&outgoing, client_addr).await;
                                            }
                                        }
                                    }
                                });
                                new_s
                            }
                        };

                        let _ = upstream_sock.send_to(data, remote_addr).await;
                    }
                }
            }

            let mut g = inner_ref.lock().await;
            g.running = false;
            g.stop_tx = None;
            let st = RelayStatus {
                running: false,
                config: g.config.clone(),
                stats: g.stats.clone(),
            };
            let _ = events_tx.send(json!({ "type": "relayStatus", "payload": st }).to_string());
        });

        self.emit_status().await;
        Ok(self.status().await)
    }

    pub async fn stop(&self) -> RelayStatus {
        let tx = {
            let mut g = self.inner.lock().await;
            g.running = false;
            g.stop_tx.take()
        };
        if let Some(t) = tx {
            let _ = t.send(true);
        }
        self.emit_status().await;
        self.status().await
    }
}
