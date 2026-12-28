const os = require('os');
const { execFile } = require('child_process');

function computeBroadcast(address, netmask) {
  const ipParts = address.split('.').map(Number);
  const maskParts = netmask.split('.').map(Number);
  if (ipParts.length !== 4 || maskParts.length !== 4) return '255.255.255.255';
  return ipParts.map((octet, i) => (octet | (~maskParts[i] & 255))).join('.');
}

function scoreInterface(name, address) {
  const lower = name.toLowerCase();
  let score = 50;
  if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) score += 30;
  if (lower.includes('ethernet') || lower.includes('eth') || lower.includes('en0')) score += 35;
  if (
    lower.includes('vethernet') ||
    lower.includes('virtual') ||
    lower.includes('vmware') ||
    lower.includes('vbox') ||
    lower.includes('hyper-v') ||
    lower.includes('tailscale') ||
    lower.includes('zerotier') ||
    lower.includes('wsl') ||
    lower.includes('docker') ||
    lower.includes('loopback') ||
    lower.includes('hamachi')
  ) {
    score -= 40;
  }
  if (address.startsWith('192.168.')) score += 20;
  else if (address.startsWith('10.')) score += 10;
  else if (address.startsWith('172.')) score += 5;
  return score;
}

function getLocalNetworkInfo() {
  const ifaces = os.networkInterfaces();
  const addresses = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push({
          name,
          address: entry.address,
          netmask: entry.netmask,
          mac: entry.mac,
          broadcast: computeBroadcast(entry.address, entry.netmask),
          score: scoreInterface(name, entry.address),
        });
      }
    }
  }

  addresses.sort((a, b) => b.score - a.score);
  const primary = addresses[0] || null;

  return {
    hostname: os.hostname(),
    platform: os.platform(),
    primaryIp: primary ? primary.address : '127.0.0.1',
    primaryInterface: primary ? primary.name : null,
    interfaces: addresses,
  };
}

function getFirewallCommand(port = 19132) {
  const p = Number(port) || 19132;
  const p2 = p + 1;
  if (process.platform === 'win32') {
    return `New-NetFirewallRule -DisplayName "PS5JavaBridge Bedrock UDP" -Direction Inbound -Protocol UDP -LocalPort ${p},${p2} -Action Allow; New-NetFirewallRule -DisplayName "PS5JavaBridge NetherNet TCP" -Direction Inbound -Protocol TCP -LocalPort ${p} -Action Allow`;
  }
  if (process.platform === 'darwin') {
    return `sudo pfctl -s rules # Ensure macOS Application Firewall allows Java / Node UDP ${p},${p2} and TCP ${p}`;
  }
  return `sudo ufw allow ${p}/udp && sudo ufw allow ${p2}/udp && sudo ufw allow ${p}/tcp`;
}

function checkWindowsFirewall(port = 19132) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({ supported: false, hasRule: null, details: 'Non-Windows host' });
    }
    const p = Number(port) || 19132;
    const psScript = `
      $rules = Get-NetFirewallPortFilter -Protocol UDP -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPort -eq '${p}' -or $_.LocalPort -eq 'Any' } |
        Get-NetFirewallRule -ErrorAction SilentlyContinue |
        Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and ($_.DisplayName -like '*Geyser*' -or $_.DisplayName -like '*PS5JavaBridge*' -or $_.DisplayName -like '*Bedrock*' -or $_.DisplayName -like '*Minecraft*' -or $_.DisplayName -like '*Java*') } |
        Select-Object -First 5 -ExpandProperty DisplayName
      if ($rules) { $rules -join '|' } else { '' }
    `;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 4000 },
      (err, stdout) => {
        if (err) {
          return resolve({ supported: true, hasRule: null, details: 'Could not query Windows Firewall' });
        }
        const matched = (stdout || '')
          .trim()
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean);
        resolve({
          supported: true,
          hasRule: matched.length > 0,
          matchedRules: matched,
          command: getFirewallCommand(p),
        });
      }
    );
  });
}

function applyWindowsFirewallElevated(port = 19132) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      return reject(new Error('One-click firewall setup is only supported on Windows.'));
    }
    const inner = getFirewallCommand(port).replace(/'/g, "''");
    const ps = `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command','${inner}'`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 60000 }, (err) => {
      if (err) {
        return reject(new Error('Firewall prompt was cancelled or failed. You can still copy and run the command manually.'));
      }
      resolve(true);
    });
  });
}

module.exports = {
  getLocalNetworkInfo,
  getFirewallCommand,
  checkWindowsFirewall,
  applyWindowsFirewallElevated,
};
