// File import: the app owns its own copy of every WAV (copied into per-folder
// directories under userData), and reads the clip length straight from the WAV
// header (no decode needed just for duration).

const fs = require('fs');
const path = require('path');

let SOUNDS_ROOT = null;
let COVERS_ROOT = null;
let USER_DATA = null;

function init(userDataDir) {
  USER_DATA = userDataDir;
  SOUNDS_ROOT = path.join(userDataDir, 'sounds');
  COVERS_ROOT = path.join(userDataDir, 'covers');
  fs.mkdirSync(SOUNDS_ROOT, { recursive: true });
  fs.mkdirSync(COVERS_ROOT, { recursive: true });
  return SOUNDS_ROOT;
}

function tempDir() {
  const d = path.join(USER_DATA || require('os').tmpdir(), 'tmp');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function isPathUnder(filePath, root) {
  if (!filePath || !root) return false;
  const resolved = path.resolve(filePath);
  const base = path.resolve(root);
  return resolved === base || resolved.startsWith(base + path.sep);
}

function isLibraryPath(filePath) {
  return isPathUnder(filePath, SOUNDS_ROOT);
}

const COVER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

function importCoverImage(srcPath, folderId) {
  const ext = path.extname(srcPath).toLowerCase();
  if (!COVER_EXTS.has(ext)) throw new Error('Cover must be JPG, PNG, WebP, or GIF');
  const dest = path.join(COVERS_ROOT, `${folderId}${ext}`);
  fs.copyFileSync(srcPath, dest);
  return dest;
}

function importCoverBuffer(buffer, folderId, ext = '.jpg') {
  const safe = COVER_EXTS.has(ext.toLowerCase()) ? ext.toLowerCase() : '.jpg';
  const dest = path.join(COVERS_ROOT, `${folderId}${safe}`);
  fs.writeFileSync(dest, Buffer.from(buffer));
  return dest;
}

// Minimal RIFF/WAVE header parse -> { sampleRate, channels, bitsPerSample, lengthSeconds }
function readWavInfo(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('not a WAV file');
    }
    let pos = 12;
    let sampleRate = 0, channels = 0, bitsPerSample = 0, dataBytes = 0;
    const chunkHdr = Buffer.alloc(8);
    const stat = fs.fstatSync(fd);
    while (pos + 8 <= stat.size) {
      fs.readSync(fd, chunkHdr, 0, 8, pos);
      const id = chunkHdr.toString('ascii', 0, 4);
      const size = chunkHdr.readUInt32LE(4);
      if (id === 'fmt ') {
        const fmt = Buffer.alloc(Math.min(size, 16));
        fs.readSync(fd, fmt, 0, fmt.length, pos + 8);
        channels = fmt.readUInt16LE(2);
        sampleRate = fmt.readUInt32LE(4);
        bitsPerSample = fmt.readUInt16LE(14);
      } else if (id === 'data') {
        dataBytes = size;
      }
      pos += 8 + size + (size % 2); // chunks are word-aligned
    }
    const bytesPerFrame = (bitsPerSample / 8) * channels;
    const lengthSeconds = bytesPerFrame > 0 ? dataBytes / (sampleRate * bytesPerFrame) : 0;
    return { sampleRate, channels, bitsPerSample, lengthSeconds };
  } finally {
    fs.closeSync(fd);
  }
}

/** Whole bars in 4/4 from clip length and BPM (nearest bar). */
function barsFromDuration(seconds, bpm) {
  if (!seconds || seconds <= 0 || !bpm || bpm <= 0) return null;
  return Math.max(1, Math.round((seconds * bpm) / 240));
}

function sanitize(name) {
  return name.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 120);
}

// Copy a dropped WAV into the app's storage for a folder; returns the stored path.
function importWav(srcPath, folderId) {
  if (path.extname(srcPath).toLowerCase() !== '.wav') {
    throw new Error('WAV only');
  }
  const dir = path.join(SOUNDS_ROOT, String(folderId || 'unfiled'));
  fs.mkdirSync(dir, { recursive: true });
  let dest = path.join(dir, sanitize(path.basename(srcPath)));
  // avoid clobbering an existing copy
  let i = 1;
  while (fs.existsSync(dest)) {
    const ext = path.extname(dest);
    dest = path.join(dir, sanitize(path.basename(srcPath, ext)) + ` (${i++})` + ext);
  }
  fs.copyFileSync(srcPath, dest);
  const info = readWavInfo(dest);
  return { storedPath: dest, ...info };
}

// When the renderer has no disk path (rare fallback), write bytes straight into library storage.
function importWavFromBuffer(buffer, fileName, folderId) {
  if (path.extname(fileName).toLowerCase() !== '.wav') {
    throw new Error('WAV only');
  }
  const dir = path.join(SOUNDS_ROOT, String(folderId || 'unfiled'));
  fs.mkdirSync(dir, { recursive: true });
  let dest = path.join(dir, sanitize(path.basename(fileName)));
  let i = 1;
  while (fs.existsSync(dest)) {
    const ext = path.extname(dest);
    dest = path.join(dir, sanitize(path.basename(fileName, ext)) + ` (${i++})` + ext);
  }
  fs.writeFileSync(dest, Buffer.from(buffer));
  const info = readWavInfo(dest);
  return { storedPath: dest, ...info };
}

function deleteLibraryFile(filePath) {
  if (!filePath || !isLibraryPath(filePath)) return false;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { init, readWavInfo, barsFromDuration, sanitize, importWav, importWavFromBuffer, importCoverImage, importCoverBuffer, tempDir, isLibraryPath, isPathUnder, deleteLibraryFile };
