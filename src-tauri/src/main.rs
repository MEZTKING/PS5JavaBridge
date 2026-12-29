#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod bug_report;
mod geyser;
mod java_detector;
mod lan_relay;
mod network;
mod packs;
mod paths;
mod pingers;
mod store;
mod updater;

use api::{build_router, AppState};
use bug_report::BugReporter;
use geyser::GeyserManager;
use lan_relay::LanRelay;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::Color;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{broadcast, Mutex};
use updater::AppUpdater;

const ICON_PNG: &[u8] = include_bytes!("../../assets/icon.png");

fn main() {
    let rt = Arc::new(
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("Failed to create Tokio runtime"),
    );

    let (events_tx, _) = broadcast::channel::<String>(256);
    let state = AppState {
        geyser: GeyserManager::new(events_tx.clone()),
        relay: LanRelay::new(events_tx.clone()),
        updater: AppUpdater::new(events_tx.clone()),
        bug_reporter: BugReporter::new(),
        events_tx,
        java_cache: Arc::new(Mutex::new(None)),
        firewall_cache: Arc::new(Mutex::new(None)),
    };

    // Bind embedded Axum server on loopback only before creating the WebView window
    let port: u16 = rt.block_on(async {
        let listener = match tokio::net::TcpListener::bind("127.0.0.1:3855").await {
            Ok(l) => l,
            Err(_) => tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("Failed to bind local API port"),
        };
        let bound_port = listener.local_addr().unwrap().port();
        let router = build_router(state.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        // Warm up Java & Firewall caches in background so initial UI is instant
        let st_bg = state.clone();
        tokio::spawn(async move {
            let _ = st_bg.get_java(true).await;
            let _ = st_bg.get_firewall(19132, true).await;
        });
        // Automatic background update check on startup + every 30 minutes
        let st_upd = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            st_upd.updater.auto_check_and_update(&st_upd.geyser, &st_upd.relay).await;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(1800));
            interval.tick().await;
            loop {
                interval.tick().await;
                st_upd.updater.auto_check_and_update(&st_upd.geyser, &st_upd.relay).await;
            }
        });
        bound_port
    });

    let app_url = format!("http://127.0.0.1:{}", port);
    let rt_tray = rt.clone();
    let st_tray = state.clone();
    let rt_exit = rt.clone();
    let st_exit = state.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .setup(move |app| {
            let icon = Image::from_bytes(ICON_PNG)?;

            let url_parsed: tauri::Url = app_url.parse()?;
            let local_origin = app_url.clone();
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url_parsed))
                .title("Jamptor Connect — Play Java Minecraft on PS5")
                .inner_size(1140.0, 760.0)
                .min_inner_size(860.0, 600.0)
                .background_color(Color(8, 12, 22, 255))
                .icon(icon.clone())?
                .on_navigation(move |nav_url| {
                    let s = nav_url.as_str();
                    if s.starts_with(&local_origin) {
                        true
                    } else if s.starts_with("https://") {
                        let _ = open::that(s);
                        false
                    } else {
                        false
                    }
                })
                .on_new_window(|new_url, _| {
                    let s = new_url.as_str();
                    if s.starts_with("https://") {
                        let _ = open::that(s);
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;

            // Minimize cleanly to Windows System Tray on Close (X)
            let win_close = win.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win_close.hide();
                }
            });

            // Native Windows System Tray Icon & Menu
            let open_item = MenuItem::with_id(app, "open", "Open Jamptor Connect", true, None::<&str>)?;
            let start_item = MenuItem::with_id(app, "start", "Start Bridge", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "stop", "Stop Bridge", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Jamptor Connect", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&open_item, &start_item, &stop_item, &quit_item])?;

            let rt_menu = rt_tray.clone();
            let st_menu = st_tray.clone();
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("Jamptor Connect — PS5 to Java Crossplay")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app_handle, ev| match ev.id().as_ref() {
                    "open" => {
                        if let Some(w) = app_handle.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "start" => {
                        let st = st_menu.clone();
                        rt_menu.spawn(async move {
                            let s = store::load_store();
                            let prof = store::get_active_profile(&s);
                            let java = st.get_java(false).await;
                            if let Some(j) = java.recommended {
                                let _ = st.geyser.start(prof, j.path, s.remembered_gamertags).await;
                            }
                        });
                    }
                    "stop" => {
                        let st = st_menu.clone();
                        rt_menu.spawn(async move {
                            let _ = st.geyser.stop().await;
                            let _ = st.relay.stop().await;
                        });
                    }
                    "quit" => {
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Error while building Jamptor Connect");

    // Ensure GeyserMC & LAN Relay are always terminated cleanly when app exits
    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            rt_exit.block_on(async {
                let _ = st_exit.geyser.stop().await;
                let _ = st_exit.relay.stop().await;
            });
        }
    });
}
