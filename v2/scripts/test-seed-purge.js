#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('../src/main/db');
const files = require('../src/main/files');
const { purgeLegacyBundledContent } = require('../src/main/seed');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stemrack-purge-'));
files.init(root);
db.init(root);

const hyperpop = db.createFolder('hyperpop');
const userFolder = db.createFolder('My Pack');

function addSound(name, folderId) {
  const wav = path.join(root, 'sounds', String(folderId), `${name}.wav`);
  fs.mkdirSync(path.dirname(wav), { recursive: true });
  fs.writeFileSync(wav, 'RIFF');
  return db.createSound({
    name, file_path: wav, folder_id: folderId, bpm: 120, bars: 4, length_seconds: 2,
  }, []);
}

addSound('ZAINWOLFER', hyperpop);
addSound('Lost Chapel', hyperpop);
addSound('My Loop', userFolder);

const before = db.listSounds('all').length;
const purged = purgeLegacyBundledContent(db, files, null);
const after = db.listSounds('all').length;

if (purged.sounds !== 2) throw new Error(`expected 2 seed sounds removed, got ${purged.sounds}`);
if (after !== 1) throw new Error(`expected 1 user sound left, got ${after}`);
if (db.listSounds('all')[0].name !== 'My Loop') throw new Error('wrong sound kept');
if (db.listFolders().some((f) => f.name.toLowerCase() === 'hyperpop')) {
  throw new Error('empty hyperpop folder should be removed');
}
if (!db.listFolders().some((f) => f.name === 'My Pack')) {
  throw new Error('user folder should remain');
}

console.log('[seed-purge] OK');
fs.rmSync(root, { recursive: true, force: true });
