// DAW-ready export cache — stretched WAVs for OS drag-and-drop.
// Lives under userData/exports/ with LRU pruning so disk use stays bounded.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readFloatWav } = require('./audio-trim');
const { stretchSeamless } = require('./stretch');
const { sanitize } = require('./files');

const DEFAULT_MAX_ENTRIES = 96;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB

let exportsRoot = null;
let manifestPath = null;
let manifest = { entries: {} };
let maxEntries = DEFAULT_MAX_ENTRIES;
let maxBytes = DEFAULT_MAX_BYTES;
const memIndex = new Map();

function init(userDataDir, opts = {}) {
  exportsRoot = path.join(userDataDir, 'exports');
  manifestPath = path.join(exportsRoot, 'manifest.json');
  fs.mkdirSync(exportsRoot, { recursive: true });
  setLimits(opts);
  loadManifest();
  reconcileDisk();
  prune();
  return exportsRoot;
}

function dir() { return exportsRoot; }

function isExportPath(filePath) {
  if (!filePath || !exportsRoot) return false;
  const resolved = path.resolve(filePath);
  const root = path.resolve(exportsRoot);
  return resolved === root || resolved.startsWith(root + path.sep);
}

function setLimits({ maxEntries: me, maxBytesMb } = {}) {
  if (Number.isFinite(me) && me > 0) maxEntries = Math.floor(me);
  if (Number.isFinite(maxBytesMb) && maxBytesMb > 0) {
    maxBytes = Math.floor(maxBytesMb * 1024 * 1024);
  }
}

function loadManifest() {
  manifest = { entries: {} };
  memIndex.clear();
  if (!manifestPath || !fs.existsSync(manifestPath)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed?.entries && typeof parsed.entries === 'object') manifest.entries = parsed.entries;
  } catch (e) {
    console.warn('[export-cache] manifest read failed:', e.message);
  }
  for (const [key, ent] of Object.entries(manifest.entries)) {
    if (ent?.path && fs.existsSync(ent.path)) memIndex.set(key, ent);
    else delete manifest.entries[key];
  }
  saveManifest();
}

function saveManifest() {
  if (!manifestPath) return;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

function reconcileDisk() {
  if (!exportsRoot || !fs.existsSync(exportsRoot)) return;
  const onDisk = new Set();
  for (const name of fs.readdirSync(exportsRoot)) {
    if (!name.endsWith('.wav')) continue;
    onDisk.add(path.join(exportsRoot, name));
  }
  const known = new Set();
  for (const [key, ent] of Object.entries(manifest.entries)) {
    if (ent?.path && fs.existsSync(ent.path)) known.add(ent.path);
    else {
      delete manifest.entries[key];
      memIndex.delete(key);
    }
  }
  for (const p of onDisk) {
    if (!known.has(p)) {
      try { fs.unlinkSync(p); } catch (_) {}
    }
  }
  saveManifest();
}

function totalBytes() {
  let n = 0;
  for (const ent of memIndex.values()) n += ent.bytes || 0;
  return n;
}

function touchEntry(key) {
  const ent = manifest.entries[key];
  if (!ent) return;
  ent.lastUsed = Date.now();
  memIndex.set(key, ent);
  saveManifest();
}

function prune() {
  const entries = Object.entries(manifest.entries)
    .filter(([, ent]) => ent?.path && fs.existsSync(ent.path))
    .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0));

  let count = entries.length;
  let bytes = totalBytes();

  for (const [key, ent] of entries) {
    if (count <= maxEntries && bytes <= maxBytes) break;
    try { fs.unlinkSync(ent.path); } catch (_) {}
    delete manifest.entries[key];
    memIndex.delete(key);
    count--;
    bytes -= ent.bytes || 0;
  }
  saveManifest();
}

function cacheKey(soundId, timeRatio, pitchScale, rubberband, exportBars) {
  const barPart = exportBars > 0 ? `:b${exportBars}` : '';
  return `${soundId}:${timeRatio.toFixed(5)}:${pitchScale.toFixed(5)}:${rubberband ? 1 : 0}${barPart}`;
}

function trimChannelsToBars(chans, sampleRate, bars, bpm) {
  const barN = Math.round(Number(bars) || 0);
  const exportBpm = Number(bpm) || 0;
  if (!barN || !exportBpm || !sampleRate) return chans;
  const frames = Math.round(barN * 4 * (60 / exportBpm) * sampleRate);
  if (frames <= 0) return chans;
  return chans.map((ch) => {
    if (ch.length <= frames) return ch;
    return ch.subarray(0, frames);
  });
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function formatKeyLabel(keyRoot, keyQual) {
  const root = Number(keyRoot);
  if (!Number.isFinite(root) || root < 0 || root > 11) return 'NoKey';
  let n = NOTE_NAMES[Math.round(root)].replace('#', 's');
  if (keyQual === 'min') return `${n}m`;
  return n;
}

function buildExportStem({ baseName, exportBpm, keyRoot, keyQual, bars }) {
  const raw = String(baseName || 'sound').replace(/\.wav$/i, '').trim();
  const safeBase = sanitize(raw) || 'sound';
  const bpm = Math.round(Number(exportBpm) || 0);
  const bpmPart = bpm > 0 ? `${bpm}BPM` : 'UNKbpm';
  const keyPart = formatKeyLabel(keyRoot, keyQual);
  let stem = `${safeBase}_${bpmPart}_${keyPart}`;
  const barN = Math.round(Number(bars) || 0);
  if (barN > 0) stem += `_${barN}bar`;
  return stem.slice(0, 160);
}

function outPathFor(payload, sigHash) {
  const stem = buildExportStem(payload);
  let name = `${stem}.wav`;
  let dest = path.join(exportsRoot, name);
  if (!fs.existsSync(dest)) return dest;
  name = `${stem}_${sigHash}.wav`;
  dest = path.join(exportsRoot, name);
  if (!fs.existsSync(dest)) return dest;
  let i = 2;
  while (fs.existsSync(dest)) {
    name = `${stem}_${sigHash}_${i}.wav`;
    dest = path.join(exportsRoot, name);
    i++;
  }
  return dest;
}

function channelsFromInterleaved(samples, channels) {
  const frames = Math.floor(samples.length / channels);
  const out = [];
  for (let c = 0; c < channels; c++) {
    const ch = new Float32Array(frames);
    for (let f = 0; f < frames; f++) ch[f] = samples[f * channels + c];
    out.push(ch);
  }
  return out;
}

function interleavedFromChannels(chans) {
  const channels = chans.length;
  const frames = chans[0].length;
  const out = new Float32Array(frames * channels);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) out[f * channels + c] = chans[c][f];
  }
  return out;
}

function writePcm16Wav(destPath, interleaved, channels, sampleRate) {
  const frameCount = Math.floor(interleaved.length / channels);
  const pcm = Buffer.alloc(frameCount * channels * 2);
  for (let i = 0; i < interleaved.length; i++) {
    const s = Math.max(-1, Math.min(1, interleaved[i]));
    pcm.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(destPath, Buffer.concat([header, pcm]));
}

function registerFile(key, outPath, soundId) {
  const st = fs.statSync(outPath);
  const ent = {
    path: outPath,
    soundId,
    bytes: st.size,
    lastUsed: Date.now(),
  };
  manifest.entries[key] = ent;
  memIndex.set(key, ent);
  saveManifest();
  prune();
  return outPath;
}

async function exportForDrag(payload) {
  const filePathOut = resolveForDragSync(payload);
  if (filePathOut) return filePathOut;

  const { filePath, soundId, timeRatio, pitchScale, rubberband, exportBpm, bars } = payload;
  if (!exportsRoot) throw new Error('Export cache not initialized');
  if (!filePath || !fs.existsSync(filePath)) throw new Error('Sound file not found');

  const tr = Number(timeRatio) || 1;
  const ps = Number(pitchScale) || 1;
  const barN = Math.round(Number(bars) || 0);
  const key = cacheKey(soundId, tr, ps, rubberband, barN);
  const sigHash = crypto.createHash('md5').update(key).digest('hex').slice(0, 6);
  const outPath = outPathFor(payload, sigHash);

  const { samples, channels, sampleRate } = readFloatWav(filePath);
  const chans = channelsFromInterleaved(samples, channels);
  let { channels: out } = await stretchSeamless(chans, sampleRate, tr, ps, false, { seamless: true });
  out = trimChannelsToBars(out, sampleRate, barN, exportBpm);
  const interleaved = interleavedFromChannels(out);
  writePcm16Wav(outPath, interleaved, out.length, sampleRate);
  return registerFile(key, outPath, soundId);
}

/** Cache hit or fast copy only — safe to call synchronously from dragstart. */
function resolveForDragSync(payload) {
  const { filePath, soundId, timeRatio, pitchScale, rubberband, exportBpm, bars } = payload;
  if (!exportsRoot) return null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const tr = Number(timeRatio) || 1;
  const ps = Number(pitchScale) || 1;
  const barN = Math.round(Number(bars) || 0);
  const key = cacheKey(soundId, tr, ps, rubberband, barN);
  const hit = manifest.entries[key];
  if (hit?.path && fs.existsSync(hit.path)) {
    touchEntry(key);
    return hit.path;
  }

  const isIdentity = Math.abs(tr - 1) < 1e-3 && Math.abs(ps - 1) < 1e-4;
  if (!isIdentity && rubberband) return null;
  if (barN > 0 && exportBpm > 0) return null;

  const sigHash = crypto.createHash('md5').update(key).digest('hex').slice(0, 6);
  const outPath = outPathFor(payload, sigHash);
  fs.copyFileSync(filePath, outPath);
  return registerFile(key, outPath, soundId);
}

function invalidateSound(soundId) {
  const sid = Number(soundId);
  for (const [key, ent] of Object.entries(manifest.entries)) {
    if (ent.soundId === sid) {
      if (ent.path) { try { fs.unlinkSync(ent.path); } catch (_) {} }
      delete manifest.entries[key];
      memIndex.delete(key);
    }
  }
  saveManifest();
}

function clearAll() {
  for (const ent of Object.values(manifest.entries)) {
    if (ent?.path) { try { fs.unlinkSync(ent.path); } catch (_) {} }
  }
  manifest = { entries: {} };
  memIndex.clear();
  saveManifest();
  if (exportsRoot && fs.existsSync(exportsRoot)) {
    for (const name of fs.readdirSync(exportsRoot)) {
      if (name.endsWith('.wav')) {
        try { fs.unlinkSync(path.join(exportsRoot, name)); } catch (_) {}
      }
    }
  }
}

function stats() {
  const count = memIndex.size;
  const bytes = totalBytes();
  return {
    path: exportsRoot,
    count,
    bytes,
    bytesLabel: fmtBytes(bytes),
    maxEntries,
    maxBytes,
    maxBytesMb: Math.round(maxBytes / (1024 * 1024)),
  };
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

module.exports = {
  init,
  dir,
  setLimits,
  exportForDrag,
  resolveForDragSync,
  isExportPath,
  invalidateSound,
  clearAll,
  prune,
  stats,
  fmtBytes,
};
