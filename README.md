# PS5JavaBridge (Rust + Tauri v2)

A fast, lightweight (~5.6 MB) standalone Windows desktop app that connects **PlayStation 5 Minecraft Bedrock** players to **Minecraft: Java Edition** servers — no Node.js required.

## Highlights

- **Single 5.65 MB Portable Windows `.exe`**: Instant launch, low RAM (~30 MB), native Windows System Tray (minimize to tray while playing on PS5).
- **1-Click GeyserMC Standalone**: Automatically downloads & SHA-256 verifies GeyserMC v2.13+ (dual NetherNet + RakNet LAN transport), detects Java 21+ (or installs portable Eclipse Temurin Java 21 JRE in 1 click), and auto-restarts on crashes.
- **Remember Microsoft Login + Live Code Auto-Popup**: Pops up Microsoft's `microsoft.com/link` code with 1-click copy & open, and supports Geyser's `saved-user-logins` so players only sign in once.
- **Joinable Friend Broadcast (MCXboxBroadcast)**: Optional 1-click extension so PS5 players can join via **Friends → Joinable Friends** from any Wi-Fi or mobile hotspot.
- **Async Rust UDP 19132 LAN Relay**: Broadcasts remote GeyserMC/Bedrock servers straight into PS5 **Friends → LAN Games**.
- **Shareable Server Invite Codes (`PS5JB-...`) & Live Server Status Icons**.
- **In-App Self-Updater**: Automatically checks the latest release and updates `PS5JavaBridge.exe` in place while preserving saved servers and runtime data in `%APPDATA%\PS5JavaBridge`.

## Building & Publishing a New Release (Single Latest Artifact)

1. Bump `version` in `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, and `public/index.html`.
2. Commit and push to `main`.
3. Run the automated single-latest-release script (builds `PS5JavaBridge.exe`, cleans `dist/`, publishes the new GitHub Release, and deletes all previous releases & tags):

```powershell
.\scripts\publish-release.ps1 -Version 2.0.1 -Notes "Your release notes here"
```
