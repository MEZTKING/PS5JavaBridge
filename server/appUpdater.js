const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { execFile, spawn } = require('child_process');
const { APP_ROOT, DATA_DIR, RUNTIME_DIR, IS_PACKAGED } = require('./paths');

const PKG_PATH = path.join(APP_ROOT, 'package.json');
const STATE_PATH = path.join(DATA_DIR, 'updater-state.json');
const STAGING_DIR = path.join(RUNTIME_DIR, '.update-staging');

const PRESERVED_TOP_LEVEL = new Set([
  'data',
  'runtime',
  'node_modules',
  '.git',
]);

function readPkg() {
  return JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
}

function loadUpdaterState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    }
  } catch (_) {}
  return {
    channel: 'releases', // 'releases' | 'main'
    installedSha: null,
    lastCheckedAt: null,
    lastUpdatedAt: null,
  };
}

function saveUpdaterState(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2), 'utf8');
}

function parseSemver(v) {
  const clean = String(v || '').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function execAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: APP_ROOT, timeout: 60000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').trim();
        return reject(new Error(detail));
      }
      resolve({ stdout: (stdout || '').trim(), stderr: (stderr || '').trim() });
    });
  });
}

async function getLocalGitInfo() {
  if (!fs.existsSync(path.join(APP_ROOT, '.git'))) {
    return { isGitRepo: false, sha: null, shortSha: null, branch: null };
  }
  try {
    const [shaRes, branchRes] = await Promise.all([
      execAsync('git', ['rev-parse', 'HEAD']),
      execAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
    ]);
    return {
      isGitRepo: true,
      sha: shaRes.stdout,
      shortSha: shaRes.stdout.slice(0, 7),
      branch: branchRes.stdout,
    };
  } catch (_) {
    return { isGitRepo: false, sha: null, shortSha: null, branch: null };
  }
}

function copyRecursiveOverwrite(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursiveOverwrite(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

class AppUpdater extends EventEmitter {
  constructor() {
    super();
    this.updating = false;
    this.lastCheckResult = null;
  }

  getRepoConfig() {
    const pkg = readPkg();
    const u = pkg.updater || {};
    const state = loadUpdaterState();
    return {
      owner: u.owner || 'MEZTKING',
      repo: u.repo || 'PS5JavaBridge',
      branch: u.branch || 'main',
      channel: state.channel || u.channel || 'releases',
      currentVersion: pkg.version || '1.0.0',
      repoUrl: `https://github.com/${u.owner || 'MEZTKING'}/${u.repo || 'PS5JavaBridge'}`,
    };
  }

  setChannel(channel) {
    if (!['releases', 'main'].includes(channel)) {
      throw new Error('Channel must be "releases" or "main".');
    }
    const st = loadUpdaterState();
    st.channel = channel;
    saveUpdaterState(st);
    return this.getRepoConfig();
  }

  log(level, message) {
    this.emit('log', {
      source: 'updater',
      level,
      timestamp: new Date().toISOString(),
      message,
    });
  }

  async githubJson(endpoint) {
    const res = await fetch(`https://api.github.com${endpoint}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'PS5JavaBridge-Updater/1.0',
      },
    });
    if (res.status === 404) {
      return { notFound: true, status: 404 };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitHub API HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    return { notFound: false, data: await res.json() };
  }

  async checkForUpdates(overrideChannel = null) {
    const cfg = this.getRepoConfig();
    const channel = overrideChannel || cfg.channel;
    const gitInfo = await getLocalGitInfo();
    const savedState = loadUpdaterState();
    const localSha = gitInfo.sha || savedState.installedSha || null;

    const [releaseRes, commitRes] = await Promise.all([
      this.githubJson(`/repos/${cfg.owner}/${cfg.repo}/releases/latest`),
      this.githubJson(`/repos/${cfg.owner}/${cfg.repo}/commits/${cfg.branch}`),
    ]);

    const latestRelease =
      !releaseRes.notFound && releaseRes.data
        ? {
            tagName: releaseRes.data.tag_name,
            version: String(releaseRes.data.tag_name || '').replace(/^v/i, ''),
            name: releaseRes.data.name || releaseRes.data.tag_name,
            body: releaseRes.data.body || '',
            publishedAt: releaseRes.data.published_at,
            htmlUrl: releaseRes.data.html_url,
            zipballUrl: releaseRes.data.zipball_url,
            targetCommitish: releaseRes.data.target_commitish,
            exeAsset: Array.isArray(releaseRes.data.assets)
              ? releaseRes.data.assets.find((a) => /\.exe$/i.test(a.name)) || null
              : null,
          }
        : null;

    const latestCommit =
      !commitRes.notFound && commitRes.data
        ? {
            sha: commitRes.data.sha,
            shortSha: String(commitRes.data.sha || '').slice(0, 7),
            message: commitRes.data.commit?.message || '',
            author: commitRes.data.commit?.author?.name || commitRes.data.author?.login || 'GitHub',
            date: commitRes.data.commit?.author?.date || null,
            htmlUrl: commitRes.data.html_url,
            zipballUrl: `https://api.github.com/repos/${cfg.owner}/${cfg.repo}/zipball/${commitRes.data.sha}`,
          }
        : null;

    let updateAvailable = false;
    let updateSummary = 'Up to date';
    let targetRef = null;
    let targetLabel = null;
    let zipballUrl = null;
    let releaseNotes = '';

    if (channel === 'releases' && latestRelease) {
      const cmp = compareSemver(latestRelease.version, cfg.currentVersion);
      updateAvailable = cmp > 0;
      targetRef = latestRelease.tagName;
      targetLabel = `v${latestRelease.version}`;
      zipballUrl = latestRelease.zipballUrl;
      releaseNotes = latestRelease.body || `Release ${latestRelease.tagName}`;
      updateSummary = updateAvailable
        ? `New release ${latestRelease.tagName} is available (installed: v${cfg.currentVersion})`
        : `You are running the latest release (v${cfg.currentVersion})`;
    } else if (latestCommit) {
      updateAvailable = Boolean(localSha && latestCommit.sha && localSha !== latestCommit.sha);
      targetRef = latestCommit.sha;
      targetLabel = `${cfg.branch}@${latestCommit.shortSha}`;
      zipballUrl = latestCommit.zipballUrl;
      releaseNotes = latestCommit.message;
      updateSummary = updateAvailable
        ? `New commit on ${cfg.branch} (${latestCommit.shortSha}) available`
        : localSha
        ? `Up to date with ${cfg.branch} (${latestCommit.shortSha})`
        : `Latest ${cfg.branch} commit is ${latestCommit.shortSha}`;
    } else {
      updateSummary = `Repository ${cfg.owner}/${cfg.repo} has no releases or commits yet.`;
    }

    savedState.lastCheckedAt = new Date().toISOString();
    saveUpdaterState(savedState);

    this.lastCheckResult = {
      ...cfg,
      channel,
      isGitRepo: gitInfo.isGitRepo,
      localSha,
      localShortSha: localSha ? localSha.slice(0, 7) : null,
      latestRelease,
      latestCommit,
      updateAvailable,
      updateSummary,
      targetRef,
      targetLabel,
      zipballUrl,
      releaseNotes,
      updating: this.updating,
      checkedAt: savedState.lastCheckedAt,
      lastUpdatedAt: savedState.lastUpdatedAt,
    };

    this.emit('status', this.lastCheckResult);
    return this.lastCheckResult;
  }

  async applyUpdate({ channel = null, force = false } = {}) {
    if (this.updating) {
      throw new Error('An app update is already in progress.');
    }

    this.updating = true;
    const oldPkgRaw = fs.readFileSync(PKG_PATH, 'utf8');
    const emitProg = (phase, percent, detail = '') => {
      this.emit('progress', { target: 'app', phase, percent, detail });
    };

    try {
      emitProg('checking', 5, 'Checking GitHub repository...');
      const check = await this.checkForUpdates(channel);

      if (!check.targetRef) {
        throw new Error(`No update target found on ${check.owner}/${check.repo}.`);
      }
      if (!check.updateAvailable && !force) {
        emitProg('done', 100, 'Already up to date');
        return { updated: false, message: check.updateSummary, check };
      }

      this.log('info', `Starting in-app update from ${check.owner}/${check.repo} (${check.targetLabel})...`);

      // Method 0: Packaged Windows Portable .exe self-updater
      if (IS_PACKAGED && process.platform === 'win32') {
        const exeAsset = check.latestRelease?.exeAsset;
        if (!exeAsset || !exeAsset.browser_download_url) {
          throw new Error('Latest release does not include a Windows .exe update package yet.');
        }

        const dlPath = path.join(os.tmpdir(), `PS5JavaBridge-update-${Date.now()}.exe`);
        emitProg('downloading', 15, `Downloading ${check.targetLabel} Windows app...`);
        const res = await fetch(exeAsset.browser_download_url, {
          redirect: 'follow',
          headers: { 'User-Agent': 'PS5JavaBridge-Updater/1.1' },
        });
        if (!res.ok || !res.body) {
          throw new Error(`Failed downloading app update (HTTP ${res.status})`);
        }
        const total = Number(res.headers.get('content-length')) || exeAsset.size || 0;
        const out = fs.createWriteStream(dlPath);
        let received = 0;
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          out.write(buf);
          received += buf.length;
          const pct = total > 0 ? Math.min(96, 15 + Math.round((received / total) * 80)) : 55;
          emitProg('downloading', pct, `Downloaded ${(received / (1024 * 1024)).toFixed(1)} MB...`);
        }
        await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));

        const currentExe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
        const batPath = path.join(os.tmpdir(), `ps5jb-swap-${Date.now()}.cmd`);
        const batContent = [
          '@echo off',
          'ping 127.0.0.1 -n 3 > nul',
          `copy /Y "${dlPath}" "${currentExe}" > nul`,
          'if errorlevel 1 (',
          `  start "" "${dlPath}"`,
          ') else (',
          `  del /F /Q "${dlPath}" > nul 2>&1`,
          `  start "" "${currentExe}"`,
          ')',
          `del /F /Q "%~f0" > nul 2>&1`,
        ].join('\r\n');
        fs.writeFileSync(batPath, batContent, 'utf8');

        emitProg('done', 100, `Update ${check.targetLabel} ready — restarting...`);
        return {
          updated: true,
          method: 'portable-exe',
          swapScript: batPath,
          newVersion: check.latestRelease.version,
          targetLabel: check.targetLabel,
        };
      }

      let methodUsed = 'zipball';
      const gitInfo = await getLocalGitInfo();

      // Method A: Clean Git update if this is a git repo pointing to GitHub
      if (gitInfo.isGitRepo) {
        try {
          methodUsed = 'git';
          emitProg('fetching', 25, `Fetching ${check.targetLabel} via Git...`);
          this.log('info', 'Fetching latest commits & tags from GitHub...');
          await execAsync('git', ['fetch', 'origin', '--tags', '--prune']);

          emitProg('applying', 55, `Applying ${check.targetLabel}...`);
          if (check.channel === 'releases' && check.latestRelease?.tagName) {
            await execAsync('git', ['checkout', '--force', check.latestRelease.tagName]);
          } else {
            await execAsync('git', ['checkout', check.branch]);
            await execAsync('git', ['reset', '--hard', `origin/${check.branch}`]);
          }
          this.log('info', `Git updated cleanly to ${check.targetLabel} (data/ & runtime/ preserved).`);
        } catch (gitErr) {
          this.log('warn', `Git update fell back to GitHub zipball: ${gitErr.message}`);
          methodUsed = 'zipball';
        }
      }

      // Method B: Zipball download (works on non-git installs too!)
      if (methodUsed === 'zipball') {
        if (!check.zipballUrl) {
          throw new Error('No GitHub zipball URL available for this update.');
        }

        fs.rmSync(STAGING_DIR, { recursive: true, force: true });
        fs.mkdirSync(STAGING_DIR, { recursive: true });
        const zipFile = path.join(STAGING_DIR, 'update.zip');
        const extractDir = path.join(STAGING_DIR, 'extracted');

        emitProg('downloading', 20, `Downloading ${check.targetLabel} from GitHub...`);
        this.log('info', `Downloading release archive from ${check.zipballUrl}...`);

        const res = await fetch(check.zipballUrl, {
          redirect: 'follow',
          headers: { 'User-Agent': 'PS5JavaBridge-Updater/1.0' },
        });
        if (!res.ok || !res.body) {
          throw new Error(`Failed downloading GitHub archive (HTTP ${res.status})`);
        }

        const total = Number(res.headers.get('content-length')) || 0;
        const out = fs.createWriteStream(zipFile);
        let received = 0;
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          out.write(buf);
          received += buf.length;
          const pct = total > 0 ? Math.min(55, 20 + Math.round((received / total) * 35)) : 40;
          emitProg('downloading', pct, `Downloaded ${(received / 1024).toFixed(0)} KB...`);
        }
        await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));

        emitProg('extracting', 62, 'Extracting update package...');
        fs.mkdirSync(extractDir, { recursive: true });
        if (process.platform === 'win32') {
          await execAsync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ]);
        } else {
          await execAsync('unzip', ['-qo', zipFile, '-d', extractDir]);
        }

        const entries = fs.readdirSync(extractDir, { withFileTypes: true });
        const topDir = entries.find((e) => e.isDirectory());
        if (!topDir) throw new Error('Extracted GitHub zipball is empty.');
        const sourceRoot = path.join(extractDir, topDir.name);

        emitProg('applying', 74, 'Copying updated files (preserving data/ & runtime/)...');
        for (const item of fs.readdirSync(sourceRoot)) {
          if (PRESERVED_TOP_LEVEL.has(item)) continue;
          copyRecursiveOverwrite(path.join(sourceRoot, item), path.join(APP_ROOT, item));
        }

        fs.rmSync(STAGING_DIR, { recursive: true, force: true });
        this.log('info', `Applied update ${check.targetLabel} via GitHub zipball.`);
      }

      // Re-run npm install only if dependencies changed
      const newPkgRaw = fs.readFileSync(PKG_PATH, 'utf8');
      const oldDeps = JSON.stringify(JSON.parse(oldPkgRaw).dependencies || {});
      const newDeps = JSON.stringify(JSON.parse(newPkgRaw).dependencies || {});
      if (oldDeps !== newDeps) {
        emitProg('dependencies', 86, 'Installing updated npm dependencies...');
        this.log('info', 'package.json dependencies changed — running npm install --omit=dev...');
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        await execAsync(npmCmd, ['install', '--omit=dev'], { timeout: 120000 });
      }

      // Persist installed commit SHA & timestamp
      const saved = loadUpdaterState();
      saved.installedSha = check.latestCommit?.sha || saved.installedSha;
      saved.lastUpdatedAt = new Date().toISOString();
      saveUpdaterState(saved);

      const newPkg = readPkg();
      emitProg('done', 100, `Updated to v${newPkg.version}!`);
      this.log('info', `PS5JavaBridge updated to v${newPkg.version} (${check.targetLabel}).`);

      return {
        updated: true,
        method: methodUsed,
        newVersion: newPkg.version,
        targetLabel: check.targetLabel,
      };
    } finally {
      this.updating = false;
    }
  }

  scheduleSelfRestart(cleanupFn, swapScript = null) {
    this.log('info', 'Restarting PS5JavaBridge to load updated version...');
    setTimeout(async () => {
      try {
        if (cleanupFn) await cleanupFn();
      } catch (_) {}

      if (swapScript && process.platform === 'win32') {
        const child = spawn('cmd.exe', ['/c', swapScript], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
        process.exit(0);
        return;
      }

      // Spawn a tiny delayed bootstrapper so the port is freed before the new server binds
      const entryScript = path.join(APP_ROOT, 'server', 'index.js');
      const delayBoot = `setTimeout(() => { require(${JSON.stringify(entryScript)}); }, 1200);`;
      const child = spawn(process.execPath, ['-e', delayBoot], {
        cwd: APP_ROOT,
        detached: true,
        stdio: 'ignore',
        env: process.env,
        windowsHide: true,
      });
      child.unref();
      process.exit(0);
    }, 600);
  }
}

module.exports = { AppUpdater };
