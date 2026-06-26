#!/usr/bin/env node
// Vendor Rubber Band source (cross-platform). See fetch-rubberband.sh for licence notes.

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const https = require('https');

const VERSION = 'v4.0.0';
const DEST = path.join(__dirname, '..', 'native', 'rubberband', 'vendor', 'rubberband');
const MARKER = path.join(DEST, 'single', 'RubberBandSingle.cpp');

function log(msg) { console.log(`[fetch] ${msg}`); }

function downloadTarball() {
  const tarball = `https://github.com/breakfastquay/rubberband/archive/refs/tags/${VERSION}.tar.gz`;
  const tmp = path.join(require('os').tmpdir(), `rubberband-${VERSION}.tar.gz`);
  log(`Downloading ${tarball} …`);
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(tmp);
    https.get(tarball, { headers: { 'User-Agent': 'StemRack-Build' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        https.get(res.headers.location, (r2) => r2.pipe(file)).on('error', reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(tmp)));
    }).on('error', reject);
  }).then((tmpFile) => {
    const parent = path.dirname(DEST);
    fs.mkdirSync(parent, { recursive: true });
    if (process.platform === 'win32') {
      execSync(`tar -xzf "${tmpFile}" -C "${parent}"`, { stdio: 'inherit' });
    } else {
      execSync(`tar -xzf "${tmpFile}" -C "${parent}"`, { stdio: 'inherit' });
    }
    const extracted = path.join(parent, `rubberband-${VERSION.slice(1)}`);
    if (fs.existsSync(extracted)) {
      if (fs.existsSync(DEST)) fs.rmSync(DEST, { recursive: true, force: true });
      fs.renameSync(extracted, DEST);
    }
    try { fs.unlinkSync(tmpFile); } catch (_) { /* ignore */ }
  });
}

async function main() {
  if (fs.existsSync(MARKER)) {
    log(`Rubber Band already present at ${DEST}`);
    return;
  }
  fs.mkdirSync(DEST, { recursive: true });
  try {
    execSync(`git clone --depth 1 --branch ${VERSION} https://github.com/breakfastquay/rubberband.git "${DEST}"`, { stdio: 'inherit' });
  } catch (_) {
    log('git clone failed — trying tarball');
    await downloadTarball();
  }
  if (!fs.existsSync(MARKER)) {
    console.error('[fetch] ERROR: single/RubberBandSingle.cpp not found after fetch.');
    process.exit(1);
  }
  log(`Done. Source at: ${DEST}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
