const state = {
  overview: null,
  latestGeyser: null,
  updaterInfo: null,
  restartingForUpdate: false,
  logs: [],
  logFilter: '',
  lastJavaPing: null,
  lastBedrockPing: null,
  ws: null,
};

const VIEW_META = {
  dashboard: {
    title: 'Bridge Control',
    subtitle: 'Translate PlayStation 5 Bedrock traffic to Java Edition via GeyserMC',
  },
  profiles: {
    title: 'Java Server Profiles',
    subtitle: 'Configure target Java Edition servers, auth modes, and Floodgate keys',
  },
  relay: {
    title: 'PS5 LAN Relay (Phantom Mode)',
    subtitle: 'Broadcast any remote GeyserMC/Bedrock server onto your PS5 LAN Games list',
  },
  guide: {
    title: 'PS5 & DNS Setup Guide',
    subtitle: 'Connect your PlayStation 5 via LAN Auto-Discovery, Custom DNS, or Floodgate',
  },
  console: {
    title: 'Console & Network Diagnostics',
    subtitle: 'Real-time GeyserMC output, command prompt, and TCP/UDP protocol testers',
  },
  runtime: {
    title: 'Updates & Runtime',
    subtitle: 'GitHub self-updater, GeyserMC Standalone builds, and Java 21+ runtime management',
  },
};

// --- Helpers ---
function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(message, type = 'info') {
  const box = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}: ${text}`, 'success');
  } catch (_) {
    toast('Clipboard copy blocked — please select and copy manually.', 'error');
  }
}

function formatUptime(startedAt) {
  if (!startedAt) return '--:--';
  const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h > 0
    ? `${h}h ${String(m).padStart(2, '0')}m`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// --- Navigation ---
function switchView(viewName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  const meta = VIEW_META[viewName] || VIEW_META.dashboard;
  $('pageTitle').textContent = meta.title;
  $('pageSubtitle').textContent = meta.subtitle;

  if (viewName === 'runtime' || viewName === 'guide') {
    if (!state.latestGeyser) fetchLatestGeyser();
  }
}

// --- Rendering ---
function renderOverview() {
  const ov = state.overview;
  if (!ov) return;

  const { store, activeProfile, geyser, relay, network, firewall, resolvedJava, java } = ov;

  // Sidebar & Guide LAN IPs
  $('sidebarLanIp').textContent = network.primaryIp;
  document.querySelectorAll('.lan-ip-inline').forEach((el) => {
    el.textContent = network.primaryIp;
  });
  $('firewallCmdBox').textContent = ov.firewallCommand || '';
  if (activeProfile) {
    $('guideMotdName').textContent = activeProfile.motd1 || activeProfile.name;
  }

  // Global status pill & top toggle button
  const pill = $('globalStatusPill');
  const pillText = $('globalStatusText');
  const toggleBtn = $('topToggleBtn');
  pill.className = 'status-pill';

  if (geyser.state === 'running') {
    pill.classList.add('running');
    pillText.textContent = 'Bridge Live (PS5 Ready)';
    toggleBtn.textContent = 'Stop Bridge';
    toggleBtn.className = 'btn btn-danger';
    toggleBtn.disabled = false;
  } else if (geyser.state === 'starting') {
    pill.classList.add('starting');
    pillText.textContent = 'Starting GeyserMC...';
    toggleBtn.textContent = 'Stop Bridge';
    toggleBtn.className = 'btn btn-danger';
    toggleBtn.disabled = false;
  } else if (geyser.state === 'stopping') {
    pill.classList.add('starting');
    pillText.textContent = 'Stopping...';
    toggleBtn.textContent = 'Stopping...';
    toggleBtn.disabled = true;
  } else {
    pill.classList.add('stopped');
    pillText.textContent = 'Bridge Stopped';
    toggleBtn.textContent = 'Start Bridge';
    toggleBtn.className = 'btn btn-primary';
    toggleBtn.disabled = false;
  }

  // Quick profile selector
  const select = $('quickProfileSelect');
  select.innerHTML = store.profiles
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}" ${p.id === store.activeProfileId ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.javaHost)}:${p.javaPort})</option>`
    )
    .join('');

  // Pipeline Diagram
  const geyserLive = geyser.state === 'running';
  $('nodeGeyser').className = `pipe-node center-node ${geyserLive ? 'online' : ''}`;
  $('pipeGeyserMeta').textContent =
    geyser.state === 'running'
      ? `Online • ${geyser.players.length} player(s)`
      : geyser.state === 'starting'
      ? 'Booting GeyserMC...'
      : geyser.installedMeta.installed
      ? 'Stopped (Ready)'
      : 'Geyser JAR Not Installed';
  $('pipeGeyserSub').textContent = `${network.primaryIp}:${activeProfile?.bedrockPort || 19132}`;

  $('linkLeft').className = `pipe-link ${geyserLive ? 'active' : ''}`;
  $('linkRight').className = `pipe-link ${geyserLive && state.lastJavaPing?.online ? 'active' : ''}`;

  $('pipePs5Sub').textContent = `UDP LAN :${activeProfile?.bedrockPort || 19132}`;
  $('nodePs5').className = `pipe-node ${state.lastBedrockPing?.online || geyserLive ? 'online' : ''}`;
  $('pipePs5Meta').textContent = state.lastBedrockPing?.online
    ? `Discoverable (${state.lastBedrockPing.latencyMs}ms)`
    : geyserLive
    ? 'Broadcasting on LAN'
    : 'Friends → LAN Games';

  $('pipeJavaTitle').textContent = activeProfile?.name || 'Java Server';
  $('pipeJavaSub').textContent = `${activeProfile?.javaHost || '127.0.0.1'}:${activeProfile?.javaPort || 25565}`;
  if (state.lastJavaPing && state.lastJavaPing.host === activeProfile?.javaHost) {
    $('nodeJava').className = `pipe-node ${state.lastJavaPing.online ? 'online' : 'error'}`;
    $('pipeJavaMeta').textContent = state.lastJavaPing.online
      ? `Online • ${state.lastJavaPing.version} (${state.lastJavaPing.latencyMs}ms)`
      : `Unreachable`;
  } else {
    $('nodeJava').className = 'pipe-node';
    $('pipeJavaMeta').textContent = 'Click "Ping Java Target" to verify';
  }

  // Stats
  $('statAuthMode').textContent = activeProfile?.authType || 'online';
  $('statBedrockPort').textContent = activeProfile?.bedrockPort || 19132;
  $('statUptime').textContent = formatUptime(geyser.startedAt);
  $('playerCountBadge').textContent = `${geyser.players.length} Online`;

  // Connected Players
  if (geyser.players.length > 0) {
    $('playersList').innerHTML = geyser.players
      .map(
        (pl) => `
        <div class="player-row">
          <div>
            <strong>${escapeHtml(pl.bedrockName)}</strong>
            <div class="muted">Java Account: ${escapeHtml(pl.javaName)}</div>
          </div>
          <span class="tag green">Connected</span>
        </div>`
      )
      .join('');
  } else {
    $('playersList').innerHTML = `
      <div class="empty-state">
        ${
          geyserLive
            ? `Bridge is live! On your PS5 open <strong>Play → Friends → LAN Games</strong> and join <strong>${escapeHtml(activeProfile?.motd1 || 'PS5 Java Bridge')}</strong>.`
            : 'No PS5 / Bedrock players connected yet. Start the bridge and open <strong>Play → Friends → LAN Games</strong> on your PS5.'
        }
      </div>`;
  }

  // Readiness Checklist
  const checks = [];
  if (resolvedJava && resolvedJava.compatible) {
    checks.push({
      status: 'ok',
      title: `Java ${resolvedJava.major} Detected (${resolvedJava.version})`,
      desc: `${resolvedJava.source} — Compatible with GeyserMC 2.x`,
    });
  } else {
    checks.push({
      status: 'err',
      title: 'Java 21+ Required',
      desc: 'No compatible Java 21+ runtime selected. Download Portable Java 21 in the Geyser & Java tab.',
    });
  }

  if (geyser.installedMeta.installed) {
    const v = geyser.installedMeta.meta;
    checks.push({
      status: 'ok',
      title: `GeyserMC Standalone Ready${v ? ` (v${v.version} #${v.build})` : ''}`,
      desc: 'Installed in runtime/geyser/Geyser-Standalone.jar',
    });
  } else {
    checks.push({
      status: 'warn',
      title: 'GeyserMC Standalone Not Downloaded',
      desc: 'Click "Download GeyserMC" below to fetch the official build automatically.',
    });
  }

  if (activeProfile?.authType === 'floodgate') {
    checks.push({
      status: geyser.installedMeta.floodgateKeyExists ? 'ok' : 'warn',
      title: geyser.installedMeta.floodgateKeyExists
        ? 'Floodgate key.pem Installed'
        : 'Floodgate key.pem Missing',
      desc: geyser.installedMeta.floodgateKeyExists
        ? 'PS5 players can join without a paid Java Edition account.'
        : 'Paste plugins/floodgate/key.pem from your Java server in the Java Servers tab.',
    });
  }

  checks.push({
    status: firewall?.hasRule ? 'ok' : 'warn',
    title: firewall?.hasRule
      ? `Windows Firewall UDP ${activeProfile?.bedrockPort || 19132} Allowed`
      : `Verify Windows Firewall Allows UDP ${activeProfile?.bedrockPort || 19132}`,
    desc: firewall?.hasRule
      ? `Matched rule: ${firewall.matchedRules[0]}`
      : 'If your PS5 cannot see the LAN game, run the Firewall PowerShell command in PS5 & DNS Setup.',
  });

  $('readinessChecklist').innerHTML = checks
    .map(
      (c) => `
      <li class="check-item">
        <span class="check-badge ${c.status}">${c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✕'}</span>
        <div class="check-text">
          <strong>${escapeHtml(c.title)}</strong>
          <span>${escapeHtml(c.desc)}</span>
        </div>
      </li>`
    )
    .join('');

  // Quick action buttons for missing dependencies
  const quickFixes = [];
  if (!geyser.installedMeta.installed) {
    quickFixes.push(
      `<button class="btn btn-primary btn-sm" id="quickDownloadGeyserBtn">Download GeyserMC Standalone</button>`
    );
  }
  if (!resolvedJava || !resolvedJava.compatible) {
    quickFixes.push(
      `<button class="btn btn-secondary btn-sm" id="quickDownloadJavaBtn">Download Portable Java 21</button>`
    );
  }
  $('quickInstallRow').innerHTML = quickFixes.join('');
  $('quickDownloadGeyserBtn')?.addEventListener('click', downloadGeyser);
  $('quickDownloadJavaBtn')?.addEventListener('click', downloadPortableJava);

  // Profiles Grid
  renderProfiles(store);

  // Floodgate key badge
  const fgBadge = $('floodgateKeyBadge');
  if (geyser.installedMeta.floodgateKeyExists) {
    fgBadge.textContent = 'key.pem Installed';
    fgBadge.className = 'status-tag ok';
  } else {
    fgBadge.textContent = 'Not Uploaded';
    fgBadge.className = 'status-tag warn';
  }

  // Relay status
  renderRelay(relay);

  // Java runtimes list
  renderJavaList(java, store.selectedJavaPath, resolvedJava);

  // Installed Geyser badge
  const gTag = $('geyserInstallTag');
  if (geyser.installedMeta.installed) {
    gTag.textContent = 'Installed';
    gTag.className = 'status-tag ok';
  } else {
    gTag.textContent = 'Not Installed';
    gTag.className = 'status-tag warn';
  }
  renderGeyserRuntimeCard();

  if (ov.updater && !state.updaterInfo) {
    state.updaterInfo = ov.updater;
    renderAppUpdater();
  }
}

function renderAppUpdater() {
  const u = state.updaterInfo;
  if (!u) return;

  const ver = `v${u.currentVersion || '1.0.0'}`;
  $('sidebarAppVersion').textContent = ver;
  $('updCurrentVersion').textContent = ver;

  if (u.repoUrl) {
    $('sidebarRepoLink').href = u.repoUrl;
    $('updaterRepoAnchor').href = u.repoUrl;
    $('updaterRepoAnchor').textContent = `${u.owner}/${u.repo}`;
  }

  $('updLocalSha').textContent = u.localShortSha || (u.isGitRepo ? 'git' : 'archive');
  if (u.channel) {
    $('updChannelSelect').value = u.channel;
  }

  const latestLabel = u.targetLabel || (u.latestRelease ? u.latestRelease.tagName : u.latestCommit?.shortSha) || '—';
  $('updLatestVersion').textContent = latestLabel;

  const badge = $('appUpdaterBadge');
  const installBtn = $('installAppUpdateBtn');
  const banner = $('appUpdateBanner');
  const navBadge = $('navUpdateBadge');

  if (u.error) {
    badge.textContent = 'Check Failed';
    badge.className = 'status-tag warn';
    $('appUpdateNotes').textContent = `Could not check GitHub (${u.owner}/${u.repo}): ${u.error}`;
    installBtn.disabled = true;
    banner.classList.add('hidden');
    navBadge.classList.add('hidden');
    return;
  }

  if (u.updateAvailable) {
    badge.textContent = `Update Ready (${latestLabel})`;
    badge.className = 'status-tag ok';
    installBtn.disabled = false;
    installBtn.textContent = `Install ${latestLabel} & Restart`;
    banner.classList.remove('hidden');
    navBadge.classList.remove('hidden');
    $('appUpdateBannerTitle').textContent = u.updateSummary || `New version ${latestLabel} available on GitHub!`;
  } else {
    badge.textContent = 'Up to Date';
    badge.className = 'status-tag ok';
    installBtn.disabled = true;
    installBtn.textContent = 'Up to Date';
    banner.classList.add('hidden');
    navBadge.classList.add('hidden');
  }

  const notesLines = [`<strong>Status:</strong> ${escapeHtml(u.updateSummary || 'Checked')}`];
  if (u.latestRelease) {
    notesLines.push(
      `<strong>Latest Release:</strong> <a class="inline-link" href="${escapeHtml(u.latestRelease.htmlUrl)}" target="_blank" rel="noopener">${escapeHtml(u.latestRelease.name || u.latestRelease.tagName)}</a>`
    );
  }
  if (u.latestCommit) {
    const firstLine = String(u.latestCommit.message || '').split(/\r?\n/)[0];
    notesLines.push(
      `<strong>Latest Commit (${escapeHtml(u.branch || 'main')}):</strong> <code>${escapeHtml(u.latestCommit.shortSha)}</code> — ${escapeHtml(firstLine)}`
    );
  }
  if (u.releaseNotes && u.channel === 'releases') {
    notesLines.push(`<div style="margin-top:6px;white-space:pre-wrap;color:#cbd5e1;">${escapeHtml(u.releaseNotes)}</div>`);
  }
  $('appUpdateNotes').innerHTML = notesLines.join('<br/>');
}

async function checkAppUpdates(silent = false) {
  try {
    if (!silent) $('appUpdaterBadge').textContent = 'Checking...';
    const info = await api('/api/updater/status?check=1');
    state.updaterInfo = info;
    renderAppUpdater();
    if (!silent) {
      toast(info.updateSummary || 'Checked GitHub for updates.', info.updateAvailable ? 'success' : 'info');
    }
  } catch (err) {
    state.updaterInfo = { ...(state.updaterInfo || {}), error: err.message };
    renderAppUpdater();
    if (!silent) toast(`Update check failed: ${err.message}`, 'error');
  }
}

async function installAppUpdate(force = false) {
  const channel = $('updChannelSelect').value;
  try {
    $('installAppUpdateBtn').disabled = true;
    $('forceSyncAppBtn').disabled = true;
    $('bannerInstallUpdateBtn').disabled = true;
    toast('Applying update from GitHub...', 'info');
    const res = await api('/api/updater/apply', {
      method: 'POST',
      body: JSON.stringify({ channel, force, autoRestart: true }),
    });
    if (res.updated) {
      state.restartingForUpdate = true;
      toast(`Updated to v${res.newVersion} (${res.targetLabel})! Restarting app...`, 'success');
    } else {
      toast(res.message || 'Already up to date.', 'info');
      $('forceSyncAppBtn').disabled = false;
      $('bannerInstallUpdateBtn').disabled = false;
    }
  } catch (err) {
    toast(`Update failed: ${err.message}`, 'error');
    $('installAppUpdateBtn').disabled = false;
    $('forceSyncAppBtn').disabled = false;
    $('bannerInstallUpdateBtn').disabled = false;
  }
}

function renderProfiles(store) {
  const grid = $('profilesGrid');
  grid.innerHTML = store.profiles
    .map((p) => {
      const isActive = p.id === store.activeProfileId;
      return `
        <div class="profile-card ${isActive ? 'active' : ''}">
          <div class="profile-top">
            <div>
              <div class="profile-name">${escapeHtml(p.name)}</div>
              <div class="profile-addr">${escapeHtml(p.javaHost)}:${p.javaPort}</div>
            </div>
            ${isActive ? '<span class="tag active-tag">Active</span>' : ''}
          </div>
          <div class="profile-tags">
            <span class="tag ${p.authType === 'floodgate' ? 'green' : ''}">auth: ${escapeHtml(p.authType)}</span>
            <span class="tag">UDP ${p.bedrockPort}</span>
            <span class="tag">max ${p.maxPlayers}</span>
          </div>
          <div class="muted">${escapeHtml(p.notes || p.motd2 || '')}</div>
          <div class="profile-actions">
            ${
              !isActive
                ? `<button class="btn btn-primary btn-xs" data-act="activate" data-id="${escapeHtml(p.id)}">Use Profile</button>`
                : ''
            }
            <button class="btn btn-ghost btn-xs" data-act="ping" data-id="${escapeHtml(p.id)}">Ping</button>
            <button class="btn btn-ghost btn-xs" data-act="edit" data-id="${escapeHtml(p.id)}">Edit</button>
            ${
              store.profiles.length > 1
                ? `<button class="btn btn-danger btn-xs" data-act="delete" data-id="${escapeHtml(p.id)}">Delete</button>`
                : ''
            }
          </div>
        </div>`;
    })
    .join('');

  grid.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => handleProfileAction(btn.dataset.act, btn.dataset.id));
  });
}

function renderRelay(relay) {
  const pill = $('relayStatusPill');
  const txt = $('relayStatusText');
  const startBtn = $('startRelayBtn');
  const stopBtn = $('stopRelayBtn');

  if (relay.running) {
    pill.className = 'status-pill running';
    txt.textContent = `Relaying → ${relay.config?.remoteHost}:${relay.config?.remotePort}`;
    startBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
  } else {
    pill.className = 'status-pill stopped';
    txt.textContent = 'Relay Stopped';
    startBtn.classList.remove('hidden');
    stopBtn.classList.add('hidden');
  }

  $('relayStatPings').textContent = relay.stats?.lanPingsReceived ?? 0;
  $('relayStatOut').textContent = relay.stats?.packetsToRemote ?? 0;
  $('relayStatIn').textContent = relay.stats?.packetsToClient ?? 0;
  $('relayStatBytes').textContent = formatBytes(relay.stats?.bytesRelayed || 0);
  $('relayClientCount').textContent = `${relay.activeClients?.length || 0} Active PS5 Sessions`;

  if (relay.activeClients && relay.activeClients.length > 0) {
    $('relayClientsList').innerHTML = relay.activeClients
      .map(
        (c) => `
        <div class="player-row">
          <div>
            <strong>${escapeHtml(c.address)}:${c.port}</strong>
            <div class="muted">Packets: ${c.packetsOut} sent / ${c.packetsIn} received</div>
          </div>
          <span class="tag green">Active Session</span>
        </div>`
      )
      .join('');
  } else {
    $('relayClientsList').innerHTML = `
      <div class="empty-state">
        ${
          relay.running
            ? `Listening on UDP ${relay.config?.localPort}. Open Minecraft on your PS5 → Friends → LAN Games to connect!`
            : 'Start the LAN Relay to see PS5 consoles discovering and connecting through this PC.'
        }
      </div>`;
  }
}

function renderJavaList(javaInfo, selectedJavaPath, resolvedJava) {
  const container = $('javaList');
  if (!javaInfo || !javaInfo.runtimes || javaInfo.runtimes.length === 0) {
    container.innerHTML = `<div class="empty-state">No Java runtimes detected on this PC. Click "Download Portable Java 21 JRE" below.</div>`;
    return;
  }

  container.innerHTML = javaInfo.runtimes
    .map((rt) => {
      const isSelected = resolvedJava && resolvedJava.path === rt.path;
      return `
        <div class="java-item ${isSelected ? 'selected' : ''}">
          <div>
            <div>
              <strong>Java ${rt.major}</strong> (${escapeHtml(rt.version)})
              <span class="tag ${rt.compatible ? 'green' : 'amber'}">${rt.compatible ? 'Compatible' : 'Too Old (<21)'}</span>
              ${isSelected ? '<span class="tag active-tag">Selected</span>' : ''}
            </div>
            <div class="java-path">${escapeHtml(rt.path)}</div>
          </div>
          <button class="btn btn-ghost btn-xs select-java-btn" data-path="${escapeHtml(rt.path)}" ${!rt.compatible ? 'disabled' : ''}>
            ${isSelected ? 'In Use' : 'Select'}
          </button>
        </div>`;
    })
    .join('');

  container.querySelectorAll('.select-java-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/java/select', {
          method: 'POST',
          body: JSON.stringify({ javaPath: btn.dataset.path }),
        });
        toast('Updated selected Java runtime.', 'success');
        await loadOverview();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderGeyserRuntimeCard() {
  const installed = state.overview?.geyser?.installedMeta;
  const latest = state.latestGeyser?.geyser;
  const lines = [];

  if (installed?.installed) {
    const m = installed.meta;
    lines.push(
      `<div><strong>Installed:</strong> ${m ? `v${escapeHtml(m.version)} (Build #${m.build})` : 'Geyser-Standalone.jar present'} (${formatBytes(installed.jarSize)})</div>`
    );
  } else {
    lines.push(`<div><strong>Installed:</strong> <span style="color:#fbbf24">Not installed yet</span></div>`);
  }

  if (latest) {
    lines.push(
      `<div><strong>Latest Official Build:</strong> v${escapeHtml(latest.version)} (Build #${latest.build})</div>`
    );
    const upToDate = installed?.meta?.build === latest.build;
    $('downloadGeyserBtn').textContent = !installed?.installed
      ? `Download GeyserMC v${latest.version} (#${latest.build})`
      : upToDate
      ? 'Reinstall Latest GeyserMC'
      : `Update to Build #${latest.build}`;

    if (latest.changes && latest.changes.length > 0) {
      $('geyserChangelog').innerHTML =
        `<strong>Recent GeyserMC Changes:</strong><br/>` +
        latest.changes.map((c) => `• ${escapeHtml(c.summary)}`).join('<br/>');
    }
  } else {
    $('geyserChangelog').textContent = 'Click "Check for Updates" to query the official GeyserMC v2 Download API.';
  }

  $('geyserMetaInfo').innerHTML = lines.join('');

  // Floodgate download buttons on Guide tab
  const fg = state.latestGeyser?.floodgate;
  if (fg && fg.downloads) {
    $('floodgateDownloadLinks').innerHTML = Object.entries(fg.downloads)
      .map(
        ([platform, url]) =>
          `<a class="btn btn-secondary btn-sm" href="${escapeHtml(url)}" target="_blank" rel="noopener">Download Floodgate (${escapeHtml(platform)})</a>`
      )
      .join('');
  }
}

function renderLogs() {
  const filter = state.logFilter.toLowerCase();
  const matching = filter
    ? state.logs.filter((l) => l.message.toLowerCase().includes(filter) || l.source.toLowerCase().includes(filter))
    : state.logs;

  const formatLine = (l) => {
    const time = l.timestamp ? l.timestamp.slice(11, 19) : '';
    return `<div class="log-line"><span class="log-time">${time}</span><span class="log-src">[${escapeHtml(l.source)}]</span><span class="log-${escapeHtml(l.level || 'info')}">${escapeHtml(l.message)}</span></div>`;
  };

  const fullBox = $('fullConsole');
  fullBox.innerHTML = matching.map(formatLine).join('') || '<div class="muted">No logs yet. Start GeyserMC or LAN Relay to see live activity.</div>';
  fullBox.scrollTop = fullBox.scrollHeight;

  const miniBox = $('miniConsole');
  miniBox.innerHTML = state.logs.slice(-30).map(formatLine).join('') || '<div class="muted">Waiting for gateway events...</div>';
  miniBox.scrollTop = miniBox.scrollHeight;
}

// --- API Actions ---
async function loadOverview() {
  try {
    state.overview = await api('/api/overview');
    renderOverview();
  } catch (err) {
    toast(`Failed loading status: ${err.message}`, 'error');
  }
}

async function fetchLatestGeyser() {
  try {
    const res = await api('/api/geyser/latest');
    state.latestGeyser = res.latest;
    renderGeyserRuntimeCard();
  } catch (err) {
    $('geyserChangelog').textContent = `Could not reach GeyserMC API: ${err.message}`;
  }
}

async function downloadGeyser() {
  try {
    $('downloadGeyserBtn').disabled = true;
    await api('/api/geyser/download', { method: 'POST' });
    toast('GeyserMC Standalone downloaded & SHA-256 verified!', 'success');
    await loadOverview();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    $('downloadGeyserBtn').disabled = false;
  }
}

async function downloadPortableJava() {
  try {
    $('downloadPortableJavaBtn').disabled = true;
    toast('Downloading Eclipse Temurin Java 21 JRE (~45 MB)...', 'info');
    await api('/api/java/download-portable', { method: 'POST' });
    toast('Portable Java 21 JRE installed and selected!', 'success');
    await loadOverview();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    $('downloadPortableJavaBtn').disabled = false;
  }
}

async function toggleBridge() {
  const geyser = state.overview?.geyser;
  try {
    if (geyser && (geyser.state === 'running' || geyser.state === 'starting')) {
      await api('/api/geyser/stop', { method: 'POST' });
      toast('GeyserMC Bridge stopped.', 'info');
    } else {
      const profileId = $('quickProfileSelect').value;
      await api('/api/geyser/start', {
        method: 'POST',
        body: JSON.stringify({ profileId }),
      });
      toast('Starting GeyserMC Bridge for PS5...', 'success');
    }
    await loadOverview();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function testJavaTarget(host, port) {
  try {
    const result = await api('/api/ping/java', {
      method: 'POST',
      body: JSON.stringify({ host, port }),
    });
    state.lastJavaPing = result;
    renderOverview();
    if (result.online) {
      toast(
        `Java Server Online! ${result.version} • ${result.players.online}/${result.players.max} players (${result.latencyMs}ms)`,
        'success'
      );
    } else {
      toast(`Java Server Unreachable: ${result.error}`, 'error');
    }
    return result;
  } catch (err) {
    toast(err.message, 'error');
    return null;
  }
}

async function testPs5Discovery() {
  const port = state.overview?.activeProfile?.bedrockPort || 19132;
  try {
    const result = await api('/api/ping/bedrock', {
      method: 'POST',
      body: JSON.stringify({ host: '127.0.0.1', port }),
    });
    state.lastBedrockPing = result;
    renderOverview();
    if (result.online) {
      toast(
        `PS5 LAN Discovery Verified! "${result.motd1}" (Bedrock ${result.version}, ${result.latencyMs}ms)`,
        'success'
      );
    } else {
      toast(`No RakNet Pong on UDP ${port}. Start the Bridge first!`, 'error');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

// --- Profiles Editor ---
function openProfileEditor(profile = null) {
  const card = $('profileEditorCard');
  card.classList.remove('hidden');
  $('editorTitle').textContent = profile ? `Edit "${profile.name}"` : 'Add New Java Server';

  $('profId').value = profile?.id || '';
  $('profName').value = profile?.name || '';
  $('profJavaHost').value = profile?.javaHost || '';
  $('profJavaPort').value = profile?.javaPort || 25565;
  $('profAuthType').value = profile?.authType || 'online';
  $('profBedrockPort').value = profile?.bedrockPort || 19132;
  $('profMotd1').value = profile?.motd1 || 'PS5 Java Bridge';
  $('profMotd2').value = profile?.motd2 || 'Crossplay Powered by GeyserMC';
  $('profMaxPlayers').value = profile?.maxPlayers || 20;
  $('profCooldown').value = profile?.showCooldown || 'title';
  $('profNether').checked = Boolean(profile?.aboveBedrockNether);
  $('profNotes').value = profile?.notes || '';
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function handleProfileAction(action, id) {
  const profile = state.overview?.store?.profiles?.find((p) => p.id === id);
  if (!profile) return;

  if (action === 'edit') {
    openProfileEditor(profile);
  } else if (action === 'ping') {
    await testJavaTarget(profile.javaHost, profile.javaPort);
  } else if (action === 'activate') {
    try {
      await api(`/api/profiles/${encodeURIComponent(id)}/activate`, { method: 'POST' });
      toast(`Activated profile "${profile.name}" and updated config.yml.`, 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  } else if (action === 'delete') {
    try {
      await api(`/api/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast(`Deleted profile "${profile.name}".`, 'info');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  }
}

// --- WebSocket ---
function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    $('wsDot').className = 'dot ok';
    $('wsLabel').textContent = 'Live Connected';
    if (state.restartingForUpdate) {
      toast('PS5JavaBridge restarted with the new version! Reloading UI...', 'success');
      setTimeout(() => location.reload(), 600);
    }
  };

  ws.onclose = () => {
    $('wsDot').className = 'dot err';
    $('wsLabel').textContent = 'Reconnecting...';
    setTimeout(connectWebSocket, 2000);
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'init') {
        state.logs = msg.payload.logs || [];
        renderLogs();
        if (state.overview) {
          state.overview.geyser = msg.payload.geyser;
          state.overview.relay = msg.payload.relay;
          renderOverview();
        }
      } else if (msg.type === 'log') {
        state.logs.push(msg.payload);
        if (state.logs.length > 600) state.logs.shift();
        renderLogs();
      } else if (msg.type === 'geyserStatus') {
        if (state.overview) {
          state.overview.geyser = msg.payload;
          renderOverview();
        }
      } else if (msg.type === 'relayStatus') {
        if (state.overview) {
          state.overview.relay = msg.payload;
          renderOverview();
        }
      } else if (msg.type === 'updaterStatus') {
        state.updaterInfo = msg.payload;
        renderAppUpdater();
      } else if (msg.type === 'downloadProgress') {
        const p = msg.payload;
        const banner = $('downloadBanner');
        if (p.phase === 'done') {
          banner.classList.add('hidden');
        } else {
          banner.classList.remove('hidden');
          const label =
            p.target === 'java'
              ? 'Portable Java 21 JRE'
              : p.target === 'app'
              ? 'PS5JavaBridge GitHub Update'
              : 'GeyserMC Standalone';
          $('downloadBannerText').textContent = p.detail
            ? `${label}: ${p.detail}`
            : `${label}: ${p.phase}...`;
          $('downloadBannerPct').textContent = `${p.percent || 0}%`;
          $('downloadBannerFill').style.width = `${p.percent || 0}%`;
        }
      }
    } catch (_) {}
  };
}

// --- Event Listeners ---
function initEvents() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  // Top & dashboard buttons
  $('topToggleBtn').addEventListener('click', toggleBridge);
  $('copySidebarIpBtn').addEventListener('click', () =>
    copyText($('sidebarLanIp').textContent, 'Copied LAN IP')
  );
  $('copyFwCmdBtn').addEventListener('click', () =>
    copyText($('firewallCmdBox').textContent, 'Copied Firewall Command')
  );
  document.querySelectorAll('.copy-val').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copy, 'Copied DNS'));
  });

  $('quickProfileSelect').addEventListener('change', async (e) => {
    try {
      await api(`/api/profiles/${encodeURIComponent(e.target.value)}/activate`, { method: 'POST' });
      state.lastJavaPing = null;
      toast('Switched active Java server profile.', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('testJavaProbeBtn').addEventListener('click', () => {
    const p = state.overview?.activeProfile;
    if (p) testJavaTarget(p.javaHost, p.javaPort);
  });
  $('testLanProbeBtn').addEventListener('click', testPs5Discovery);
  $('refreshChecksBtn').addEventListener('click', loadOverview);

  $('quickReloadBtn').addEventListener('click', async () => {
    try {
      await api('/api/geyser/command', { method: 'POST', body: JSON.stringify({ command: 'geyser reload' }) });
      toast('Sent "geyser reload" command.', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Profile form
  $('newProfileBtn').addEventListener('click', () => openProfileEditor(null));
  $('cancelProfileEditBtn').addEventListener('click', () =>
    $('profileEditorCard').classList.add('hidden')
  );
  $('testProfileJavaBtn').addEventListener('click', () => {
    testJavaTarget($('profJavaHost').value, Number($('profJavaPort').value) || 25565);
  });
  $('profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({
          id: $('profId').value || undefined,
          name: $('profName').value,
          javaHost: $('profJavaHost').value,
          javaPort: Number($('profJavaPort').value),
          authType: $('profAuthType').value,
          bedrockPort: Number($('profBedrockPort').value),
          motd1: $('profMotd1').value,
          motd2: $('profMotd2').value,
          maxPlayers: Number($('profMaxPlayers').value),
          showCooldown: $('profCooldown').value,
          aboveBedrockNether: $('profNether').checked,
          notes: $('profNotes').value,
        }),
      });
      $('profileEditorCard').classList.add('hidden');
      toast('Server profile saved!', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Floodgate key upload
  $('saveFloodgateKeyBtn').addEventListener('click', async () => {
    try {
      await api('/api/geyser/floodgate-key', {
        method: 'POST',
        body: JSON.stringify({ pem: $('floodgatePemInput').value }),
      });
      $('floodgatePemInput').value = '';
      toast('Floodgate key.pem saved!', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // PS5 LAN Relay form
  $('relayForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/relay/start', {
        method: 'POST',
        body: JSON.stringify({
          remoteHost: $('relayRemoteHost').value,
          remotePort: Number($('relayRemotePort').value) || 19132,
          localPort: Number($('relayLocalPort').value) || 19132,
          overrideMotd: $('relayOverrideMotd').checked,
          customMotd1: $('relayMotd1').value,
          customMotd2: $('relayMotd2').value,
          savePreset: true,
        }),
      });
      toast('PS5 LAN Relay started! Check Friends → LAN Games on your PS5.', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('stopRelayBtn').addEventListener('click', async () => {
    try {
      await api('/api/relay/stop', { method: 'POST' });
      toast('PS5 LAN Relay stopped.', 'info');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('testRemoteBedrockBtn').addEventListener('click', async () => {
    const host = $('relayRemoteHost').value;
    const port = Number($('relayRemotePort').value) || 19132;
    if (!host) return toast('Enter a remote Geyser/Bedrock host first.', 'error');
    try {
      const res = await api('/api/ping/bedrock', {
        method: 'POST',
        body: JSON.stringify({ host, port }),
      });
      if (res.online) {
        toast(`Remote Geyser Online! "${res.motd1}" (${res.version}, ${res.latencyMs}ms)`, 'success');
      } else {
        toast(`Remote server did not reply to RakNet Ping: ${res.error}`, 'error');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Console controls
  $('logSearchInput').addEventListener('input', (e) => {
    state.logFilter = e.target.value;
    renderLogs();
  });

  $('clearLogsBtn').addEventListener('click', async () => {
    await api('/api/geyser/clear-logs', { method: 'POST' });
    state.logs = [];
    renderLogs();
  });

  $('cmdForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cmd = $('cmdInput').value.trim();
    if (!cmd) return;
    try {
      await api('/api/geyser/command', { method: 'POST', body: JSON.stringify({ command: cmd }) });
      $('cmdInput').value = '';
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.querySelectorAll('.chip-btn[data-cmd]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/geyser/command', {
          method: 'POST',
          body: JSON.stringify({ command: btn.dataset.cmd }),
        });
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Diagnostics Ping forms
  $('diagJavaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('diagJavaOut').textContent = 'Pinging Java Edition TCP server...';
    try {
      const res = await api('/api/ping/java', {
        method: 'POST',
        body: JSON.stringify({
          host: $('diagJavaHost').value,
          port: Number($('diagJavaPort').value) || 25565,
        }),
      });
      $('diagJavaOut').textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      $('diagJavaOut').textContent = `Error: ${err.message}`;
    }
  });

  $('diagBedrockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('diagBedrockOut').textContent = 'Sending RakNet Unconnected Ping (0x01)...';
    try {
      const res = await api('/api/ping/bedrock', {
        method: 'POST',
        body: JSON.stringify({
          host: $('diagBedrockHost').value,
          port: Number($('diagBedrockPort').value) || 19132,
        }),
      });
      $('diagBedrockOut').textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      $('diagBedrockOut').textContent = `Error: ${err.message}`;
    }
  });

  // YAML Config Modal
  $('openYamlBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/geyser/config');
      $('yamlEditorTextarea').value = data.yaml || '';
      $('yamlModal').classList.remove('hidden');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('closeYamlModalBtn').addEventListener('click', () => $('yamlModal').classList.add('hidden'));
  $('saveYamlBtn').addEventListener('click', async () => {
    try {
      await api('/api/geyser/config', {
        method: 'PUT',
        body: JSON.stringify({ yaml: $('yamlEditorTextarea').value }),
      });
      $('yamlModal').classList.add('hidden');
      toast('Saved config.yml! Restart or reload GeyserMC to apply.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Runtime & In-App Updater buttons
  $('downloadGeyserBtn').addEventListener('click', downloadGeyser);
  $('checkGeyserUpdateBtn').addEventListener('click', fetchLatestGeyser);
  $('downloadPortableJavaBtn').addEventListener('click', downloadPortableJava);
  $('rescanJavaBtn').addEventListener('click', async () => {
    await api('/api/java');
    await loadOverview();
    toast('Rescanned installed Java runtimes.', 'info');
  });

  $('checkAppUpdateBtn').addEventListener('click', () => checkAppUpdates(false));
  $('installAppUpdateBtn').addEventListener('click', () => installAppUpdate(false));
  $('bannerInstallUpdateBtn').addEventListener('click', () => installAppUpdate(false));
  $('forceSyncAppBtn').addEventListener('click', () => installAppUpdate(true));
  $('updChannelSelect').addEventListener('change', async (e) => {
    try {
      const info = await api('/api/updater/channel', {
        method: 'POST',
        body: JSON.stringify({ channel: e.target.value }),
      });
      state.updaterInfo = info;
      renderAppUpdater();
      toast(`Switched update channel to "${e.target.value}".`, 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('restartAppBtn').addEventListener('click', async () => {
    try {
      state.restartingForUpdate = true;
      await api('/api/updater/restart', { method: 'POST' });
      toast('Restarting PS5JavaBridge...', 'info');
    } catch (err) {
      state.restartingForUpdate = false;
      toast(err.message, 'error');
    }
  });

  // Uptime & Relay telemetry periodic refresh
  setInterval(() => {
    if (state.overview?.geyser?.startedAt) {
      $('statUptime').textContent = formatUptime(state.overview.geyser.startedAt);
    }
    if (state.overview?.relay?.running) {
      api('/api/relay/status')
        .then((r) => {
          state.overview.relay = r;
          renderRelay(r);
        })
        .catch(() => {});
    }
  }, 1500);
}

// --- Boot ---
(async function boot() {
  initEvents();
  connectWebSocket();
  await loadOverview();
  fetchLatestGeyser();
  checkAppUpdates(true);
})();
