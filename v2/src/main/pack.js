// Folder pack export / import — zip with WAVs + metadata + cover (`.stemrack`).

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const PACK_EXT = '.stemrack';
const LEGACY_PACK_EXT = '.soundpack';
const VERSION = 1;
const MANIFEST = 'pack.json';

function exportFolder(folderId, db, files, destPath) {
  const folder = db.getFolder(folderId);
  if (!folder) throw new Error('Folder not found');

  const sounds = db.listSounds(String(folderId));
  if (!sounds.length) throw new Error('Folder is empty — nothing to export');

  const zip = new AdmZip();
  const soundEntries = [];

  for (const s of sounds) {
    const wavName = path.basename(s.file_path);
    if (!fs.existsSync(s.file_path)) continue;
    zip.addLocalFile(s.file_path, 'sounds', wavName);
    soundEntries.push({
      wav: `sounds/${wavName}`,
      name: s.name,
      author: s.author || null,
      keyRoot: s.key_root,
      keyQuality: s.key_quality,
      bpm: s.bpm,
      bars: s.bars,
      lengthSeconds: s.length_seconds,
      tags: s.tags || [],
    });
  }

  if (!soundEntries.length) throw new Error('No sound files found on disk');

  const manifest = {
    version: VERSION,
    app: 'Stem Rack',
    exportedAt: Date.now(),
    folder: { name: folder.name },
    sounds: soundEntries,
  };

  if (folder.cover_image_path && fs.existsSync(folder.cover_image_path)) {
    const ext = path.extname(folder.cover_image_path) || '.jpg';
    zip.addLocalFile(folder.cover_image_path, '', `cover${ext}`);
    manifest.folder.coverFile = `cover${ext}`;
  }

  zip.addFile(MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  zip.writeZip(destPath);
  return { path: destPath, soundCount: soundEntries.length, folderName: folder.name };
}

/** Export every sound in the library into one beta folder pack. */
function exportBetaLibraryPack(db, files, destPath, { folderName = 'Beta Library' } = {}) {
  const sounds = db.listSounds('all');
  if (!sounds.length) throw new Error('Library is empty — add sounds before exporting the beta pack');

  const zip = new AdmZip();
  const soundEntries = [];
  const usedNames = new Set();

  for (const s of sounds) {
    if (!s.file_path || !fs.existsSync(s.file_path)) continue;
    let wavName = path.basename(s.file_path);
    const base = wavName.replace(/\.wav$/i, '');
    let n = 2;
    while (usedNames.has(wavName.toLowerCase())) {
      wavName = `${base}_${n}.wav`;
      n++;
    }
    usedNames.add(wavName.toLowerCase());
    zip.addLocalFile(s.file_path, 'sounds', wavName);
    soundEntries.push({
      wav: `sounds/${wavName}`,
      name: s.name,
      author: s.author || null,
      keyRoot: s.key_root,
      keyQuality: s.key_quality,
      bpm: s.bpm,
      bars: s.bars,
      lengthSeconds: s.length_seconds,
      tags: s.tags || [],
    });
  }

  if (!soundEntries.length) throw new Error('No WAV files found on disk for export');

  const manifest = {
    version: VERSION,
    app: 'Stem Rack',
    exportedAt: Date.now(),
    folder: { name: folderName },
    sounds: soundEntries,
  };

  zip.addFile(MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  zip.writeZip(destPath);
  return { path: destPath, soundCount: soundEntries.length, folderName };
}

function importPack(srcPath, db, files, defaultAuthor) {
  const zip = new AdmZip(srcPath);
  const entry = zip.getEntry(MANIFEST);
  if (!entry) throw new Error('Invalid pack — missing pack.json');

  const manifest = JSON.parse(zip.readAsText(entry));
  if (!manifest.folder?.name || !Array.isArray(manifest.sounds)) {
    throw new Error('Invalid pack manifest');
  }

  const tmpRoot = path.join(files.tempDir(), `pack-${Date.now()}`);
  fs.mkdirSync(tmpRoot, { recursive: true });
  zip.extractAllTo(tmpRoot, true);

  let coverPath = null;
  if (manifest.folder.coverFile) {
    const cp = path.join(tmpRoot, manifest.folder.coverFile);
    if (fs.existsSync(cp)) coverPath = cp;
  }

  const folderId = db.createFolder(manifest.folder.name, null);
  if (coverPath) {
    const stored = files.importCoverImage(coverPath, folderId);
    db.updateFolderCover(folderId, stored);
  }

  let imported = 0;
  for (const s of manifest.sounds) {
    const wavPath = path.join(tmpRoot, s.wav);
    if (!fs.existsSync(wavPath)) continue;
    const copied = files.importWav(wavPath, folderId);
    db.createSound({
      name: s.name,
      file_path: copied.storedPath,
      folder_id: folderId,
      key_root: s.keyRoot ?? null,
      key_quality: s.keyQuality ?? null,
      bpm: s.bpm ?? null,
      bars: s.bars ?? null,
      length_seconds: copied.lengthSeconds,
      author: s.author || defaultAuthor || null,
    }, s.tags || []);
    imported++;
  }

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}

  if (!imported) throw new Error('Pack contained no importable WAV files');
  return { folderId, folderName: manifest.folder.name, imported };
}

module.exports = { exportFolder, exportBetaLibraryPack, importPack, PACK_EXT, LEGACY_PACK_EXT };
