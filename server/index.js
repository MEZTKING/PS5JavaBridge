const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');

const {
  getLocalNetworkInfo,
  checkWindowsFirewall,
  getFirewallCommand,
  applyWindowsFirewallElevated,
} = require('./networkUtils');
const { detectJavaRuntimes } = require('./javaDetector');
const { pingJavaServer } = require('./javaPinger');
const { pingBedrockServer } = require('./bedrockPinger');
const { LanRelay } = require('./lanRelay');
const { GeyserManager } = require('./geyserManager');
const { AppUpdater } = require('./appUpdater');
const profilesStore = require('./profilesStore');

const PORT = Number(process.env.PORT) || 3855;

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const geyser = new GeyserManager();
const lanRelay = new LanRelay();
const updater = new AppUpdater();

let cachedJavaInfo = null;

async function refreshJavaInfo() {
  const store = profilesStore.loadStore();
  const custom = store.selectedJavaPath && store.selectedJavaPath !== 'auto'
    ? store.selectedJavaPath
    : null;
  cachedJavaInfo = await detectJavaRuntimes(custom);
  return cachedJavaInfo;
}

function resolveJavaForLaunch() {
  const store = profilesStore.loadStore();
  if (!cachedJavaInfo) return null;
  if (store.selectedJavaPath && store.selectedJavaPath !== 'auto') {
    const match = cachedJavaInfo.runtimes.find((r) => r.path === store.selectedJavaPath);
    if (match) return match;
  }
  return cachedJavaInfo.recommended || null;
}

function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

geyser.on('log', (entry) => broadcast('log', entry));
geyser.on('status', (status) => broadcast('geyserStatus', status));
geyser.on('authCode', (auth) => broadcast('authCode', auth));
geyser.on('downloadProgress', (prog) => broadcast('downloadProgress', prog));

lanRelay.on('log', (entry) => {
  geyser.appendLog(entry.level, entry.message, 'lan-relay');
});
lanRelay.on('status', (status) => broadcast('relayStatus', status));

updater.on('log', (entry) => {
  geyser.appendLog(entry.level, entry.message, 'updater');
});
updater.on('status', (status) => broadcast('updaterStatus', status));
updater.on('progress', (prog) => broadcast('downloadProgress', prog));

wss.on('connection', (ws) => {
  ws.send(
    JSON.stringify({
      type: 'init',
      payload: {
        geyser: geyser.getStatus(),
        relay: lanRelay.getStatus(),
        logs: geyser.logs.slice(-200),
      },
    })
  );
});

// --- REST API ---

app.get('/api/overview', async (req, res) => {
  try {
    const store = profilesStore.loadStore();
    const activeProfile = profilesStore.getActiveProfile(store);
    const javaInfo = cachedJavaInfo || (await refreshJavaInfo());
    const network = getLocalNetworkInfo();
    const firewall = await checkWindowsFirewall(activeProfile?.bedrockPort || 19132);

    res.json({
      store,
      activeProfile,
      java: javaInfo,
      resolvedJava: resolveJavaForLaunch(),
      geyser: geyser.getStatus(),
      relay: lanRelay.getStatus(),
      updater: updater.lastCheckResult || updater.getRepoConfig(),
      network,
      firewall,
      firewallCommand: getFirewallCommand(activeProfile?.bedrockPort || 19132),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Java Runtime endpoints
app.get('/api/java', async (req, res) => {
  try {
    const javaInfo = await refreshJavaInfo();
    res.json({
      ...javaInfo,
      selectedJavaPath: profilesStore.loadStore().selectedJavaPath,
      resolvedJava: resolveJavaForLaunch(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/java/select', async (req, res) => {
  try {
    const { javaPath } = req.body || {};
    profilesStore.setSelectedJavaPath(javaPath || 'auto');
    const javaInfo = await refreshJavaInfo();
    res.json({
      ...javaInfo,
      selectedJavaPath: profilesStore.loadStore().selectedJavaPath,
      resolvedJava: resolveJavaForLaunch(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/java/download-portable', async (req, res) => {
  try {
    await geyser.downloadPortableJava21();
    const javaInfo = await refreshJavaInfo();
    res.json({ ok: true, java: javaInfo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GeyserMC endpoints
app.get('/api/geyser/latest', async (req, res) => {
  try {
    const latest = await geyser.fetchLatestMetadata();
    res.json({ latest, installed: geyser.getInstalledMeta() });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/geyser/download', async (req, res) => {
  try {
    const installed = await geyser.downloadGeyserStandalone();
    res.json({ ok: true, installed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/geyser/start', async (req, res) => {
  try {
    const store = profilesStore.loadStore();
    const profileId = req.body?.profileId || store.activeProfileId;
    const profile = store.profiles.find((p) => p.id === profileId) || profilesStore.getActiveProfile(store);

    if (profile.id !== store.activeProfileId) {
      profilesStore.setActiveProfile(profile.id);
    }

    // Prevent port collision with LAN Relay
    if (lanRelay.running && lanRelay.config?.localPort === profile.bedrockPort) {
      await lanRelay.stop();
    }

    // Auto-download GeyserMC Standalone on first click so a friend never has to hunt for downloads
    if (!geyser.getInstalledMeta().installed) {
      await geyser.downloadGeyserStandalone();
    }

    if (!cachedJavaInfo) await refreshJavaInfo();
    const chosenJava = resolveJavaForLaunch();
    if (!chosenJava || !chosenJava.compatible) {
      return res.status(400).json({
        error:
          'Java 21 is required to run the bridge. Open Updates & Settings and click "Install Java 21" (1-click automatic setup).',
      });
    }

    const status = await geyser.start(profile, chosenJava.path, store.rememberedGamertags || []);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/geyser/stop', async (req, res) => {
  try {
    const status = await geyser.stop();
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/geyser/command', (req, res) => {
  try {
    geyser.sendCommand(req.body?.command || '');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/geyser/clear-logs', (req, res) => {
  geyser.clearLogs();
  res.json({ ok: true });
});

app.get('/api/geyser/config', (req, res) => {
  try {
    const active = profilesStore.getActiveProfile();
    let raw = geyser.readRawConfig();
    if (!raw && active) {
      raw = geyser.applyProfileToConfig(active);
    }
    res.json({ yaml: raw });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/geyser/config', (req, res) => {
  try {
    geyser.writeRawConfig(req.body?.yaml || '');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: `Invalid YAML: ${err.message}` });
  }
});

app.post('/api/geyser/floodgate-key', (req, res) => {
  try {
    geyser.saveFloodgateKey(req.body?.pem || '');
    res.json({ ok: true, installedMeta: geyser.getInstalledMeta() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Profiles endpoints
app.get('/api/profiles', (req, res) => {
  res.json(profilesStore.loadStore());
});

app.post('/api/profiles', (req, res) => {
  try {
    const result = profilesStore.upsertProfile(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/profiles/:id/activate', (req, res) => {
  try {
    const result = profilesStore.setActiveProfile(req.params.id);
    geyser.applyProfileToConfig(result.profile, result.store.rememberedGamertags || []);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Remember Microsoft Login (Geyser saved-user-logins)
app.post('/api/remembered-logins', (req, res) => {
  try {
    const { gamertags } = req.body || {};
    const store = profilesStore.setRememberedGamertags(gamertags);
    const active = profilesStore.getActiveProfile(store);
    if (active) {
      geyser.applyProfileToConfig(active, store.rememberedGamertags);
    }
    res.json({
      ok: true,
      rememberedGamertags: store.rememberedGamertags,
      restartNeeded: geyser.getStatus().running,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/remembered-logins/clear-tokens', (req, res) => {
  try {
    const cleared = geyser.clearSavedTokens();
    res.json({ ok: true, cleared });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', (req, res) => {
  try {
    const store = profilesStore.deleteProfile(req.params.id);
    res.json({ store });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Diagnostics & Pinging endpoints
app.post('/api/ping/java', async (req, res) => {
  try {
    const { host, port } = req.body || {};
    const result = await pingJavaServer(host, port || 25565, 5000);
    res.json(result);
  } catch (err) {
    res.status(400).json({ online: false, error: err.message });
  }
});

app.post('/api/ping/bedrock', async (req, res) => {
  try {
    const { host, port } = req.body || {};
    const result = await pingBedrockServer(host || '127.0.0.1', port || 19132, 3500);
    res.json(result);
  } catch (err) {
    res.status(400).json({ online: false, error: err.message });
  }
});

// PS5 LAN Relay (Phantom Mode) endpoints
app.get('/api/relay/status', (req, res) => {
  res.json(lanRelay.getStatus());
});

app.post('/api/relay/start', async (req, res) => {
  try {
    const opts = req.body || {};
    const localPort = Number(opts.localPort) || 19132;
    if (geyser.getStatus().running && geyser.activeProfile?.bedrockPort === localPort) {
      return res.status(409).json({
        error: `Local GeyserMC is already listening on UDP ${localPort}. Stop Local GeyserMC first, or choose a different port.`,
      });
    }
    const status = await lanRelay.start(opts);
    if (opts.savePreset) {
      profilesStore.upsertRelayPreset(opts);
    }
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/relay/stop', async (req, res) => {
  try {
    const status = await lanRelay.stop();
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Network & Firewall check
app.get('/api/network', async (req, res) => {
  const port = Number(req.query.port) || 19132;
  const network = getLocalNetworkInfo();
  const firewall = await checkWindowsFirewall(port);
  res.json({ network, firewall, firewallCommand: getFirewallCommand(port) });
});

app.post('/api/network/fix-firewall', async (req, res) => {
  try {
    const port = Number(req.body?.port) || 19132;
    await applyWindowsFirewallElevated(port);
    const firewall = await checkWindowsFirewall(port);
    res.json({ ok: true, firewall });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Ping all saved servers in parallel for live green/red status dots + icons
app.get('/api/profiles/ping-all', async (req, res) => {
  const store = profilesStore.loadStore();
  const results = await Promise.all(
    store.profiles.map(async (p) => {
      const resPing = await pingJavaServer(p.javaHost, p.javaPort, 3000).catch((e) => ({
        online: false,
        error: e.message,
      }));
      return [p.id, resPing];
    })
  );
  res.json({ pings: Object.fromEntries(results) });
});

// Dismiss pending Microsoft auth code banner
app.post('/api/geyser/dismiss-auth', (req, res) => {
  geyser.pendingAuthCode = null;
  broadcast('authCode', null);
  res.json({ ok: true });
});

// MCXboxBroadcast Friend-Session Extension endpoints
app.get('/api/xbox-broadcast/status', (req, res) => {
  res.json(geyser.getXboxBroadcastStatus());
});

app.post('/api/xbox-broadcast/enable', async (req, res) => {
  try {
    const status = await geyser.enableXboxBroadcast();
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/xbox-broadcast/disable', (req, res) => {
  try {
    const status = geyser.disableXboxBroadcast();
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// In-App GitHub Updater endpoints
app.get('/api/updater/status', async (req, res) => {
  try {
    const forceCheck = req.query.check === '1' || !updater.lastCheckResult;
    const channel = req.query.channel || null;
    const info = forceCheck ? await updater.checkForUpdates(channel) : updater.lastCheckResult;
    res.json(info);
  } catch (err) {
    res.status(502).json({ error: err.message, ...updater.getRepoConfig() });
  }
});

app.post('/api/updater/channel', async (req, res) => {
  try {
    updater.setChannel(req.body?.channel);
    const info = await updater.checkForUpdates();
    res.json(info);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/updater/apply', async (req, res) => {
  try {
    const { channel, force, autoRestart } = req.body || {};
    const result = await updater.applyUpdate({ channel, force: Boolean(force) });
    res.json({ ok: true, ...result, restarting: Boolean(result.updated && autoRestart !== false) });
    if (result.updated && autoRestart !== false) {
      updater.scheduleSelfRestart(async () => {
        await Promise.allSettled([geyser.stop(), lanRelay.stop()]);
        server.close();
      }, result.swapScript || null);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/updater/restart', (req, res) => {
  res.json({ ok: true, restarting: true });
  updater.scheduleSelfRestart(async () => {
    await Promise.allSettled([geyser.stop(), lanRelay.stop()]);
    server.close();
  });
});

// Lifecycle helpers (supports both standalone Node.js and Electron desktop app)
async function stopServer() {
  await Promise.allSettled([geyser.stop(), lanRelay.stop()]);
  await new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch (_) {
      resolve();
    }
  });
}

function startServer(port = PORT) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', async () => {
      server.removeListener('error', reject);
      await refreshJavaInfo();
      const net = getLocalNetworkInfo();
      console.log(`========================================================`);
      console.log(`  PS5JavaBridge — PS5 Bedrock <-> Java Edition Gateway`);
      console.log(`  Dashboard: http://localhost:${port}`);
      console.log(`  LAN IP:    ${net.primaryIp} (${net.primaryInterface || 'local'})`);
      console.log(`========================================================`);
      resolve({ port, url: `http://127.0.0.1:${port}`, geyser, lanRelay });
    });
  });
}

if (require.main === module) {
  const shutdown = async () => {
    console.log('\nShutting down PS5JavaBridge...');
    await stopServer();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  startServer(PORT);
}

module.exports = { startServer, stopServer, geyser, lanRelay, PORT };
