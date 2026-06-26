// In-app updater — fetches a hosted manifest and opens the platform installer.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { app, shell } = require('electron');

function compareVersion(a, b) {
  const norm = (v) => {
    const s = String(v || '0').trim();
    const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/);
    if (!m) return [0, 0, 0, 0];
    return [m[1], m[2], m[3], m[4] || '0'].map((x) => parseInt(x, 10));
  };
  const av = norm(a);
  const bv = norm(b);
  for (let i = 0; i < 4; i++) {
    if (av[i] !== bv[i]) return av[i] > bv[i] ? 1 : -1;
  }
  return 0;
}

function channelPath(resourcesPath) {
  if (!resourcesPath) return null;
  const p = path.join(resourcesPath, 'update-channel.json');
  return fs.existsSync(p) ? p : null;
}

function getChannel(resourcesPath) {
  const p = channelPath(resourcesPath);
  if (!p) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
}

function fetchJson(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'StemRack-Updater' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        fetchJson(res.headers.location, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`Update server returned HTTP ${res.statusCode}`));
        res.resume();
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (_) {
          reject(new Error('Update manifest is not valid JSON'));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('Update check timed out'));
    });
  });
}

function downloadFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const file = fs.createWriteStream(destPath);
    const req = lib.get(url, { headers: { 'User-Agent': 'StemRack-Updater' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        fs.unlink(destPath, () => {});
        downloadFile(res.headers.location, destPath, onProgress).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`Download failed (HTTP ${res.statusCode})`));
        res.resume();
        return;
      }
      const total = Number(res.headers['content-length']) || 0;
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress && total > 0) onProgress({ received, total, percent: received / total });
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(destPath)));
    });
    req.on('error', (err) => {
      file.close();
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

function manifestInstallerUrl(manifest) {
  return manifest.installerUrl || manifest.pkgUrl || null;
}

function defaultInstallerName(url) {
  const ext = process.platform === 'darwin' ? '.pkg' : '.exe';
  try {
    const base = path.basename(new URL(url).pathname);
    if (base && base !== '/') return base;
  } catch (_) { /* ignore */ }
  return `StemRack-update${ext}`;
}

function getInfo(currentVersion, resourcesPath) {
  const channel = getChannel(resourcesPath);
  return {
    currentVersion,
    channelConfigured: !!(channel && channel.manifestUrl),
    manifestUrl: channel?.manifestUrl || null,
    platform: process.platform,
  };
}

async function checkForUpdates(currentVersion, resourcesPath) {
  const channel = getChannel(resourcesPath);
  if (!channel?.manifestUrl) {
    return {
      ok: false,
      status: 'unconfigured',
      message: 'Updates are not set up yet — ask the person who sent you the app for a new installer.',
      currentVersion,
    };
  }
  const manifest = await fetchJson(channel.manifestUrl);
  const latestVersion = manifest.version;
  const installerUrl = manifestInstallerUrl(manifest);
  if (!latestVersion || !installerUrl) {
    throw new Error('Update manifest is missing version or installerUrl');
  }
  if (compareVersion(latestVersion, currentVersion) <= 0) {
    return { ok: true, status: 'current', currentVersion, latestVersion };
  }
  return {
    ok: true,
    status: 'available',
    currentVersion,
    latestVersion,
    installerUrl,
    pkgUrl: installerUrl,
    notes: manifest.notes || '',
  };
}

async function downloadAndOpen(installerUrl, onProgress) {
  if (!installerUrl) throw new Error('No download URL');
  const name = defaultInstallerName(installerUrl);
  const dest = path.join(app.getPath('downloads'), name);
  await downloadFile(installerUrl, dest, onProgress);
  const err = await shell.openPath(dest);
  if (err) throw new Error(err);
  return { ok: true, path: dest };
}

module.exports = {
  compareVersion,
  getInfo,
  checkForUpdates,
  downloadAndOpen,
};
