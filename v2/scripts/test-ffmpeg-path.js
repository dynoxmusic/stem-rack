#!/usr/bin/env node
/** Quick check: ffmpeg path resolves outside app.asar when packaged. */
const fs = require('fs');
const path = require('path');
const { ffmpegPath } = require('../src/main/loop-prepare');

const bin = ffmpegPath();
if (!bin) {
  console.error('FAIL: ffmpeg not found');
  process.exit(1);
}
if (bin.includes(`${path.sep}app.asar${path.sep}`)) {
  console.error('FAIL: ffmpeg still points inside app.asar:', bin);
  process.exit(1);
}
if (!fs.existsSync(bin)) {
  console.error('FAIL: path missing:', bin);
  process.exit(1);
}
const st = fs.statSync(bin);
if (!st.isFile()) {
  console.error('FAIL: not a file:', bin);
  process.exit(1);
}
console.log('OK:', bin);
