const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { spawn, execFile } = require('child_process');
const yaml = require('js-yaml');
const { RUNTIME_DIR, GEYSER_DIR, PORTABLE_JAVA_DIR } = require('./paths');

const GEYSER_JAR = path.join(GEYSER_DIR, 'Geyser-Standalone.jar');
const GEYSER_CONFIG = path.join(GEYSER_DIR, 'config.yml');
const GEYSER_META = path.join(GEYSER_DIR, 'meta.json');
const FLOODGATE_KEY = path.join(GEYSER_DIR, 'key.pem');
const SAVED_TOKENS_FILE = path.join(GEYSER_DIR, 'saved-refresh-tokens.json');
const EXTENSIONS_DIR = path.join(GEYSER_DIR, 'extensions');
const EXTENSIONS_DISABLED_DIR = path.join(GEYSER_DIR, 'extensions-disabled');
const XBOX_JAR_NAME = 'MCXboxBroadcastExtension.jar';
const XBOX_DOWNLOAD_URL =
  'https://github.com/MCXboxBroadcast/Broadcaster/releases/latest/download/MCXboxBroadcastExtension.jar';

const GEYSER_API_LATEST =
  'https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest';
const FLOODGATE_API_LATEST =
  'https://download.geysermc.org/v2/projects/floodgate/versions/latest/builds/latest';

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function ensureGeyserDir() {
  if (!fs.existsSync(GEYSER_DIR)) {
    fs.mkdirSync(GEYSER_DIR, { recursive: true });
  }
}

class GeyserManager extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.state = 'stopped'; // stopped | starting | running | stopping
    this.startedAt = null;
    this.activeProfile = null;
    this.javaPathInUse = null;
    this.logs = [];
    this.maxLogs = 600;
    this.players = new Map(); // bedrockName -> { bedrockName, javaName, connectedAt }
    this.downloading = false;
    this.downloadingJava = false;
    this.pendingAuthCode = null; // { code, url, detectedAt }
    this.autoRestart = true;
    this.userRequestedStop = false;
    this.crashRestartCount = 0;
    this.lastRememberedGamertags = [];
  }

  appendLog(level, message, source = 'geyser') {
    const clean = stripAnsi(message).replace(/\r$/, '');
    if (!clean.trim()) return;
    const entry = {
      id: Date.now() + Math.random(),
      source,
      level,
      timestamp: new Date().toISOString(),
      message: clean,
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.shift();
    }
    this.emit('log', entry);
    this.parseGeyserLogLine(clean);
  }

  parseGeyserLogLine(line) {
    // Detect startup completion
    if (
      this.state === 'starting' &&
      (line.includes('Started Geyser on') || line.includes('Done ('))
    ) {
      this.state = 'running';
      this.emit('status', this.getStatus());
    }

    // Detect Microsoft OAuth Device Code login prompt (Java login OR MCXboxBroadcast Friend Account)
    const authCodeMatch = line.match(/(?:enter the code|code:)\s+([A-Z0-9-]{6,16})/i);
    if (authCodeMatch && /microsoft\.com\/link|login\.live\.com|xbox|sign in/i.test(line)) {
      const urlMatch = line.match(/(https?:\/\/\S+(?:microsoft\.com|live\.com)\/\S+)/i);
      const isXbox = /mcxboxbroadcast|xbox/i.test(line);
      this.pendingAuthCode = {
        code: authCodeMatch[1].trim(),
        url: (urlMatch ? urlMatch[1] : 'https://www.microsoft.com/link').replace(/[.,)]+$/, ''),
        kind: isXbox ? 'xbox-broadcast' : 'java-login',
        detectedAt: Date.now(),
      };
      this.emit('authCode', this.pendingAuthCode);
      this.emit('status', this.getStatus());
    }

    // Detect player joined Java server:
    // Example: "Steve (logged in as: JavaSteve) has connected to the Java server"
    const joinMatch = line.match(
      /\]\s*([^\s(]+)(?:\s*\(logged in as:\s*([^)]+)\))?\s+has connected to the Java server/i
    );
    if (joinMatch) {
      const bedrockName = joinMatch[1];
      const javaName = joinMatch[2] || bedrockName;
      this.pendingAuthCode = null;
      this.players.set(bedrockName, {
        bedrockName,
        javaName,
        connectedAt: Date.now(),
      });
      this.emit('authCode', null);
      this.emit('status', this.getStatus());
      return;
    }

    // Detect player disconnected:
    // Example: "Steve has disconnected from the Java server because of ..."
    const leaveMatch = line.match(
      /\]\s*([^\s(]+)(?:\s*\([^)]*\))?\s+has disconnected from/i
    );
    if (leaveMatch) {
      const bedrockName = leaveMatch[1];
      if (this.players.delete(bedrockName)) {
        this.emit('status', this.getStatus());
      }
    }
  }

  getInstalledMeta() {
    ensureGeyserDir();
    const jarExists = fs.existsSync(GEYSER_JAR);
    let meta = null;
    if (fs.existsSync(GEYSER_META)) {
      try {
        meta = JSON.parse(fs.readFileSync(GEYSER_META, 'utf8'));
      } catch (_) {}
    }
    const jarSize = jarExists ? fs.statSync(GEYSER_JAR).size : 0;
    return {
      installed: jarExists && jarSize > 100000,
      jarPath: GEYSER_JAR,
      jarSize,
      configExists: fs.existsSync(GEYSER_CONFIG),
      floodgateKeyExists: fs.existsSync(FLOODGATE_KEY),
      hasSavedTokens: fs.existsSync(SAVED_TOKENS_FILE),
      xboxBroadcast: this.getXboxBroadcastStatus(),
      meta,
    };
  }

  getXboxBroadcastStatus() {
    const activeJar = path.join(EXTENSIONS_DIR, XBOX_JAR_NAME);
    const disabledJar = path.join(EXTENSIONS_DISABLED_DIR, XBOX_JAR_NAME);
    const enabled = fs.existsSync(activeJar) && fs.statSync(activeJar).size > 100000;
    const cachedDisabled = fs.existsSync(disabledJar) && fs.statSync(disabledJar).size > 100000;
    return {
      installed: enabled || cachedDisabled,
      enabled,
      restartNeeded: false,
    };
  }

  async enableXboxBroadcast() {
    ensureGeyserDir();
    fs.mkdirSync(EXTENSIONS_DIR, { recursive: true });
    const activeJar = path.join(EXTENSIONS_DIR, XBOX_JAR_NAME);
    const disabledJar = path.join(EXTENSIONS_DISABLED_DIR, XBOX_JAR_NAME);

    if (fs.existsSync(activeJar) && fs.statSync(activeJar).size > 100000) {
      return { ...this.getXboxBroadcastStatus(), restartNeeded: this.state !== 'stopped' };
    }

    if (fs.existsSync(disabledJar) && fs.statSync(disabledJar).size > 100000) {
      fs.renameSync(disabledJar, activeJar);
      this.appendLog('info', 'Enabled MCXboxBroadcast Friend-Session Extension.', 'system');
      this.emit('status', this.getStatus());
      return { ...this.getXboxBroadcastStatus(), restartNeeded: this.state !== 'stopped' };
    }

    this.emit('downloadProgress', {
      target: 'xbox',
      phase: 'downloading',
      percent: 5,
      detail: 'Downloading MCXboxBroadcast Extension...',
    });
    this.appendLog('info', 'Downloading MCXboxBroadcastExtension.jar from official release...', 'system');

    const res = await fetch(XBOX_DOWNLOAD_URL, {
      redirect: 'follow',
      headers: { 'User-Agent': 'PS5JavaBridge/1.1' },
    });
    if (!res.ok || !res.body) {
      this.emit('downloadProgress', { target: 'xbox', phase: 'done', percent: 100 });
      throw new Error(`Failed downloading MCXboxBroadcast (HTTP ${res.status})`);
    }

    const total = Number(res.headers.get('content-length')) || 0;
    const tmp = `${activeJar}.tmp`;
    const out = fs.createWriteStream(tmp);
    let received = 0;
    const reader = res.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        out.write(buf);
        received += buf.length;
        const pct = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 50;
        this.emit('downloadProgress', {
          target: 'xbox',
          phase: 'downloading',
          percent: pct,
          detail: `Downloading MCXboxBroadcast (${(received / (1024 * 1024)).toFixed(1)} MB)...`,
        });
      }
      await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
      fs.renameSync(tmp, activeJar);
      this.emit('downloadProgress', { target: 'xbox', phase: 'done', percent: 100 });
      this.appendLog('info', 'Installed & enabled MCXboxBroadcast Friend-Session Extension!', 'system');
      this.emit('status', this.getStatus());
      return { ...this.getXboxBroadcastStatus(), restartNeeded: this.state !== 'stopped' };
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      this.emit('downloadProgress', { target: 'xbox', phase: 'done', percent: 100 });
      throw err;
    }
  }

  disableXboxBroadcast() {
    const activeJar = path.join(EXTENSIONS_DIR, XBOX_JAR_NAME);
    const disabledJar = path.join(EXTENSIONS_DISABLED_DIR, XBOX_JAR_NAME);
    if (fs.existsSync(activeJar)) {
      fs.mkdirSync(EXTENSIONS_DISABLED_DIR, { recursive: true });
      fs.renameSync(activeJar, disabledJar);
      this.appendLog('info', 'Disabled MCXboxBroadcast Friend-Session Extension.', 'system');
      this.emit('status', this.getStatus());
    }
    return { ...this.getXboxBroadcastStatus(), restartNeeded: this.state !== 'stopped' };
  }

  async fetchLatestMetadata() {
    const [geyserRes, floodgateRes] = await Promise.all([
      fetch(GEYSER_API_LATEST),
      fetch(FLOODGATE_API_LATEST).catch(() => null),
    ]);

    if (!geyserRes.ok) {
      throw new Error(`GeyserMC API returned HTTP ${geyserRes.status}`);
    }
    const geyserData = await geyserRes.json();
    let floodgateData = null;
    if (floodgateRes && floodgateRes.ok) {
      floodgateData = await floodgateRes.json();
    }

    return {
      geyser: {
        version: geyserData.version,
        build: geyserData.build,
        time: geyserData.time,
        changes: (geyserData.changes || []).slice(0, 5),
        sha256: geyserData.downloads?.standalone?.sha256 || null,
        downloadUrl: `https://download.geysermc.org/v2/projects/geyser/versions/${geyserData.version}/builds/${geyserData.build}/downloads/standalone`,
      },
      floodgate: floodgateData
        ? {
            version: floodgateData.version,
            build: floodgateData.build,
            time: floodgateData.time,
            downloads: {
              spigot: `https://download.geysermc.org/v2/projects/floodgate/versions/${floodgateData.version}/builds/${floodgateData.build}/downloads/spigot`,
              velocity: `https://download.geysermc.org/v2/projects/floodgate/versions/${floodgateData.version}/builds/${floodgateData.build}/downloads/velocity`,
              bungeecord: `https://download.geysermc.org/v2/projects/floodgate/versions/${floodgateData.version}/builds/${floodgateData.build}/downloads/bungeecord`,
              fabric: `https://download.geysermc.org/v2/projects/floodgate/versions/${floodgateData.version}/builds/${floodgateData.build}/downloads/fabric`,
              neoforge: `https://download.geysermc.org/v2/projects/floodgate/versions/${floodgateData.version}/builds/${floodgateData.build}/downloads/neoforge`,
            },
          }
        : null,
    };
  }

  async downloadGeyserStandalone() {
    if (this.downloading) {
      throw new Error('GeyserMC download is already in progress.');
    }
    if (this.state !== 'stopped') {
      throw new Error('Stop GeyserMC before updating Geyser-Standalone.jar.');
    }

    this.downloading = true;
    ensureGeyserDir();
    this.emit('downloadProgress', { target: 'geyser', phase: 'metadata', percent: 0 });

    try {
      const latest = await this.fetchLatestMetadata();
      const info = latest.geyser;
      this.appendLog(
        'info',
        `Downloading Geyser-Standalone v${info.version} (build #${info.build})...`,
        'system'
      );

      const res = await fetch(info.downloadUrl);
      if (!res.ok || !res.body) {
        throw new Error(`Failed downloading Geyser-Standalone.jar (HTTP ${res.status})`);
      }

      const totalBytes = Number(res.headers.get('content-length')) || 0;
      const tmpPath = `${GEYSER_JAR}.tmp`;
      const outStream = fs.createWriteStream(tmpPath);
      const hash = crypto.createHash('sha256');
      let received = 0;

      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        hash.update(buf);
        outStream.write(buf);
        received += buf.length;
        const percent = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 50;
        this.emit('downloadProgress', {
          target: 'geyser',
          phase: 'downloading',
          received,
          total: totalBytes,
          percent,
        });
      }

      await new Promise((resolve, reject) => {
        outStream.end((err) => (err ? reject(err) : resolve()));
      });

      const computedSha = hash.digest('hex');
      if (info.sha256 && computedSha.toLowerCase() !== info.sha256.toLowerCase()) {
        fs.unlinkSync(tmpPath);
        throw new Error('SHA-256 verification failed for downloaded Geyser-Standalone.jar!');
      }

      fs.renameSync(tmpPath, GEYSER_JAR);
      fs.writeFileSync(
        GEYSER_META,
        JSON.stringify(
          {
            version: info.version,
            build: info.build,
            time: info.time,
            sha256: computedSha,
            downloadedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      );

      this.emit('downloadProgress', { target: 'geyser', phase: 'done', percent: 100 });
      this.appendLog(
        'info',
        `Installed Geyser-Standalone v${info.version} build #${info.build} (SHA-256 verified).`,
        'system'
      );
      this.emit('status', this.getStatus());
      return this.getInstalledMeta();
    } finally {
      this.downloading = false;
    }
  }

  async downloadPortableJava21() {
    if (this.downloadingJava) {
      throw new Error('Portable Java 21 download is already in progress.');
    }
    if (process.platform !== 'win32') {
      throw new Error('Automatic portable Java 21 installer currently supports Windows x64. Please install OpenJDK 21 via your OS package manager.');
    }

    this.downloadingJava = true;
    fs.mkdirSync(PORTABLE_JAVA_DIR, { recursive: true });
    const zipPath = path.join(PORTABLE_JAVA_DIR, 'temurin21-jre.zip');
    const url =
      'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jre/hotspot/normal/eclipse';

    try {
      this.emit('downloadProgress', { target: 'java', phase: 'downloading', percent: 0 });
      this.appendLog('info', 'Downloading Eclipse Temurin Java 21 JRE (Windows x64)...', 'system');

      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok || !res.body) {
        throw new Error(`Adoptium API returned HTTP ${res.status}`);
      }

      const totalBytes = Number(res.headers.get('content-length')) || 0;
      const outStream = fs.createWriteStream(zipPath);
      let received = 0;
      const reader = res.body.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        outStream.write(buf);
        received += buf.length;
        const percent = totalBytes > 0 ? Math.min(90, Math.round((received / totalBytes) * 90)) : 45;
        this.emit('downloadProgress', {
          target: 'java',
          phase: 'downloading',
          received,
          total: totalBytes,
          percent,
        });
      }

      await new Promise((resolve, reject) => {
        outStream.end((err) => (err ? reject(err) : resolve()));
      });

      this.emit('downloadProgress', { target: 'java', phase: 'extracting', percent: 92 });
      this.appendLog('info', 'Extracting Portable Java 21 JRE...', 'system');

      await new Promise((resolve, reject) => {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${PORTABLE_JAVA_DIR.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 120000 },
          (err) => (err ? reject(err) : resolve())
        );
      });

      try { fs.unlinkSync(zipPath); } catch (_) {}
      this.emit('downloadProgress', { target: 'java', phase: 'done', percent: 100 });
      this.appendLog('info', 'Portable Java 21 JRE installed successfully!', 'system');
      return true;
    } finally {
      this.downloadingJava = false;
    }
  }

  applyProfileToConfig(profile, rememberedGamertags = null) {
    ensureGeyserDir();
    let cfg = {};

    if (fs.existsSync(GEYSER_CONFIG)) {
      try {
        const loaded = yaml.load(fs.readFileSync(GEYSER_CONFIG, 'utf8'));
        if (loaded && typeof loaded === 'object') {
          cfg = loaded;
        }
      } catch (_) {}
    }

    const bedrockPort = Number(profile.bedrockPort) || 19132;
    const transport = profile.transport === 'nethernet' ? 'nethernet' : 'both';
    const webrtcPort = transport === 'both' ? (Number(profile.webrtcPort) || bedrockPort + 1) : 0;

    // Map legacy or UI cooldown values to Geyser v12 cooldown-type
    const cooldownMap = {
      title: 'crosshair',
      crosshair: 'crosshair',
      actionbar: 'hotbar',
      hotbar: 'hotbar',
      false: 'disabled',
      disabled: 'disabled',
    };
    const cooldownType = cooldownMap[profile.showCooldown] || 'crosshair';

    // Native GeyserMC 2.13+ (config-version: 12) schema
    cfg.bedrock = {
      ...(cfg.bedrock || {}),
      address: '0.0.0.0',
      port: bedrockPort,
      'webrtc-port': webrtcPort,
      transport,
      signaling: {
        mode: 'builtin',
        'advertise-addresses': [],
        'stun-discovery': true,
        ...(cfg.bedrock?.signaling || {}),
      },
    };
    // Remove legacy v4 keys if present so Geyser stays cleanly on v12
    delete cfg.bedrock.motd1;
    delete cfg.bedrock.motd2;
    delete cfg.bedrock['server-name'];
    delete cfg.bedrock['clone-remote-port'];
    delete cfg.bedrock['compression-level'];
    delete cfg.bedrock['enable-proxy-protocol'];
    delete cfg.remote;
    delete cfg['floodgate-key-file'];
    delete cfg['max-players'];
    delete cfg['show-cooldown'];
    delete cfg['above-bedrock-nether-building'];
    delete cfg['force-resource-packs'];
    delete cfg['xbox-achievements-enabled'];

    cfg.java = {
      ...(cfg.java || {}),
      address: profile.javaHost || '127.0.0.1',
      port: Number(profile.javaPort) || 25565,
      'auth-type': profile.authType || 'online',
      'forward-hostname': cfg.java?.['forward-hostname'] ?? false,
    };

    cfg.motd = {
      ...(cfg.motd || {}),
      'primary-motd': profile.motd1 || 'PS5 Java Bridge',
      'secondary-motd': profile.motd2 || 'Crossplay Powered by GeyserMC',
      'passthrough-motd': profile.passthroughMotd ?? false,
      'max-players': Number(profile.maxPlayers) || 20,
      'passthrough-player-counts': profile.passthroughPlayerCounts ?? true,
      'ping-passthrough-interval': cfg.motd?.['ping-passthrough-interval'] ?? 3,
    };

    cfg.gameplay = {
      ...(cfg.gameplay || {}),
      'server-name': profile.serverName || profile.name || 'PS5 Java Bridge',
      'cooldown-type': cooldownType,
      'nether-roof-workaround': Boolean(profile.aboveBedrockNether),
      'xbox-achievements-enabled': Boolean(profile.xboxAchievements),
      'force-resource-packs': cfg.gameplay?.['force-resource-packs'] ?? true,
      'enable-integrated-pack': cfg.gameplay?.['enable-integrated-pack'] ?? true,
    };

    cfg.advanced = {
      ...(cfg.advanced || {}),
      'floodgate-key-file': cfg.advanced?.['floodgate-key-file'] || 'key.pem',
    };

    if (Array.isArray(rememberedGamertags)) {
      cfg['saved-user-logins'] =
        rememberedGamertags.length > 0
          ? rememberedGamertags
          : ['ThisExampleUsernameShouldBeLongEnoughToNeverBeAnXboxUsername'];
    }

    cfg['debug-mode'] = cfg['debug-mode'] ?? false;
    cfg['config-version'] = Math.max(12, Number(cfg['config-version']) || 12);

    const dumped = yaml.dump(cfg, { lineWidth: 120, noRefs: true });
    fs.writeFileSync(GEYSER_CONFIG, dumped, 'utf8');
    return dumped;
  }

  clearSavedTokens() {
    if (fs.existsSync(SAVED_TOKENS_FILE)) {
      fs.unlinkSync(SAVED_TOKENS_FILE);
      this.appendLog('info', 'Cleared cached Microsoft refresh tokens (saved-refresh-tokens.json).', 'system');
      this.emit('status', this.getStatus());
      return true;
    }
    return false;
  }

  readRawConfig() {
    ensureGeyserDir();
    if (!fs.existsSync(GEYSER_CONFIG)) return '';
    return fs.readFileSync(GEYSER_CONFIG, 'utf8');
  }

  writeRawConfig(rawYaml) {
    ensureGeyserDir();
    // Validate YAML before saving
    yaml.load(rawYaml);
    fs.writeFileSync(GEYSER_CONFIG, rawYaml, 'utf8');
  }

  saveFloodgateKey(pemContent) {
    ensureGeyserDir();
    const trimmed = String(pemContent || '').trim();
    if (!trimmed) throw new Error('Floodgate key content cannot be empty.');
    fs.writeFileSync(FLOODGATE_KEY, trimmed, 'utf8');
    this.appendLog('info', 'Saved Floodgate key.pem to runtime/geyser/key.pem', 'system');
    this.emit('status', this.getStatus());
  }

  async start(profile, javaPath, rememberedGamertags = []) {
    if (this.state !== 'stopped') {
      throw new Error(`GeyserMC is currently ${this.state}.`);
    }
    const meta = this.getInstalledMeta();
    if (!meta.installed) {
      throw new Error('Geyser-Standalone.jar is not downloaded yet. Click "Download GeyserMC" first.');
    }
    if (!javaPath) {
      throw new Error('No Java 21+ runtime found. Install or download Portable Java 21 in the Runtime tab.');
    }
    if (profile.authType === 'floodgate' && !meta.floodgateKeyExists) {
      this.appendLog(
        'warn',
        'Auth type is "floodgate" but runtime/geyser/key.pem was not found! Copy key.pem from your Java server plugins/floodgate folder.',
        'system'
      );
    }

    this.applyProfileToConfig(profile, rememberedGamertags);
    this.activeProfile = profile;
    this.javaPathInUse = javaPath;
    this.lastRememberedGamertags = rememberedGamertags || [];
    this.userRequestedStop = false;
    this.pendingAuthCode = null;
    this.players.clear();
    this.state = 'starting';
    this.startedAt = Date.now();
    this.emit('status', this.getStatus());

    this.appendLog(
      'info',
      `Starting GeyserMC Standalone for "${profile.name}" (${profile.javaHost}:${profile.javaPort} | auth=${profile.authType} | Bedrock UDP ${profile.bedrockPort})...`,
      'system'
    );

    const args = ['-Xms256M', '-Xmx1024M', '-jar', GEYSER_JAR, 'nogui'];
    const child = spawn(javaPath, args, {
      cwd: GEYSER_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const lower = line.toLowerCase();
        const level = lower.includes('error') || lower.includes('severe')
          ? 'error'
          : lower.includes('warn')
          ? 'warn'
          : 'info';
        this.appendLog(level, line, 'geyser');
      }
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || '';
      for (const line of lines) {
        this.appendLog('error', line, 'geyser');
      }
    });

    child.on('error', (err) => {
      this.appendLog('error', `Failed to launch Java process: ${err.message}`, 'system');
      this.proc = null;
      this.state = 'stopped';
      this.startedAt = null;
      this.players.clear();
      this.emit('status', this.getStatus());
    });

    child.on('exit', (code, signal) => {
      const wasUnexpected = !this.userRequestedStop && code !== 0;
      this.appendLog(
        code === 0 ? 'info' : 'warn',
        `GeyserMC exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
        'system'
      );
      this.proc = null;
      this.state = 'stopped';
      this.startedAt = null;
      this.pendingAuthCode = null;
      this.players.clear();
      this.emit('status', this.getStatus());

      // Auto-restart watchdog on unexpected crash
      if (wasUnexpected && this.autoRestart && this.activeProfile && this.javaPathInUse && this.crashRestartCount < 5) {
        this.crashRestartCount++;
        const delayMs = Math.min(10000, 2500 * this.crashRestartCount);
        this.appendLog(
          'warn',
          `Watchdog: GeyserMC stopped unexpectedly. Auto-restarting in ${(delayMs / 1000).toFixed(1)}s (attempt ${this.crashRestartCount}/5)...`,
          'system'
        );
        setTimeout(() => {
          if (this.state === 'stopped' && !this.userRequestedStop) {
            this.start(this.activeProfile, this.javaPathInUse, this.lastRememberedGamertags).catch((e) => {
              this.appendLog('error', `Watchdog restart failed: ${e.message}`, 'system');
            });
          }
        }, delayMs);
      } else {
        this.crashRestartCount = 0;
      }
    });

    return this.getStatus();
  }

  sendCommand(command) {
    if (!this.proc || !this.proc.stdin || this.state === 'stopped') {
      throw new Error('GeyserMC is not running.');
    }
    const clean = String(command || '').trim();
    if (!clean) return;
    this.appendLog('cmd', `> ${clean}`, 'console');
    this.proc.stdin.write(`${clean}\n`);
  }

  async stop() {
    this.userRequestedStop = true;
    this.crashRestartCount = 0;
    this.pendingAuthCode = null;
    if (!this.proc || this.state === 'stopped') {
      this.state = 'stopped';
      this.emit('status', this.getStatus());
      return this.getStatus();
    }

    this.state = 'stopping';
    this.emit('status', this.getStatus());
    this.appendLog('info', 'Stopping GeyserMC Standalone gracefully...', 'system');

    const procRef = this.proc;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };

      procRef.once('exit', done);

      try {
        procRef.stdin.write('geyser stop\n');
      } catch (_) {}

      const killTimer = setTimeout(() => {
        if (!settled) {
          this.appendLog('warn', 'Force-terminating GeyserMC process after timeout.', 'system');
          try { procRef.kill('SIGKILL'); } catch (_) {}
          done();
        }
      }, 6000);
    });

    this.proc = null;
    this.state = 'stopped';
    this.startedAt = null;
    this.players.clear();
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  clearLogs() {
    this.logs = [];
  }

  getStatus() {
    return {
      state: this.state,
      running: this.state === 'running' || this.state === 'starting',
      startedAt: this.startedAt,
      activeProfile: this.activeProfile,
      javaPathInUse: this.javaPathInUse,
      players: Array.from(this.players.values()),
      pendingAuthCode: this.pendingAuthCode,
      autoRestart: this.autoRestart,
      installedMeta: this.getInstalledMeta(),
      downloading: this.downloading,
      downloadingJava: this.downloadingJava,
    };
  }
}

module.exports = {
  GeyserManager,
  GEYSER_DIR,
  GEYSER_CONFIG,
  FLOODGATE_KEY,
};
