const state = {
  overview: null,
  updaterInfo: null,
  restartingForUpdate: false,
  logs: [],
  serverPings: {},
  lastJavaPing: null,
  lastBedrockPing: null,
  ws: null,
  wsBackoffMs: 1000,
  loadingOverview: false,
};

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
    toast('Could not copy automatically — please copy manually.', 'error');
  }
}

function switchView(viewName) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
}

function renderOverview() {
  const ov = state.overview;
  if (!ov) return;

  const { store, activeProfile, geyser, relay, network, firewall, resolvedJava } = ov;

  // LAN IP & Firewall
  $('sidebarLanIp').textContent = network.primaryIp;
  document.querySelectorAll('.lan-ip-inline').forEach((el) => {
    el.textContent = network.primaryIp;
  });
  $('firewallCmdBox').textContent = ov.firewallCommand || '';
  $('fwStatusLabel').textContent = firewall?.hasRule
    ? 'Windows Firewall Rule Detected (OK)'
    : 'Windows Firewall Command (Run PowerShell as Admin)';

  // Hero status & Start/Stop button
  const pill = $('globalStatusPill');
  const pillText = $('globalStatusText');
  const btn = $('mainToggleBtn');
  pill.className = 'status-pill';

  if (geyser.state === 'running') {
    pill.classList.add('running');
    pillText.textContent = 'Bridge Live — Ready for PS5';
    btn.textContent = 'Stop Bridge';
    btn.className = 'btn btn-danger btn-lg';
    btn.disabled = false;
  } else if (geyser.state === 'starting') {
    pill.classList.add('starting');
    pillText.textContent = 'Starting Bridge...';
    btn.textContent = 'Stop Bridge';
    btn.className = 'btn btn-danger btn-lg';
    btn.disabled = false;
  } else if (geyser.state === 'stopping') {
    pill.classList.add('starting');
    pillText.textContent = 'Stopping...';
    btn.textContent = 'Stopping...';
    btn.disabled = true;
  } else {
    pill.classList.add('stopped');
    pillText.textContent = 'Bridge Stopped';
    btn.textContent = 'Start Bridge';
    btn.className = 'btn btn-primary btn-lg';
    btn.disabled = false;
  }

  $('heroServerTitle').textContent = activeProfile?.name || 'Select a Java Server';
  $('heroServerSubtitle').textContent =
    geyser.state === 'running'
      ? `Open Minecraft on PS5 → Play → Friends → LAN Games and join "${activeProfile?.motd1 || 'Jamptor Connect'}".`
      : `Target Java server: ${activeProfile?.javaHost || '127.0.0.1'}:${activeProfile?.javaPort || 25565}. Press Start Bridge when ready.`;

  // Missing Java 21 banner
  const javaOk = Boolean(resolvedJava && resolvedJava.compatible);
  $('javaMissingAlert').classList.toggle('hidden', javaOk);

  // Microsoft Device Login auto-popup banner
  renderAuthBanner(geyser.pendingAuthCode);

  // 3-node pipeline
  const live = geyser.state === 'running';
  $('nodePs5').className = `pipe-node ${live || state.lastBedrockPing?.online ? 'online' : ''}`;
  $('pipePs5Meta').textContent = live ? 'Ready in Friends → LAN Games' : 'Play → Friends → LAN Games';

  $('nodeGeyser').className = `pipe-node center-node ${live ? 'online' : ''}`;
  $('pipeGeyserMeta').textContent =
    geyser.state === 'running'
      ? `Live on ${network.primaryIp}`
      : geyser.state === 'starting'
      ? 'Starting...'
      : 'Stopped';

  $('linkLeft').className = `pipe-link ${live ? 'active' : ''}`;
  $('linkRight').className = `pipe-link ${live && state.lastJavaPing?.online ? 'active' : ''}`;

  $('pipeJavaTitle').textContent = activeProfile?.name || 'Java Server';
  if (state.lastJavaPing && state.lastJavaPing.host === activeProfile?.javaHost) {
    $('nodeJava').className = `pipe-node ${state.lastJavaPing.online ? 'online' : 'error'}`;
    $('pipeJavaMeta').textContent = state.lastJavaPing.online
      ? `Online (${state.lastJavaPing.latencyMs}ms)`
      : 'Server Unreachable';
  } else {
    $('nodeJava').className = 'pipe-node';
    $('pipeJavaMeta').textContent = `${activeProfile?.javaHost || '127.0.0.1'}:${activeProfile?.javaPort || 25565}`;
  }

  // Server List
  renderServerList(store);

  // Connected Players
  const remembered = store.rememberedGamertags || [];
  const rememberedLower = new Set(remembered.map((g) => g.toLowerCase()));
  $('playerCountBadge').textContent = `${geyser.players.length} Online`;
  if (geyser.players.length > 0) {
    $('playersList').innerHTML = geyser.players
      .map((pl) => {
        const isSaved = rememberedLower.has(String(pl.bedrockName).toLowerCase());
        return `
        <div class="player-row">
          <strong>${escapeHtml(pl.bedrockName)}</strong>
          <div style="display:flex;gap:6px;align-items:center;">
            ${
              !isSaved
                ? `<button class="btn btn-ghost btn-xs remember-player-btn" data-gamertag="${escapeHtml(pl.bedrockName)}">Remember Login</button>`
                : `<span class="tag green">Remembered</span>`
            }
            <span class="tag green">Playing</span>
          </div>
        </div>`;
      })
      .join('');
    $('playersList').querySelectorAll('.remember-player-btn').forEach((btn) => {
      btn.addEventListener('click', () => addRememberedGamertag(btn.dataset.gamertag));
    });
  } else {
    $('playersList').innerHTML = `
      <div class="empty-state">
        ${live ? 'Bridge is live! Join from your PS5 Friends → LAN Games tab.' : 'Start the bridge to play on your PS5.'}
      </div>`;
  }

  // Remembered Microsoft Logins (Geyser saved-user-logins)
  $('clearTokensBtn').classList.toggle('hidden', !geyser.installedMeta?.hasSavedTokens);
  const tagsBox = $('rememberedTagsList');
  if (remembered.length > 0) {
    tagsBox.innerHTML = remembered
      .map(
        (tag) => `
        <span class="gamertag-chip">
          <span>✓ ${escapeHtml(tag)}</span>
          <button type="button" data-remove-tag="${escapeHtml(tag)}" title="Remove">×</button>
        </span>`
      )
      .join('');
    tagsBox.querySelectorAll('button[data-remove-tag]').forEach((btn) => {
      btn.addEventListener('click', () => removeRememberedGamertag(btn.dataset.removeTag));
    });
  } else {
    tagsBox.innerHTML = '';
  }

  // Relay Status & Auto-fill last saved relay target
  const rHostInput = $('relayRemoteHost');
  const rPortInput = $('relayRemotePort');
  if (rHostInput && !rHostInput.value && store.lastRelayHost) {
    rHostInput.value = store.lastRelayHost;
    if (rPortInput && store.lastRelayPort) rPortInput.value = store.lastRelayPort;
  }
  const rPill = $('relayStatusPill');
  if (relay.running) {
    rPill.className = 'status-pill running';
    $('relayStatusText').textContent = `Relaying ${relay.config?.remoteHost}`;
    $('startRelayBtn').classList.add('hidden');
    $('stopRelayBtn').classList.remove('hidden');
  } else {
    rPill.className = 'status-pill stopped';
    $('relayStatusText').textContent = 'Relay Off';
    $('startRelayBtn').classList.remove('hidden');
    $('stopRelayBtn').classList.add('hidden');
  }

  // MCXboxBroadcast Friend-Session Status
  const xb = geyser.installedMeta?.xboxBroadcast;
  if (xb) {
    $('xboxStatusBadge').textContent = xb.enabled ? 'Enabled' : 'Disabled';
    $('xboxStatusBadge').className = `status-tag ${xb.enabled ? 'ok' : ''}`;
    $('enableXboxBtn').classList.toggle('hidden', xb.enabled);
    $('disableXboxBtn').classList.toggle('hidden', !xb.enabled);
  }

  // Resource Packs list
  renderPacksList(ov.packs || []);

  // Simple Engine Checklist in Updates tab
  const checks = [
    {
      ok: javaOk,
      title: javaOk ? `Java ${resolvedJava.major} Ready` : 'Java 21 Needed',
      desc: javaOk ? 'Detected automatically on this PC.' : 'Click "Install Java 21" below for automatic setup.',
    },
    {
      ok: geyser.installedMeta.installed,
      title: geyser.installedMeta.installed
        ? `GeyserMC Ready${geyser.installedMeta.meta ? ` (v${geyser.installedMeta.meta.version})` : ''}`
        : 'GeyserMC Downloads Automatically on Start',
      desc: geyser.installedMeta.installed
        ? 'Crossplay translation engine installed.'
        : 'Press Start Bridge on the Play tab and it will install itself.',
    },
    {
      ok: Boolean(firewall?.hasRule),
      warnOnly: !firewall?.hasRule,
      title: firewall?.hasRule ? 'Windows Firewall Ready' : 'Windows Firewall Check',
      desc: firewall?.hasRule
        ? 'Incoming PS5 connections are allowed.'
        : 'If your PS5 cannot see the server, run the Firewall command on the PS5 Setup tab.',
    },
  ];

  $('engineChecklist').innerHTML = checks
    .map((c) => {
      const cls = c.ok ? 'ok' : c.warnOnly ? 'warn' : 'err';
      const icon = c.ok ? '✓' : c.warnOnly ? '!' : '✕';
      return `
        <li class="check-item">
          <span class="check-badge ${cls}">${icon}</span>
          <div class="check-text">
            <strong>${escapeHtml(c.title)}</strong>
            <span>${escapeHtml(c.desc)}</span>
          </div>
        </li>`;
    })
    .join('');

  $('engineFixRow').innerHTML = !javaOk
    ? `<button class="btn btn-secondary btn-sm" id="installJava21Btn">Install Java 21 Automatically</button>`
    : '';
  $('installJava21Btn')?.addEventListener('click', downloadPortableJava);

  if (ov.updater && !state.updaterInfo) {
    state.updaterInfo = ov.updater;
    renderAppUpdater();
  }
}

function renderPacksList(packs) {
  const list = $('packsList');
  if (!packs || packs.length === 0) {
    list.innerHTML = '<div class="empty-state">No custom resource packs added yet. Drop a Java .zip or Bedrock .mcpack above to send it to your PS5 automatically.</div>';
    return;
  }
  list.innerHTML = packs
    .map((pk) => {
      const details =
        pk.kind === 'converted-java'
          ? `Converted Java Pack • ${pk.customItemsCount} custom item(s), ${pk.vanillaTexturesCount} texture(s)`
          : pk.kind === 'optional-pack'
          ? 'Official Java UI & Animations Pack'
          : 'Bedrock .mcpack';
      const kb = (pk.sizeBytes / 1024).toFixed(0);
      return `
        <div class="player-row">
          <div>
            <strong>${escapeHtml(pk.name)}</strong>
            <div class="muted" style="font-size:12px;">${escapeHtml(details)} • ${kb} KB</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            ${pk.sourceUrl ? `<button class="btn btn-ghost btn-xs pack-refresh-btn" data-id="${escapeHtml(pk.id)}">Refresh</button>` : ''}
            <button class="btn btn-ghost btn-xs pack-del-btn" data-id="${escapeHtml(pk.id)}">Remove</button>
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('.pack-refresh-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        toast('Refreshing resource pack from URL...', 'info');
        const res = await api(`/api/packs/${encodeURIComponent(btn.dataset.id)}/refresh`, { method: 'POST' });
        await loadOverview();
        toast(
          res.restartNeeded
            ? 'Resource pack updated! Restart the bridge to send the new pack to PS5.'
            : 'Resource pack updated!',
          'success'
        );
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  list.querySelectorAll('.pack-del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/packs/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        await loadOverview();
        toast(
          res.restartNeeded ? 'Pack removed (restart bridge to apply).' : 'Pack removed.',
          'info'
        );
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderAuthBanner(auth) {
  const banner = $('authCodeBanner');
  if (auth && auth.code) {
    const isXbox = auth.kind === 'xbox-broadcast';
    const safeUrl =
      typeof auth.url === 'string' && auth.url.startsWith('https://')
        ? auth.url
        : 'https://www.microsoft.com/link';
    $('authCodeBadge').textContent = isXbox ? 'XBOX FRIEND BROADCAST' : 'MICROSOFT SIGN-IN';
    $('authCodeHeading').textContent = isXbox
      ? 'Sign in with your spare Xbox Friend account:'
      : 'Finish signing in for your PS5:';
    $('authCodeValue').textContent = auth.code;
    $('openAuthUrlBtn').href = safeUrl;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function encodeInviteCode(profile) {
  const payload = {
    n: profile.name,
    h: profile.javaHost,
    p: profile.javaPort,
    a: profile.authType === 'offline' ? 'offline' : 'online',
  };
  return 'JAMPTOR-' + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
}

function decodeInviteCode(raw) {
  const trimmed = String(raw || '').trim();
  const b64 = trimmed.startsWith('JAMPTOR-')
    ? trimmed.slice(8)
    : trimmed.startsWith('PS5JB-')
    ? trimmed.slice(6)
    : trimmed;
  const parsed = JSON.parse(decodeURIComponent(escape(atob(b64))));
  if (!parsed || !parsed.h) throw new Error('Invalid invite code');
  return {
    name: String(parsed.n || parsed.h).slice(0, 64),
    javaHost: String(parsed.h).trim(),
    javaPort: Number(parsed.p) || 25565,
    authType: parsed.a === 'offline' ? 'offline' : 'online',
  };
}

function renderServerList(store) {
  const list = $('serverList');
  list.innerHTML = store.profiles
    .map((p) => {
      const active = p.id === store.activeProfileId;
      const ping = state.serverPings[p.id];
      const iconHtml =
        ping?.favicon && ping.favicon.startsWith('data:image/')
          ? `<img class="server-icon" src="${escapeHtml(ping.favicon)}" alt="" />`
          : `<div class="server-icon">⛏️</div>`;
      let pingMeta = '';
      if (ping) {
        if (ping.online) {
          pingMeta = `<div class="ping-pill"><span class="ping-dot online"></span><span>Online • ${ping.players?.online ?? 0}/${ping.players?.max ?? 0} • ${ping.latencyMs}ms</span></div>`;
        } else {
          pingMeta = `<div class="ping-pill"><span class="ping-dot offline"></span><span>Offline</span></div>`;
        }
      }
      return `
        <div class="server-item ${active ? 'active' : ''}" data-select="${escapeHtml(p.id)}">
          <div class="server-item-left">
            ${iconHtml}
            <div>
              <div class="server-item-title">
                <span>${escapeHtml(p.name)}</span>
                ${active ? '<span class="tag active-tag">Selected</span>' : ''}
              </div>
              <div class="server-item-addr">${escapeHtml(p.javaHost)}:${p.javaPort}</div>
              ${pingMeta}
            </div>
          </div>
          <div class="server-item-actions">
            <button class="btn btn-ghost btn-xs" data-share="${escapeHtml(p.id)}" title="Copy Invite Code for a Friend">Share</button>
            <button class="btn btn-ghost btn-xs" data-edit="${escapeHtml(p.id)}">Edit</button>
            ${
              store.profiles.length > 1
                ? `<button class="btn btn-ghost btn-xs" data-del="${escapeHtml(p.id)}">✕</button>`
                : ''
            }
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('.server-item').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('button')) return;
      const id = row.dataset.select;
      if (id === store.activeProfileId) return;
      try {
        await api(`/api/profiles/${encodeURIComponent(id)}/activate`, { method: 'POST' });
        state.lastJavaPing = state.serverPings[id] || null;
        await loadOverview();
        toast('Switched Java server.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  list.querySelectorAll('button[data-share]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prof = store.profiles.find((p) => p.id === btn.dataset.share);
      if (prof) copyText(encodeInviteCode(prof), 'Copied Server Invite Code');
    });
  });

  list.querySelectorAll('button[data-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prof = store.profiles.find((p) => p.id === btn.dataset.edit);
      if (prof) openServerForm(prof);
    });
  });

  list.querySelectorAll('button[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/profiles/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
        await loadOverview();
        toast('Removed server.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

async function refreshAllServerPings() {
  try {
    const res = await api('/api/profiles/ping-all');
    state.serverPings = res.pings || {};
    const activeId = state.overview?.store?.activeProfileId;
    if (activeId && state.serverPings[activeId]) {
      state.lastJavaPing = state.serverPings[activeId];
    }
    if (state.overview) renderOverview();
  } catch (_) {}
}

function openServerForm(profile = null) {
  $('srvId').value = profile?.id || '';
  $('srvName').value = profile?.name || '';
  $('srvHost').value = profile?.javaHost || '';
  $('srvPort').value = profile?.javaPort || 25565;
  $('srvAuth').value = profile?.authType === 'offline' ? 'offline' : 'online';
  $('serverForm').classList.remove('hidden');
  $('srvName').focus();
}

function renderAppUpdater() {
  const u = state.updaterInfo;
  if (!u) return;

  const ver = `v${u.currentVersion || '2.4.3'}`;
  $('sidebarAppVersion').textContent = ver;
  $('updCurrentVersion').textContent = ver;

  const latestLabel = u.latestRelease?.tagName || u.targetLabel || ver;
  $('updLatestVersion').textContent = latestLabel;

  const badge = $('appUpdaterBadge');
  const installBtn = $('installAppUpdateBtn');
  const banner = $('appUpdateBanner');
  const navBadge = $('navUpdateBadge');

  if (u.error) {
    badge.textContent = 'Offline';
    badge.className = 'status-tag warn';
    $('updStatusShort').textContent = 'Could not check right now';
    $('appUpdateNotes').textContent = 'Could not check for updates right now. Please check your internet connection.';
    installBtn.disabled = true;
    banner.classList.add('hidden');
    navBadge.classList.add('hidden');
    return;
  }

  if (u.updateAvailable) {
    badge.textContent = u.autoUpdating
      ? 'Updating...'
      : u.pendingInstall
      ? 'Ready to Install'
      : 'Update Available';
    badge.className = 'status-tag ok';
    $('updStatusShort').textContent = u.autoUpdating
      ? `Downloading ${latestLabel}...`
      : u.pendingInstall
      ? `${latestLabel} downloaded`
      : `${latestLabel} ready`;
    installBtn.disabled = Boolean(u.autoUpdating);
    installBtn.textContent = u.autoUpdating
      ? `Downloading ${latestLabel}...`
      : `Install ${latestLabel} & Restart`;
    banner.classList.remove('hidden');
    navBadge.classList.remove('hidden');
    $('bannerInstallUpdateBtn').disabled = Boolean(u.autoUpdating);
    $('bannerInstallUpdateBtn').textContent = u.autoUpdating ? 'Updating...' : 'Install Now';
    $('appUpdateBannerTitle').textContent = u.updateSummary || `Updating to ${latestLabel}...`;
  } else {
    badge.textContent = 'Up to Date';
    badge.className = 'status-tag ok';
    $('updStatusShort').textContent = 'Auto-update ON';
    installBtn.disabled = true;
    installBtn.textContent = 'Up to Date';
    banner.classList.add('hidden');
    navBadge.classList.add('hidden');
  }

  $('appUpdateNotes').textContent = u.releaseNotes || u.updateSummary || 'You are on the latest version.';
}

function renderLogs() {
  const box = $('activityConsole');
  box.innerHTML =
    state.logs
      .slice(-80)
      .map((l) => {
        const time = l.timestamp ? l.timestamp.slice(11, 19) : '';
        return `<div><span class="log-time">${time}</span><span class="log-${escapeHtml(l.level || 'info')}">${escapeHtml(l.message)}</span></div>`;
      })
      .join('') || '<div class="muted">No activity yet.</div>';
  box.scrollTop = box.scrollHeight;
}

// --- Actions ---
async function loadOverview() {
  if (state.loadingOverview) return;
  state.loadingOverview = true;
  try {
    state.overview = await api('/api/overview');
    renderOverview();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.loadingOverview = false;
  }
}

async function toggleBridge() {
  const geyser = state.overview?.geyser;
  try {
    if (geyser && (geyser.state === 'running' || geyser.state === 'starting')) {
      await api('/api/geyser/stop', { method: 'POST' });
      toast('Bridge stopped.', 'info');
    } else {
      $('mainToggleBtn').disabled = true;
      toast('Starting bridge for PS5...', 'info');
      await api('/api/geyser/start', { method: 'POST', body: JSON.stringify({}) });
      toast('Bridge is starting! Check Play → Friends → LAN Games on PS5.', 'success');
    }
    await loadOverview();
  } catch (err) {
    toast(err.message, 'error');
    $('mainToggleBtn').disabled = false;
  }
}

async function checkAppUpdates(silent = false) {
  try {
    const info = await api('/api/updater/status?check=1&channel=releases');
    state.updaterInfo = info;
    renderAppUpdater();
    if (!silent) {
      toast(info.updateAvailable ? `Update ${info.targetLabel} available!` : 'You are on the latest version.', info.updateAvailable ? 'success' : 'info');
    }
  } catch (err) {
    state.updaterInfo = { ...(state.updaterInfo || {}), error: err.message };
    renderAppUpdater();
    if (!silent) toast(`Could not check for updates: ${err.message}`, 'error');
  }
}

async function installAppUpdate() {
  try {
    $('installAppUpdateBtn').disabled = true;
    $('bannerInstallUpdateBtn').disabled = true;
    toast('Downloading and installing update automatically...', 'info');
    const res = await api('/api/updater/apply', {
      method: 'POST',
      body: JSON.stringify({ autoRestart: true }),
    });
    if (res.updated) {
      state.restartingForUpdate = true;
      toast(`Installing v${res.newVersion} — Jamptor Connect will reopen automatically!`, 'success');
    } else {
      toast(res.message || 'Already up to date.', 'info');
    }
  } catch (err) {
    toast(`Update failed: ${err.message}`, 'error');
  } finally {
    if (!state.restartingForUpdate) {
      $('installAppUpdateBtn').disabled = false;
      $('bannerInstallUpdateBtn').disabled = false;
    }
  }
}

async function addRememberedGamertag(tag) {
  const clean = String(tag || '').trim();
  if (!clean) return;
  const current = state.overview?.store?.rememberedGamertags || [];
  const next = [...current, clean];
  try {
    const res = await api('/api/remembered-logins', {
      method: 'POST',
      body: JSON.stringify({ gamertags: next }),
    });
    await loadOverview();
    toast(
      res.restartNeeded
        ? `Saved "${clean}"! Restart the bridge once to activate Remember Login.`
        : `Saved "${clean}" — your Microsoft login will be remembered after your next sign-in!`,
      'success'
    );
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function removeRememberedGamertag(tag) {
  const current = state.overview?.store?.rememberedGamertags || [];
  const next = current.filter((g) => g.toLowerCase() !== String(tag).toLowerCase());
  try {
    await api('/api/remembered-logins', {
      method: 'POST',
      body: JSON.stringify({ gamertags: next }),
    });
    await loadOverview();
    toast(`Removed "${tag}" from remembered logins.`, 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function downloadPortableJava() {
  try {
    toast('Installing Java 21 automatically (~45 MB)...', 'info');
    await api('/api/java/download-portable', { method: 'POST' });
    toast('Java 21 installed! You can now press Start Bridge.', 'success');
    await loadOverview();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    state.wsBackoffMs = 1000;
    $('wsDot').className = 'dot ok';
    $('wsLabel').textContent = 'Connected';
    if (state.restartingForUpdate) {
      toast('Updated and restarted! Reloading...', 'success');
      setTimeout(() => location.reload(), 600);
    }
  };

  ws.onclose = () => {
    $('wsDot').className = 'dot err';
    $('wsLabel').textContent = 'Reconnecting...';
    const delay = state.wsBackoffMs;
    state.wsBackoffMs = Math.min(5000, Math.round(state.wsBackoffMs * 1.6));
    setTimeout(connectWebSocket, delay);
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
        if (state.logs.length > 300) state.logs.shift();
        renderLogs();
      } else if (msg.type === 'geyserStatus') {
        if (state.overview) {
          state.overview.geyser = msg.payload;
          renderOverview();
        }
      } else if (msg.type === 'authCode') {
        renderAuthBanner(msg.payload);
        if (msg.payload?.code) {
          toast(`Microsoft Sign-In Code Ready: ${msg.payload.code}`, 'success');
        }
      } else if (msg.type === 'relayStatus') {
        if (state.overview) {
          state.overview.relay = msg.payload;
          renderOverview();
        }
      } else if (msg.type === 'updaterStatus') {
        state.updaterInfo = msg.payload;
        renderAppUpdater();
      } else if (msg.type === 'autoUpdatingNow') {
        state.restartingForUpdate = true;
        toast(`Installing Jamptor Connect v${msg.payload?.version || ''} automatically — restarting now...`, 'success');
      } else if (msg.type === 'downloadProgress') {
        const p = msg.payload;
        const banner = $('downloadBanner');
        if (p.phase === 'done') {
          banner.classList.add('hidden');
        } else {
          banner.classList.remove('hidden');
          const label =
            p.target === 'java'
              ? 'Installing Java 21'
              : p.target === 'app'
              ? 'Updating Jamptor Connect'
              : p.target === 'xbox'
              ? 'Friend Broadcast Extension'
              : 'Setting up GeyserMC';
          $('downloadBannerText').textContent = p.detail ? `${label}: ${p.detail}` : `${label}...`;
          $('downloadBannerPct').textContent = `${p.percent || 0}%`;
          $('downloadBannerFill').style.width = `${p.percent || 0}%`;
        }
      }
    } catch (_) {}
  };
}

function initEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('mainToggleBtn').addEventListener('click', toggleBridge);
  $('heroInstallJavaBtn').addEventListener('click', downloadPortableJava);

  $('copySidebarIpBtn').addEventListener('click', () => copyText($('sidebarLanIp').textContent, 'Copied IP'));
  $('copyFwCmdBtn').addEventListener('click', () => copyText($('firewallCmdBox').textContent, 'Copied Firewall Command'));
  document.querySelectorAll('.copy-val').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copy, 'Copied DNS'));
  });

  // Add/Edit server form & Invite Code Import
  $('addServerBtn').addEventListener('click', () => {
    $('inviteImportForm').classList.add('hidden');
    openServerForm(null);
  });
  $('cancelServerFormBtn').addEventListener('click', () => $('serverForm').classList.add('hidden'));

  $('importInviteBtn').addEventListener('click', () => {
    $('serverForm').classList.add('hidden');
    $('inviteImportForm').classList.remove('hidden');
    $('inviteCodeInput').focus();
  });
  $('cancelInviteBtn').addEventListener('click', () => $('inviteImportForm').classList.add('hidden'));
  $('inviteImportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const decoded = decodeInviteCode($('inviteCodeInput').value);
      const res = await api('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({
          ...decoded,
          motd1: decoded.name,
          motd2: 'Jamptor Connect Crossplay',
        }),
      });
      if (res.profile?.id) {
        await api(`/api/profiles/${encodeURIComponent(res.profile.id)}/activate`, { method: 'POST' });
      }
      $('inviteCodeInput').value = '';
      $('inviteImportForm').classList.add('hidden');
      await loadOverview();
      refreshAllServerPings();
      toast(`Imported "${decoded.name}"! Ready to press Start Bridge.`, 'success');
    } catch (_) {
      toast('Invalid invite code — double-check you copied the whole JAMPTOR-... code.', 'error');
    }
  });

  // Microsoft Auth Code popup buttons
  $('copyAuthCodeBtn').addEventListener('click', () =>
    copyText($('authCodeValue').textContent, 'Copied Sign-In Code')
  );
  $('dismissAuthCodeBtn').addEventListener('click', async () => {
    renderAuthBanner(null);
    await api('/api/geyser/dismiss-auth', { method: 'POST' }).catch(() => {});
  });

  // One-click Windows Firewall fix
  $('autoFixFirewallBtn').addEventListener('click', async () => {
    try {
      $('autoFixFirewallBtn').disabled = true;
      toast('Approve the Windows security prompt to allow PS5 LAN connections...', 'info');
      await api('/api/network/fix-firewall', { method: 'POST', body: JSON.stringify({ port: 19132 }) });
      await loadOverview();
      toast('Windows Firewall updated! Your PS5 can now see LAN games.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('autoFixFirewallBtn').disabled = false;
    }
  });
  $('serverForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({
          id: $('srvId').value || undefined,
          name: $('srvName').value,
          javaHost: $('srvHost').value,
          javaPort: Number($('srvPort').value) || 25565,
          authType: $('srvAuth').value,
          motd1: $('srvName').value,
          motd2: 'Jamptor Connect Crossplay',
        }),
      });
      // Automatically select newly added server
      if (res.profile?.id) {
        await api(`/api/profiles/${encodeURIComponent(res.profile.id)}/activate`, { method: 'POST' });
      }
      $('serverForm').classList.add('hidden');
      state.lastJavaPing = null;
      await loadOverview();
      refreshAllServerPings();
      toast('Server saved and selected!', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Remember Microsoft Login form
  $('rememberForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('rememberInput').value.trim();
    if (!val) return;
    $('rememberInput').value = '';
    await addRememberedGamertag(val);
  });

  $('clearTokensBtn').addEventListener('click', async () => {
    try {
      await api('/api/remembered-logins/clear-tokens', { method: 'POST' });
      await loadOverview();
      toast('Cleared cached Microsoft login tokens.', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Check Java server connectivity
  $('testConnectionBtn').addEventListener('click', async () => {
    const p = state.overview?.activeProfile;
    if (!p) return;
    try {
      const res = await api('/api/ping/java', {
        method: 'POST',
        body: JSON.stringify({ host: p.javaHost, port: p.javaPort }),
      });
      state.lastJavaPing = res;
      renderOverview();
      if (res.online) {
        toast(`Server Online! ${res.players.online}/${res.players.max} players (${res.latencyMs}ms)`, 'success');
      } else {
        toast(`Could not reach ${p.javaHost}:${p.javaPort} — check the IP or if the server is online.`, 'error');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Local PS5 discovery check
  $('testPs5DiscoveryBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/ping/bedrock', {
        method: 'POST',
        body: JSON.stringify({ host: '127.0.0.1', port: 19132 }),
      });
      state.lastBedrockPing = res;
      renderOverview();
      if (res.online) {
        toast(`PS5 Discovery Working! "${res.motd1}" responded in ${res.latencyMs}ms.`, 'success');
      } else {
        toast('Bridge is not running yet — press Start Bridge on the Play tab first.', 'error');
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Resource Pack upload, URL import, and GeyserOptionalPack
  $('packFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    try {
      toast(`Converting & installing "${file.name}"...`, 'info');
      const buf = await file.arrayBuffer();
      const res = await fetch('/api/packs/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name),
        },
        body: buf,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Pack upload failed');
      await loadOverview();
      const extra =
        data.pack?.kind === 'converted-java'
          ? ` (${data.pack.customItemsCount} custom items mapped for PS5!)`
          : '';
      toast(
        data.restartNeeded
          ? `Installed "${data.pack?.name}"${extra} — restart the bridge to apply on PS5.`
          : `Installed "${data.pack?.name}"${extra}!`,
        'success'
      );
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('packUrlForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('packUrlInput').value.trim();
    if (!url) return;
    try {
      $('packUrlBtn').disabled = true;
      toast('Downloading & converting resource pack from URL...', 'info');
      const data = await api('/api/packs/from-url', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      $('packUrlInput').value = '';
      await loadOverview();
      toast(
        data.restartNeeded
          ? `Imported "${data.pack?.name}" — restart bridge to send to PS5.`
          : `Imported "${data.pack?.name}"!`,
        'success'
      );
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('packUrlBtn').disabled = false;
    }
  });

  $('installOptionalPackBtn').addEventListener('click', async () => {
    try {
      $('installOptionalPackBtn').disabled = true;
      toast('Downloading GeyserOptionalPack...', 'info');
      const data = await api('/api/packs/optional-pack', { method: 'POST' });
      await loadOverview();
      toast(
        data.restartNeeded
          ? 'Installed GeyserOptionalPack — restart bridge to apply.'
          : 'Installed GeyserOptionalPack!',
        'success'
      );
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('installOptionalPackBtn').disabled = false;
    }
  });

  // MCXboxBroadcast Friend-Session buttons
  $('enableXboxBtn').addEventListener('click', async () => {
    try {
      $('enableXboxBtn').disabled = true;
      toast('Installing MCXboxBroadcast Friend Extension (~16 MB)...', 'info');
      const res = await api('/api/xbox-broadcast/enable', { method: 'POST' });
      await loadOverview();
      toast(
        res.restartNeeded
          ? 'Friend Broadcast enabled! Stop and Start the Bridge to sign into your Xbox Friend account.'
          : 'Friend Broadcast enabled! Press Start Bridge on the Play tab to link your Xbox Friend account.',
        'success'
      );
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('enableXboxBtn').disabled = false;
    }
  });

  $('disableXboxBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/xbox-broadcast/disable', { method: 'POST' });
      await loadOverview();
      toast(
        res.restartNeeded
          ? 'Friend Broadcast disabled (restart bridge to apply).'
          : 'Friend Broadcast disabled.',
        'info'
      );
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Remote Geyser LAN Relay
  $('relayForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/relay/start', {
        method: 'POST',
        body: JSON.stringify({
          remoteHost: $('relayRemoteHost').value,
          remotePort: Number($('relayRemotePort').value) || 19132,
          localPort: 19132,
        }),
      });
      toast('LAN Relay started! Look under Friends → LAN Games on PS5.', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('stopRelayBtn').addEventListener('click', async () => {
    try {
      await api('/api/relay/stop', { method: 'POST' });
      toast('LAN Relay stopped.', 'info');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Bug Report Modal
  const closeBugModal = () => $('bugReportModal').classList.add('hidden');
  $('openBugReportBtn').addEventListener('click', () => {
    $('bugReportModal').classList.remove('hidden');
    $('bugSummaryInput').focus();
  });
  $('closeBugModalBtn').addEventListener('click', closeBugModal);
  $('cancelBugModalBtn').addEventListener('click', closeBugModal);
  $('bugReportModal').addEventListener('click', (e) => {
    if (e.target === $('bugReportModal')) closeBugModal();
  });
  $('bugReportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      $('submitBugReportBtn').disabled = true;
      await api('/api/bug-report', {
        method: 'POST',
        body: JSON.stringify({
          summary: $('bugSummaryInput').value,
          details: $('bugDetailsInput').value,
          includeDiagnostics: $('bugIncludeDiag').checked,
        }),
      });
      $('bugSummaryInput').value = '';
      $('bugDetailsInput').value = '';
      closeBugModal();
      toast('Bug report sent! Thanks for letting us know.', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('submitBugReportBtn').disabled = false;
    }
  });

  // Updater & Geyser buttons
  $('checkAppUpdateBtn').addEventListener('click', () => checkAppUpdates(false));
  $('installAppUpdateBtn').addEventListener('click', installAppUpdate);
  $('bannerInstallUpdateBtn').addEventListener('click', installAppUpdate);

  $('updateGeyserBtn').addEventListener('click', async () => {
    try {
      $('updateGeyserBtn').disabled = true;
      await api('/api/geyser/download', { method: 'POST' });
      toast('Updated GeyserMC to the latest version!', 'success');
      await loadOverview();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      $('updateGeyserBtn').disabled = false;
    }
  });
}

(async function boot() {
  initEvents();
  connectWebSocket();
  await loadOverview();
  refreshAllServerPings();
  setInterval(refreshAllServerPings, 30000);
})();
