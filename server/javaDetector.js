const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORTABLE_JAVA_DIR = path.join(__dirname, '..', 'runtime', 'java');

function parseJavaVersionOutput(output) {
  if (!output) return null;
  const match = output.match(/version\s+"([^"]+)"/i) || output.match(/openjdk\s+([0-9._+-]+)/i);
  if (!match) return null;
  const raw = match[1];
  let major = 0;
  if (raw.startsWith('1.')) {
    major = parseInt(raw.split('.')[1], 10) || 0;
  } else {
    major = parseInt(raw.split('.')[0], 10) || 0;
  }
  const vendorLine = output.split(/\r?\n/)[1] || '';
  return { raw, major, vendor: vendorLine.trim() };
}

function inspectJavaBinary(javaExe, source) {
  return new Promise((resolve) => {
    execFile(javaExe, ['-version'], { timeout: 4000 }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      const combined = `${stderr || ''}\n${stdout || ''}`.trim();
      const parsed = parseJavaVersionOutput(combined);
      if (!parsed) return resolve(null);
      resolve({
        path: javaExe,
        source,
        version: parsed.raw,
        major: parsed.major,
        vendor: parsed.vendor,
        compatible: parsed.major >= 21,
      });
    });
  });
}

function collectCandidatePaths() {
  const candidates = [];
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';

  // 1. Portable JRE inside runtime/java
  if (fs.existsSync(PORTABLE_JAVA_DIR)) {
    try {
      const entries = fs.readdirSync(PORTABLE_JAVA_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const p = path.join(PORTABLE_JAVA_DIR, entry.name, 'bin', exeName);
          if (fs.existsSync(p)) candidates.push({ path: p, source: 'Portable (App Managed)' });
        }
      }
      const direct = path.join(PORTABLE_JAVA_DIR, 'bin', exeName);
      if (fs.existsSync(direct)) candidates.push({ path: direct, source: 'Portable (App Managed)' });
    } catch (_) {}
  }

  // 2. JAVA_HOME
  if (process.env.JAVA_HOME) {
    const p = path.join(process.env.JAVA_HOME, 'bin', exeName);
    if (fs.existsSync(p)) candidates.push({ path: p, source: 'JAVA_HOME' });
  }

  // 3. System PATH default
  candidates.push({ path: exeName, source: 'System PATH' });

  // 4. Platform standard JDK install folders
  const scanRoots =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Eclipse Adoptium',
          'C:\\Program Files\\Java',
          'C:\\Program Files\\Microsoft',
          'C:\\Program Files\\Zulu',
          'C:\\Program Files\\BellSoft',
          'C:\\Program Files\\Amazon Corretto',
          'C:\\Program Files\\Semeru',
        ]
      : process.platform === 'darwin'
      ? ['/Library/Java/JavaVirtualMachines', '/opt/homebrew/opt']
      : ['/usr/lib/jvm', '/usr/local/lib/jvm'];

  for (const root of scanRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const dirs = fs.readdirSync(root, { withFileTypes: true });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const possible =
          process.platform === 'darwin'
            ? [
                path.join(root, dir.name, 'Contents', 'Home', 'bin', exeName),
                path.join(root, dir.name, 'bin', exeName),
              ]
            : [path.join(root, dir.name, 'bin', exeName)];
        for (const p of possible) {
          if (fs.existsSync(p)) {
            candidates.push({ path: p, source: path.basename(root) });
          }
        }
      }
    } catch (_) {}
  }

  return candidates;
}

async function detectJavaRuntimes(customPath = null) {
  const candidates = collectCandidatePaths();
  if (customPath && fs.existsSync(customPath)) {
    candidates.unshift({ path: customPath, source: 'Custom' });
  }

  const seen = new Set();
  const uniqueCandidates = [];
  for (const c of candidates) {
    let key = c.path.toLowerCase();
    try {
      if (path.isAbsolute(c.path) && fs.existsSync(c.path)) {
        key = fs.realpathSync(c.path).toLowerCase();
      }
    } catch (_) {}
    if (!seen.has(key)) {
      seen.add(key);
      uniqueCandidates.push(c);
    }
  }

  const results = (
    await Promise.all(uniqueCandidates.map((c) => inspectJavaBinary(c.path, c.source)))
  ).filter(Boolean);

  // Deduplicate exact same version+path when PATH resolves to an installed JDK
  const deduped = [];
  const pathKeys = new Set();
  for (const r of results) {
    const k = `${r.path.toLowerCase()}|${r.version}`;
    if (!pathKeys.has(k)) {
      pathKeys.add(k);
      deduped.push(r);
    }
  }

  // Sort: compatible (>= 21) first, preferring Java 21 LTS first, then newer LTS, then higher
  deduped.sort((a, b) => {
    if (a.compatible !== b.compatible) return a.compatible ? -1 : 1;
    if (a.major === 21 && b.major !== 21) return -1;
    if (b.major === 21 && a.major !== 21) return 1;
    return b.major - a.major;
  });

  return {
    recommended: deduped.find((r) => r.compatible) || null,
    runtimes: deduped,
  };
}

module.exports = {
  detectJavaRuntimes,
  inspectJavaBinary,
  PORTABLE_JAVA_DIR,
};
