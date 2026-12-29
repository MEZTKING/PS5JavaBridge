use crate::bug_report::BugReporter;
use crate::geyser::GeyserManager;
use crate::java_detector::{detect_java_runtimes, JavaDetectionResult};
use crate::lan_relay::{LanRelay, RelayConfig};
use crate::network::{
    apply_windows_firewall_elevated, check_windows_firewall, get_firewall_command,
    get_local_network_info, FirewallStatus,
};
use crate::packs::{
    import_pack_bytes, import_pack_from_url, install_geyser_optional_pack, load_pack_records,
    remove_pack,
};
use crate::pingers::{ping_bedrock_server, ping_java_server};
use crate::store::{
    delete_profile, get_active_profile, load_store, set_active_profile, set_last_relay,
    set_remembered_gamertags, upsert_profile, ProfileInput,
};
use crate::updater::AppUpdater;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Mutex};

const INDEX_HTML: &str = include_str!("../../public/index.html");
const STYLES_CSS: &str = include_str!("../../public/styles.css");
const APP_JS: &str = include_str!("../../public/app.js");

#[derive(Clone)]
pub struct AppState {
    pub geyser: GeyserManager,
    pub relay: LanRelay,
    pub updater: AppUpdater,
    pub bug_reporter: BugReporter,
    pub events_tx: broadcast::Sender<String>,
    pub java_cache: Arc<Mutex<Option<JavaDetectionResult>>>,
    pub firewall_cache: Arc<Mutex<Option<(Instant, u16, FirewallStatus)>>>,
}

impl AppState {
    pub async fn get_java(&self, refresh: bool) -> JavaDetectionResult {
        if !refresh {
            if let Some(c) = self.java_cache.lock().await.clone() {
                return c;
            }
        }
        let detected = detect_java_runtimes().await;
        *self.java_cache.lock().await = Some(detected.clone());
        detected
    }

    pub async fn get_firewall(&self, port: u16, force: bool) -> FirewallStatus {
        if !force {
            if let Some((ts, cached_port, status)) = self.firewall_cache.lock().await.clone() {
                if cached_port == port && ts.elapsed() < Duration::from_secs(60) {
                    return status;
                }
            }
        }
        let status = check_windows_firewall(port).await;
        *self.firewall_cache.lock().await = Some((Instant::now(), port, status.clone()));
        status
    }
}

/// Security middleware: blocks DNS-rebinding & cross-origin browser CSRF/CSWSH against localhost API
async fn localhost_guard(req: Request, next: Next) -> Response {
    if let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        let host_only = host.split(':').next().unwrap_or("");
        if host_only != "127.0.0.1" && host_only != "localhost" {
            return err_resp(StatusCode::FORBIDDEN, "Forbidden host");
        }
    }

    let needs_origin_check = matches!(
        *req.method(),
        Method::POST | Method::PUT | Method::DELETE | Method::PATCH
    ) || req.uri().path() == "/ws";

    if needs_origin_check {
        if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
            let ok = origin.starts_with("http://127.0.0.1:")
                || origin.starts_with("http://localhost:")
                || origin == "http://127.0.0.1"
                || origin == "http://localhost";
            if !ok {
                return err_resp(StatusCode::FORBIDDEN, "Cross-origin request blocked");
            }
        }
    }

    next.run(req).await
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

async fn serve_index() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], INDEX_HTML)
}
async fn serve_css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLES_CSS)
}
async fn serve_js() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8")], APP_JS)
}

async fn ws_handler(ws: WebSocketUpgrade, State(st): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, st))
}

async fn handle_ws(mut socket: WebSocket, st: AppState) {
    let init_msg = json!({
        "type": "init",
        "payload": {
            "geyser": st.geyser.status().await,
            "relay": st.relay.status().await,
            "logs": st.geyser.recent_logs().await,
        }
    })
    .to_string();
    let _ = socket.send(Message::Text(init_msg.into())).await;

    let mut rx = st.events_tx.subscribe();
    loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Ok(txt) => {
                        if socket.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
            incoming = socket.recv() => {
                if incoming.is_none() { break; }
            }
        }
    }
}

async fn api_overview(State(st): State<AppState>) -> impl IntoResponse {
    let store = load_store();
    let active = get_active_profile(&store);
    let java = st.get_java(false).await;
    let resolved_java = java.recommended.clone();
    let network = get_local_network_info();
    let firewall = st.get_firewall(active.bedrock_port, false).await;
    let geyser = st.geyser.status().await;
    let relay = st.relay.status().await;
    let updater = st.updater.cached_or_default().await;
    let fw_cmd = get_firewall_command(active.bedrock_port);

    Json(json!({
        "store": store,
        "activeProfile": active,
        "java": java,
        "resolvedJava": resolved_java,
        "geyser": geyser,
        "relay": relay,
        "updater": updater,
        "packs": load_pack_records(),
        "bugReportEnabled": st.bug_reporter.is_configured(),
        "network": network,
        "firewall": firewall,
        "firewallCommand": fw_cmd,
    }))
}

async fn api_profiles_upsert(State(st): State<AppState>, Json(input): Json<ProfileInput>) -> impl IntoResponse {
    let (store, profile) = upsert_profile(input);
    let _ = st.geyser.apply_profile_to_config(&profile, &store.remembered_gamertags);
    Json(json!({ "store": store, "profile": profile }))
}

async fn api_profiles_activate(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    match set_active_profile(&id) {
        Ok((store, profile)) => {
            let _ = st.geyser.apply_profile_to_config(&profile, &store.remembered_gamertags);
            Json(json!({ "store": store, "profile": profile })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_profiles_delete(AxumPath(id): AxumPath<String>) -> Response {
    match delete_profile(&id) {
        Ok(store) => Json(json!({ "store": store })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_profiles_ping_all() -> impl IntoResponse {
    let store = load_store();
    let mut handles = Vec::new();
    for p in store.profiles {
        handles.push(tokio::spawn(async move {
            let res = ping_java_server(&p.java_host, p.java_port, 3000).await;
            (p.id, res)
        }));
    }
    let mut map = HashMap::new();
    for h in handles {
        if let Ok((id, res)) = h.await {
            map.insert(id, res);
        }
    }
    Json(json!({ "pings": map }))
}

#[derive(Deserialize)]
struct RememberReq {
    gamertags: Vec<String>,
}

async fn api_remembered_logins(State(st): State<AppState>, Json(body): Json<RememberReq>) -> impl IntoResponse {
    let store = set_remembered_gamertags(body.gamertags);
    let active = get_active_profile(&store);
    let _ = st.geyser.apply_profile_to_config(&active, &store.remembered_gamertags);
    let running = st.geyser.status().await.running;
    Json(json!({
        "ok": true,
        "rememberedGamertags": store.remembered_gamertags,
        "restartNeeded": running,
    }))
}

async fn api_clear_tokens(State(st): State<AppState>) -> impl IntoResponse {
    let cleared = st.geyser.clear_saved_tokens().await;
    Json(json!({ "ok": true, "cleared": cleared }))
}

async fn api_geyser_start(State(st): State<AppState>) -> Response {
    let store = load_store();
    let profile = get_active_profile(&store);
    if st.relay.status().await.running {
        st.relay.stop().await;
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let java = st.get_java(false).await;
    let Some(chosen) = java.recommended else {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "Java 21 is required. Click \"Install Java 21 Automatically\" to install it in one click.",
        );
    };
    match st.geyser.start(profile, chosen.path, store.remembered_gamertags).await {
        Ok(status) => Json(json!({ "ok": true, "status": status })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_geyser_stop(State(st): State<AppState>) -> impl IntoResponse {
    let status = st.geyser.stop().await;
    // If an update finished downloading while playing, apply it automatically now!
    if st.updater.has_pending_install().await && !st.relay.status().await.running {
        let upd = st.updater.clone();
        let g = st.geyser.clone();
        let r = st.relay.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(900)).await;
            upd.auto_check_and_update(&g, &r).await;
        });
    }
    Json(json!({ "ok": true, "status": status }))
}

async fn api_geyser_download(State(st): State<AppState>) -> Response {
    match st.geyser.download_geyser().await {
        Ok(installed) => Json(json!({ "ok": true, "installed": installed })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn api_geyser_dismiss_auth(State(st): State<AppState>) -> impl IntoResponse {
    st.geyser.dismiss_auth().await;
    Json(json!({ "ok": true }))
}

async fn api_java_download_portable(State(st): State<AppState>) -> Response {
    match st.geyser.download_portable_java21().await {
        Ok(_) => {
            let java = st.get_java(true).await;
            Json(json!({ "ok": true, "java": java })).into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn api_xbox_enable(State(st): State<AppState>) -> Response {
    match st.geyser.enable_xbox_broadcast().await {
        Ok(s) => Json(json!({ "ok": true, "installed": s.installed, "enabled": s.enabled, "restartNeeded": s.restart_needed })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn api_xbox_disable(State(st): State<AppState>) -> Response {
    match st.geyser.disable_xbox_broadcast().await {
        Ok(s) => Json(json!({ "ok": true, "installed": s.installed, "enabled": s.enabled, "restartNeeded": s.restart_needed })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct PingReq {
    host: Option<String>,
    port: Option<u16>,
}

async fn api_ping_java(Json(body): Json<PingReq>) -> impl IntoResponse {
    let res = ping_java_server(body.host.as_deref().unwrap_or(""), body.port.unwrap_or(25565), 4500).await;
    Json(res)
}

async fn api_ping_bedrock(Json(body): Json<PingReq>) -> impl IntoResponse {
    let res = ping_bedrock_server(body.host.as_deref().unwrap_or("127.0.0.1"), body.port.unwrap_or(19132), 3500).await;
    Json(res)
}

async fn api_relay_start(State(st): State<AppState>, Json(cfg): Json<RelayConfig>) -> Response {
    if st.geyser.status().await.running {
        st.geyser.stop().await;
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let host_to_save = cfg.remote_host.clone();
    let port_to_save = cfg.remote_port;
    match st.relay.start(cfg).await {
        Ok(s) => {
            set_last_relay(&host_to_save, port_to_save);
            Json(json!({ "ok": true, "status": s })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_relay_stop(State(st): State<AppState>) -> impl IntoResponse {
    let s = st.relay.stop().await;
    if st.updater.has_pending_install().await && !st.geyser.status().await.running {
        let upd = st.updater.clone();
        let g = st.geyser.clone();
        let r = st.relay.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(900)).await;
            upd.auto_check_and_update(&g, &r).await;
        });
    }
    Json(json!({ "ok": true, "status": s }))
}

async fn api_fix_firewall(State(st): State<AppState>, Json(body): Json<Value>) -> Response {
    let port = (body.get("port").and_then(|v| v.as_u64()).unwrap_or(19132) as u16).clamp(1024, 65534);
    match apply_windows_firewall_elevated(port).await {
        Ok(_) => {
            let fw = st.get_firewall(port, true).await;
            Json(json!({ "ok": true, "firewall": fw })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct UpdaterQuery {
    check: Option<String>,
}

async fn api_updater_status(State(st): State<AppState>, Query(q): Query<UpdaterQuery>) -> Response {
    if q.check.as_deref() == Some("1") {
        match st.updater.check().await {
            Ok(info) => {
                if info.update_available {
                    let upd = st.updater.clone();
                    let g = st.geyser.clone();
                    let r = st.relay.clone();
                    tokio::spawn(async move {
                        upd.auto_check_and_update(&g, &r).await;
                    });
                }
                Json(info).into_response()
            }
            Err(e) => err_resp(StatusCode::BAD_GATEWAY, e),
        }
    } else {
        Json(st.updater.cached_or_default().await).into_response()
    }
}

async fn api_updater_apply(State(st): State<AppState>) -> Response {
    match st.updater.prepare_install_now().await {
        Ok((new_ver, bat_path)) => {
            let geyser = st.geyser.clone();
            let relay = st.relay.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                let _ = geyser.stop().await;
                let _ = relay.stop().await;
                AppUpdater::launch_swap_and_exit(bat_path);
            });
            Json(json!({ "ok": true, "updated": true, "newVersion": new_ver, "restarting": true })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_packs_list() -> impl IntoResponse {
    Json(json!({ "packs": load_pack_records() }))
}

fn decode_uri_component_simple(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

async fn api_packs_upload(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let raw_filename = headers
        .get("x-filename")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("resource_pack.zip");
    let filename = decode_uri_component_simple(raw_filename);
    let base_item = headers
        .get("x-base-item")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let converted = tokio::task::spawn_blocking(move || {
        import_pack_bytes(&filename, &body, None, base_item)
    })
    .await
    .unwrap_or_else(|e| Err(format!("Pack conversion task failed: {}", e)));

    match converted {
        Ok(rec) => {
            let restart_needed = st.geyser.status().await.running;
            Json(json!({ "ok": true, "pack": rec, "packs": load_pack_records(), "restartNeeded": restart_needed })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct PackUrlReq {
    url: String,
    #[serde(rename = "baseItem")]
    base_item: Option<String>,
}

async fn api_packs_from_url(State(st): State<AppState>, Json(req): Json<PackUrlReq>) -> Response {
    match import_pack_from_url(&req.url, req.base_item).await {
        Ok(rec) => {
            let restart_needed = st.geyser.status().await.running;
            Json(json!({ "ok": true, "pack": rec, "packs": load_pack_records(), "restartNeeded": restart_needed })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_packs_optional(State(st): State<AppState>) -> Response {
    match install_geyser_optional_pack().await {
        Ok(rec) => {
            let restart_needed = st.geyser.status().await.running;
            Json(json!({ "ok": true, "pack": rec, "packs": load_pack_records(), "restartNeeded": restart_needed })).into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn api_packs_refresh(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    let existing = load_pack_records().into_iter().find(|p| p.id == id);
    let Some(pack) = existing else {
        return err_resp(StatusCode::NOT_FOUND, "Pack not found");
    };
    let Some(url) = pack.source_url else {
        return err_resp(StatusCode::BAD_REQUEST, "This pack was uploaded from a local file — upload the new file to update it.");
    };
    match import_pack_from_url(&url, Some(pack.base_item)).await {
        Ok(rec) => {
            let restart_needed = st.geyser.status().await.running;
            Json(json!({ "ok": true, "pack": rec, "packs": load_pack_records(), "restartNeeded": restart_needed })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

async fn api_packs_delete(State(st): State<AppState>, AxumPath(id): AxumPath<String>) -> impl IntoResponse {
    let packs = remove_pack(&id);
    let restart_needed = st.geyser.status().await.running;
    Json(json!({ "ok": true, "packs": packs, "restartNeeded": restart_needed }))
}

#[derive(Deserialize)]
struct BugReportReq {
    summary: Option<String>,
    details: Option<String>,
    #[serde(rename = "includeDiagnostics", default = "default_true")]
    include_diagnostics: bool,
}

fn default_true() -> bool { true }

async fn api_bug_report(State(st): State<AppState>, Json(body): Json<BugReportReq>) -> Response {
    let store = load_store();
    let active = get_active_profile(&store);
    let geyser = st.geyser.status().await;
    let relay = st.relay.status().await;
    let java = st.get_java(false).await;
    let firewall = st.get_firewall(active.bedrock_port, false).await;
    let packs = load_pack_records();
    let logs: Vec<String> = st
        .geyser
        .recent_logs()
        .await
        .into_iter()
        .map(|l| format!("[{}] {}", l.source, l.message))
        .collect();

    match st
        .bug_reporter
        .send_report(
            body.summary.as_deref().unwrap_or(""),
            body.details.as_deref().unwrap_or(""),
            body.include_diagnostics,
            &geyser,
            &relay,
            &java,
            &firewall,
            &packs,
            &logs,
        )
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_css))
        .route("/app.js", get(serve_js))
        .route("/ws", get(ws_handler))
        .route("/api/overview", get(api_overview))
        .route("/api/profiles", post(api_profiles_upsert))
        .route("/api/profiles/ping-all", get(api_profiles_ping_all))
        .route("/api/profiles/{id}/activate", post(api_profiles_activate))
        .route("/api/profiles/{id}", delete(api_profiles_delete))
        .route("/api/remembered-logins", post(api_remembered_logins))
        .route("/api/remembered-logins/clear-tokens", post(api_clear_tokens))
        .route("/api/geyser/start", post(api_geyser_start))
        .route("/api/geyser/stop", post(api_geyser_stop))
        .route("/api/geyser/download", post(api_geyser_download))
        .route("/api/geyser/dismiss-auth", post(api_geyser_dismiss_auth))
        .route("/api/java/download-portable", post(api_java_download_portable))
        .route("/api/xbox-broadcast/enable", post(api_xbox_enable))
        .route("/api/xbox-broadcast/disable", post(api_xbox_disable))
        .route("/api/ping/java", post(api_ping_java))
        .route("/api/ping/bedrock", post(api_ping_bedrock))
        .route("/api/relay/start", post(api_relay_start))
        .route("/api/relay/stop", post(api_relay_stop))
        .route("/api/network/fix-firewall", post(api_fix_firewall))
        .route("/api/updater/status", get(api_updater_status))
        .route("/api/updater/apply", post(api_updater_apply))
        .route("/api/packs", get(api_packs_list))
        .route("/api/packs/upload", post(api_packs_upload).layer(DefaultBodyLimit::max(80 * 1024 * 1024)))
        .route("/api/packs/from-url", post(api_packs_from_url))
        .route("/api/packs/optional-pack", post(api_packs_optional))
        .route("/api/packs/{id}/refresh", post(api_packs_refresh))
        .route("/api/packs/{id}", delete(api_packs_delete))
        .route("/api/bug-report", post(api_bug_report))
        .layer(middleware::from_fn(localhost_guard))
        .with_state(state)
}
