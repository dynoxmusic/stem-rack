#!/usr/bin/env node
// Soft-delete hides sounds from the library; undo restores them; purge removes file + row after 24h.

const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('../src/main/db');
const files = require('../src/main/files');

const RETENTION_MS = 24 * 60 * 60 * 1000;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stemrack-trash-'));
files.init(root);
db.init(root);

const wav = path.join(root, 'sounds', '1', 'kick.wav');
fs.mkdirSync(path.dirname(wav), { recursive: true });
fs.writeFileSync(wav, 'RIFF----WAVEfmt ');

const id = db.createSound({
  name: 'kick', file_path: wav, folder_id: 1, bpm: 140, bars: 4, length_seconds: 2,
}, ['drums']);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(db.listSounds('all').length === 1, 'expected 1 active sound');

db.deleteSound(id);
assert(db.listSounds('all').length === 0, 'deleted sound should be hidden');
assert(db.getSoundSnapshot(id), 'snapshot should exist while in trash');
assert(fs.existsSync(wav), 'wav should remain on disk during soft delete');

const snap = db.getSoundSnapshot(id);
db.restoreSound(snap);
assert(db.listSounds('all').length === 1, 'undo restore should show sound again');

db.deleteSound(id);
db.setSoundDeletedAt(id, Date.now() - RETENTION_MS - 1000);

const expired = db.listSoundsDeletedBefore(Date.now() - RETENTION_MS);
assert(expired.length === 1, 'expected 1 expired sound');
files.deleteLibraryFile(expired[0].file_path);
db.hardDeleteSound(expired[0].id);
assert(!fs.existsSync(wav), 'wav should be purged after retention');
assert(!db.getSoundSnapshot(id), 'row should be hard-deleted');

console.log('[sound-trash] OK');
fs.rmSync(root, { recursive: true, force: true });
