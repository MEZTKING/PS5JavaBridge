use rand::Rng;
use serde::Serialize;
use serde_json::Value;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};

pub const RAKNET_MAGIC: [u8; 16] = [
    0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe,
    0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaPlayersInfo {
    pub online: i64,
    pub max: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaPingResult {
    pub online: bool,
    pub host: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub players: Option<JavaPlayersInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BedrockPingResult {
    pub online: bool,
    pub host: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd1: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motd2: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub players_online: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub players_max: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn encode_varint(mut v: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(5);
    loop {
        if (v & !0x7f) == 0 {
            out.push(v as u8);
            break;
        }
        out.push(((v & 0x7f) | 0x80) as u8);
        v >>= 7;
    }
    out
}

async fn read_varint<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<u32, String> {
    let mut num_read = 0u32;
    let mut result = 0u32;
    loop {
        let mut b = [0u8; 1];
        r.read_exact(&mut b).await.map_err(|e| e.to_string())?;
        result |= ((b[0] & 0x7f) as u32) << (7 * num_read);
        num_read += 1;
        if num_read > 5 {
            return Err("VarInt too big".to_string());
        }
        if (b[0] & 0x80) == 0 {
            return Ok(result);
        }
    }
}

fn build_packet(id: u32, payload: &[u8]) -> Vec<u8> {
    let mut body = encode_varint(id);
    body.extend_from_slice(payload);
    let mut full = encode_varint(body.len() as u32);
    full.extend_from_slice(&body);
    full
}

fn flatten_chat(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            let mut out = map
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(Value::Array(extra)) = map.get("extra") {
                for child in extra {
                    out.push_str(&flatten_chat(child));
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn strip_mc_codes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\u{00a7}' {
            let _ = chars.next();
        } else {
            out.push(c);
        }
    }
    out.trim().to_string()
}

pub async fn ping_java_server(host: &str, port: u16, timeout_ms: u64) -> JavaPingResult {
    let clean_host = host.trim().to_string();
    let fail = |msg: String| JavaPingResult {
        online: false,
        host: clean_host.clone(),
        port,
        latency_ms: None,
        version: None,
        players: None,
        motd: None,
        favicon: None,
        error: Some(msg),
    };

    if clean_host.is_empty() {
        return fail("Server host is required".to_string());
    }

    let addr = format!("{}:{}", clean_host, port);
    let fut = async {
        let mut stream = TcpStream::connect(&addr).await.map_err(|e| e.to_string())?;

        let mut hs = encode_varint(767);
        let host_bytes = clean_host.as_bytes();
        hs.extend_from_slice(&encode_varint(host_bytes.len() as u32));
        hs.extend_from_slice(host_bytes);
        hs.extend_from_slice(&port.to_be_bytes());
        hs.extend_from_slice(&encode_varint(1));

        let mut req = build_packet(0x00, &hs);
        req.extend_from_slice(&build_packet(0x00, &[]));
        let started = Instant::now();
        stream.write_all(&req).await.map_err(|e| e.to_string())?;

        let _pkt_len = read_varint(&mut stream).await?;
        let pkt_id = read_varint(&mut stream).await?;
        if pkt_id != 0x00 {
            return Err("Unexpected status packet id".to_string());
        }
        let json_len = read_varint(&mut stream).await? as usize;
        if json_len > 2_000_000 {
            return Err("Status JSON too large".to_string());
        }
        let mut json_buf = vec![0u8; json_len];
        stream.read_exact(&mut json_buf).await.map_err(|e| e.to_string())?;
        let status: Value = serde_json::from_slice(&json_buf).map_err(|e| e.to_string())?;

        // Send Ping packet for accurate RTT
        let ping_start = Instant::now();
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        let _ = stream.write_all(&build_packet(0x01, &now_ms.to_be_bytes())).await;
        let latency = match tokio::time::timeout(Duration::from_millis(1200), read_varint(&mut stream)).await {
            Ok(Ok(_)) => ping_start.elapsed().as_millis().max(1) as u64,
            _ => started.elapsed().as_millis().max(1) as u64,
        };

        let version = status
            .pointer("/version/name")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .to_string();
        let online_p = status.pointer("/players/online").and_then(|v| v.as_i64()).unwrap_or(0);
        let max_p = status.pointer("/players/max").and_then(|v| v.as_i64()).unwrap_or(0);
        let motd = status
            .get("description")
            .map(|d| strip_mc_codes(&flatten_chat(d)))
            .unwrap_or_default();
        let favicon = status
            .get("favicon")
            .and_then(|v| v.as_str())
            .filter(|s| s.starts_with("data:image/") && s.len() <= 200_000)
            .map(|s| s.to_string());

        Ok::<JavaPingResult, String>(JavaPingResult {
            online: true,
            host: clean_host.clone(),
            port,
            latency_ms: Some(latency),
            version: Some(version),
            players: Some(JavaPlayersInfo { online: online_p, max: max_p }),
            motd: Some(motd),
            favicon,
            error: None,
        })
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => fail(e),
        Err(_) => fail(format!("Timed out after {}ms", timeout_ms)),
    }
}

pub async fn ping_bedrock_server(host: &str, port: u16, timeout_ms: u64) -> BedrockPingResult {
    let clean_host = if host.trim().is_empty() { "127.0.0.1".to_string() } else { host.trim().to_string() };
    let fail = |msg: String| BedrockPingResult {
        online: false,
        host: clean_host.clone(),
        port,
        latency_ms: None,
        motd1: None,
        motd2: None,
        version: None,
        protocol: None,
        players_online: None,
        players_max: None,
        error: Some(msg),
    };

    let fut = async {
        let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
        let mut pkt = Vec::with_capacity(33);
        pkt.push(0x01); // ID_UNCONNECTED_PING
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        pkt.extend_from_slice(&now_ms.to_be_bytes());
        pkt.extend_from_slice(&RAKNET_MAGIC);
        let guid: u64 = rand::thread_rng().gen();
        pkt.extend_from_slice(&guid.to_be_bytes());

        let sent = Instant::now();
        sock.send_to(&pkt, format!("{}:{}", clean_host, port))
            .await
            .map_err(|e| e.to_string())?;

        let mut buf = [0u8; 2048];
        let (len, _) = sock.recv_from(&mut buf).await.map_err(|e| e.to_string())?;
        if len < 35 || buf[0] != 0x1c || buf[17..33] != RAKNET_MAGIC {
            return Err("Invalid RakNet Pong response".to_string());
        }
        let str_len = u16::from_be_bytes([buf[33], buf[34]]) as usize;
        let end = (35 + str_len).min(len);
        let info = String::from_utf8_lossy(&buf[35..end]);
        let parts: Vec<&str> = info.split(';').collect();

        Ok::<BedrockPingResult, String>(BedrockPingResult {
            online: true,
            host: clean_host.clone(),
            port,
            latency_ms: Some(sent.elapsed().as_millis().max(1) as u64),
            motd1: parts.get(1).map(|s| strip_mc_codes(s)),
            protocol: parts.get(2).and_then(|s| s.parse().ok()),
            version: parts.get(3).map(|s| s.to_string()),
            players_online: parts.get(4).and_then(|s| s.parse().ok()),
            players_max: parts.get(5).and_then(|s| s.parse().ok()),
            motd2: parts.get(7).map(|s| strip_mc_codes(s)),
            error: None,
        })
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(Ok(res)) => res,
        Ok(Err(e)) => fail(e),
        Err(_) => fail(format!("No RakNet Pong from {}:{} within {}ms", clean_host, port, timeout_ms)),
    }
}
