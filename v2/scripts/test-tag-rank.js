#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');
const db = require('../src/main/db');
const files = require('../src/main/files');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stemrack-tags-'));
files.init(root);
db.init(root);

function add(name, tags) {
  const wav = path.join(root, 'sounds', `${name}.wav`);
  fs.mkdirSync(path.dirname(wav), { recursive: true });
  fs.writeFileSync(wav, 'RIFF');
  db.createSound({ name, file_path: wav, bpm: 120, bars: 4, length_seconds: 2 }, tags);
}

add('a', ['kick', 'drums']);
add('b', ['kick', 'loop']);
add('c', ['kick']);
add('d', ['bass']);

const ranked = db.listTags();
if (ranked[0] !== 'kick') throw new Error(`expected kick first, got ${ranked.join(',')}`);
if (ranked.length !== 4) throw new Error(`expected 4 tags, got ${ranked.length}`);

console.log('[tag-rank] OK');
fs.rmSync(root, { recursive: true, force: true });
