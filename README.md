# Jamptor Connect

A fast, lightweight (~5.6 MB) standalone Windows desktop app built with **Rust + Tauri v2** that connects **PlayStation 5 Minecraft Bedrock** players to **Minecraft: Java Edition** servers — no Node.js required.

## Highlights

- **Single ~5.6 MB Portable Windows `.exe`**: Instant launch, low RAM (~30 MB), native Windows System Tray (minimize to tray while playing on PS5).
- **1-Click GeyserMC Standalone**: Automatically downloads & SHA-256 + ZIP-header verifies GeyserMC v2.13+ (dual NetherNet + RakNet LAN transport), detects Java 21+ (or installs portable Eclipse Temurin Java 21 JRE in 1 click), and auto-restarts on crashes.
- **Remember Microsoft Login + Live Code Auto-Popup**: Pops up Microsoft's `microsoft.com/link` code with 1-click copy & open, and supports Geyser's `saved-user-logins` so players only sign in once.
- **Joinable Friend Broadcast (MCXboxBroadcast)**: Optional 1-click extension so PS5 players can join via **Friends → Joinable Friends** from any Wi-Fi or mobile hotspot.
- **Lock-Free Async Rust UDP 19132 LAN Relay**: Broadcasts remote GeyserMC/Bedrock servers straight into PS5 **Friends → LAN Games** with bounded sessions and zero hot-path mutex contention.
- **Shareable Server Invite Codes (`JAMPTOR-...`) & Live Server Status Icons**.
- **Security Hardened**: Loopback-only API with `Host` & `Origin` CSRF/DNS-rebinding protection, PE header & trusted-host verification on self-updates, and graceful `RunEvent::Exit` process cleanup.

## Building & Publishing a New Release (Single Latest Artifact)

1. Bump `version` in `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, and `public/index.html`.
2. Commit and push to `main`.
3. Run the automated single-latest-release script:

```powershell
.\scripts\publish-release.ps1 -Version 2.1.1 -Notes "Your release notes here"
```
