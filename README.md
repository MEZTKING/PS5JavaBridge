# PS5JavaBridge — PlayStation 5 Bedrock to Java Edition Gateway

A local PC app with a modern Web UI that connects **PlayStation 5 Minecraft Bedrock** players to **Minecraft: Java Edition** servers using **GeyserMC Standalone**, **PS5 LAN Discovery / Phantom Relay**, and **DNS / Floodgate** setup tools.

## Features

1. **GeyserMC Standalone Manager**
   - One-click download & SHA-256 verification of the latest `Geyser-Standalone.jar` directly from the official GeyserMC v2 Download API.
   - Automatic **Java 21+ detection** across your system (even if your default `PATH` points to an older JDK) plus a 1-click **Portable Eclipse Temurin Java 21 JRE** downloader.
   - Live streaming console, command prompt (`geyser list`, `geyser reload`, `geyser version`), connected player tracker, and built-in `config.yml` editor.

2. **Multiple Java Server Profiles & Floodgate Support**
   - Save and switch between multiple Java servers (local or remote).
   - Supports `online`, `floodgate` (upload/paste `key.pem` right in the UI so PS5 friends don't need to own Java Edition), and `offline` auth modes.

3. **PS5 LAN Relay (Phantom Mode)**
   - Broadcasts any remote GeyserMC/Bedrock server onto your PS5's **Play → Friends → LAN Games** tab over UDP `19132` — no local Geyser JAR or PS5 DNS changes required.

4. **Real Protocol Diagnostics**
   - **Java Edition TCP Server List Ping (SLP)** with SRV record resolution, player counts, version, and latency.
   - **Bedrock RakNet Unconnected Ping (`0x01`) / Pong (`0x1c`)** probe to verify PS5 LAN discovery works before picking up your controller.

5. **PS5 Setup & DNS Helper**
   - Auto-detects your PC's LAN IPv4 address, generates a 1-click Windows Firewall UDP/TCP PowerShell command, and walks through LAN Auto-Discovery, BedrockConnect Custom DNS, and Floodgate plugin downloads.

6. **In-App GitHub Updater**
   - Connected directly to the public repository [`MEZTKING/PS5JavaBridge`](https://github.com/MEZTKING/PS5JavaBridge).
   - Supports both **Stable GitHub Releases (`vX.Y.Z`)** and **Latest `main` Branch Commits**, preserves `data/` (profiles) and `runtime/` (GeyserMC JAR, `config.yml`, Floodgate `key.pem`), installs updated dependencies if needed, and restarts the app automatically.

## Publishing an App Update

1. Bump `"version"` in `package.json` (e.g., `1.0.1`) and push your changes to `main`.
2. Create a GitHub Release tagged `v1.0.1` — running instances of **PS5JavaBridge** will automatically show an **Update Available** banner with one-click **Install & Restart**.

## Quick Start

```bash
cd d:\AntiGravity\PS5JavaBridge
npm install
npm start
```

Or double-click `start.bat` on Windows, then open **http://localhost:3855** in your browser.
