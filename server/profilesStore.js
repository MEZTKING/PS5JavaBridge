const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'profiles.json');

const DEFAULT_STORE = {
  activeProfileId: 'local-java',
  selectedJavaPath: 'auto',
  rememberedGamertags: [],
  profiles: [
    {
      id: 'local-java',
      name: 'Local Java Server (This PC)',
      javaHost: '127.0.0.1',
      javaPort: 25565,
      authType: 'online',
      bedrockPort: 19132,
      webrtcPort: 19133,
      transport: 'both',
      motd1: 'PS5 Java Bridge',
      motd2: 'Local Java Edition World',
      serverName: 'PS5 Java Bridge',
      maxPlayers: 20,
      aboveBedrockNether: true,
      showCooldown: 'crosshair',
      xboxAchievements: false,
      notes: 'Connects your PS5 to a Java Edition server running on this same PC (Paper, Spigot, Fabric, or Vanilla).',
    },
    {
      id: 'remote-smp',
      name: 'Friend / Public Java SMP',
      javaHost: 'play.example.com',
      javaPort: 25565,
      authType: 'online',
      bedrockPort: 19132,
      motd1: 'Java SMP via PS5 Bridge',
      motd2: 'Crossplay Powered by GeyserMC',
      serverName: 'Java SMP Bridge',
      maxPlayers: 50,
      aboveBedrockNether: false,
      showCooldown: 'title',
      xboxAchievements: false,
      notes: 'Edit the Java Server Host to your friend\'s Java server IP or domain. Use "online" if you own Java Edition, or "floodgate" if the server has Floodgate installed.',
    },
  ],
  relayPresets: [
    {
      id: 'custom-geyser',
      name: 'Remote GeyserMC Server',
      remoteHost: 'play.example.com',
      remotePort: 19132,
      localPort: 19132,
      customMotd1: 'PS5 LAN Relay',
      customMotd2: 'Remote Geyser Server',
      overrideMotd: false,
    },
  ],
};

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadStore() {
  ensureDir();
  if (!fs.existsSync(STORE_FILE)) {
    saveStore(DEFAULT_STORE);
    return structuredClone(DEFAULT_STORE);
  }
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_STORE),
      ...parsed,
      profiles: Array.isArray(parsed.profiles) && parsed.profiles.length > 0
        ? parsed.profiles
        : structuredClone(DEFAULT_STORE.profiles),
      relayPresets: Array.isArray(parsed.relayPresets)
        ? parsed.relayPresets
        : structuredClone(DEFAULT_STORE.relayPresets),
      rememberedGamertags: Array.isArray(parsed.rememberedGamertags)
        ? parsed.rememberedGamertags.map((g) => String(g).trim()).filter(Boolean)
        : [],
    };
  } catch (_) {
    return structuredClone(DEFAULT_STORE);
  }
}

function saveStore(store) {
  ensureDir();
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function getActiveProfile(store = null) {
  const s = store || loadStore();
  return s.profiles.find((p) => p.id === s.activeProfileId) || s.profiles[0];
}

function upsertProfile(profileInput) {
  const store = loadStore();
  const id = profileInput.id || `srv-${crypto.randomBytes(4).toString('hex')}`;
  const clean = {
    id,
    name: String(profileInput.name || 'Unnamed Java Server').trim().slice(0, 64),
    javaHost: String(profileInput.javaHost || '127.0.0.1').trim(),
    javaPort: Math.min(65535, Math.max(1, Number(profileInput.javaPort) || 25565)),
    authType: ['online', 'floodgate', 'offline'].includes(profileInput.authType)
      ? profileInput.authType
      : 'online',
    bedrockPort: Math.min(65535, Math.max(1024, Number(profileInput.bedrockPort) || 19132)),
    webrtcPort: Math.min(65535, Math.max(1024, Number(profileInput.webrtcPort) || (Number(profileInput.bedrockPort) || 19132) + 1)),
    transport: ['both', 'nethernet'].includes(profileInput.transport) ? profileInput.transport : 'both',
    motd1: String(profileInput.motd1 || 'PS5 Java Bridge').slice(0, 64),
    motd2: String(profileInput.motd2 || 'Crossplay Powered by GeyserMC').slice(0, 64),
    serverName: String(profileInput.serverName || profileInput.name || 'PS5 Java Bridge').slice(0, 64),
    maxPlayers: Math.min(1000, Math.max(1, Number(profileInput.maxPlayers) || 20)),
    aboveBedrockNether: Boolean(profileInput.aboveBedrockNether),
    showCooldown: ['crosshair', 'hotbar', 'disabled', 'title', 'actionbar', 'false'].includes(profileInput.showCooldown)
      ? profileInput.showCooldown
      : 'crosshair',
    xboxAchievements: Boolean(profileInput.xboxAchievements),
    notes: String(profileInput.notes || '').slice(0, 300),
  };

  const idx = store.profiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    store.profiles[idx] = clean;
  } else {
    store.profiles.push(clean);
  }
  if (!store.activeProfileId) {
    store.activeProfileId = id;
  }
  saveStore(store);
  return { store, profile: clean };
}

function deleteProfile(id) {
  const store = loadStore();
  if (store.profiles.length <= 1) {
    throw new Error('Cannot delete the last remaining server profile.');
  }
  store.profiles = store.profiles.filter((p) => p.id !== id);
  if (store.activeProfileId === id) {
    store.activeProfileId = store.profiles[0].id;
  }
  saveStore(store);
  return store;
}

function setActiveProfile(id) {
  const store = loadStore();
  const exists = store.profiles.find((p) => p.id === id);
  if (!exists) throw new Error('Server profile not found');
  store.activeProfileId = id;
  saveStore(store);
  return { store, profile: exists };
}

function setSelectedJavaPath(javaPath) {
  const store = loadStore();
  store.selectedJavaPath = javaPath || 'auto';
  saveStore(store);
  return store;
}

function setRememberedGamertags(gamertags) {
  const store = loadStore();
  const seen = new Set();
  const clean = [];
  for (const raw of Array.isArray(gamertags) ? gamertags : []) {
    const tag = String(raw || '').trim().slice(0, 32);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(tag);
    }
    if (clean.length >= 20) break;
  }
  store.rememberedGamertags = clean;
  saveStore(store);
  return store;
}

function upsertRelayPreset(presetInput) {
  const store = loadStore();
  const id = presetInput.id || `relay-${crypto.randomBytes(4).toString('hex')}`;
  const clean = {
    id,
    name: String(presetInput.name || 'Remote Geyser Server').trim().slice(0, 64),
    remoteHost: String(presetInput.remoteHost || '').trim(),
    remotePort: Math.min(65535, Math.max(1, Number(presetInput.remotePort) || 19132)),
    localPort: Math.min(65535, Math.max(1024, Number(presetInput.localPort) || 19132)),
    customMotd1: String(presetInput.customMotd1 || 'PS5 LAN Relay').slice(0, 64),
    customMotd2: String(presetInput.customMotd2 || 'Remote Bedrock Server').slice(0, 64),
    overrideMotd: Boolean(presetInput.overrideMotd),
  };
  const idx = store.relayPresets.findIndex((p) => p.id === id);
  if (idx >= 0) store.relayPresets[idx] = clean;
  else store.relayPresets.push(clean);
  saveStore(store);
  return { store, preset: clean };
}

module.exports = {
  loadStore,
  saveStore,
  getActiveProfile,
  upsertProfile,
  deleteProfile,
  setActiveProfile,
  setSelectedJavaPath,
  setRememberedGamertags,
  upsertRelayPreset,
};
