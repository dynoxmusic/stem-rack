#!/usr/bin/env node
/**
 * Export the current library to distribution/macos/resources/Beta.stemrack
 * Usage:
 *   node scripts/export-beta-pack.js
 *   LIBRARY_USER_DATA="$HOME/Library/Application Support/Electron" node scripts/export-beta-pack.js
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const outPath = path.join(root, 'distribution/macos/resources/Beta.stemrack');

const userDataCandidates = [
  process.env.LIBRARY_USER_DATA,
  path.join(process.env.HOME || '', 'Library/Application Support/Stem Rack'),
  path.join(process.env.HOME || '', 'Library/Application Support/Electron'),
].filter(Boolean);

const userData = userDataCandidates.find((p) => fs.existsSync(p));

const db = require(path.join(root, 'src/main/db'));
const files = require(path.join(root, 'src/main/files'));
const { exportBetaLibraryPack } = require(path.join(root, 'src/main/pack'));

if (!userData) {
  console.error('[export-beta-pack] No library found. Tried:');
  for (const p of userDataCandidates) console.error('  ', p);
  console.error('Run Stem Rack once, add sounds, then re-run this script.');
  console.error('Or set LIBRARY_USER_DATA to your dev library path.');
  process.exit(1);
}

const { persistent } = db.init(userData);
if (!persistent) {
  console.error('[export-beta-pack] SQLite library not available at', userData);
  process.exit(1);
}
files.init(userData);

const folderName = process.env.BETA_PACK_FOLDER_NAME || 'Beta Library';
const result = exportBetaLibraryPack(db, files, outPath, { folderName });
console.log(`[export-beta-pack] Wrote ${result.soundCount} sounds → ${outPath}`);
