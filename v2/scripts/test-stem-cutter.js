#!/usr/bin/env node
// Re-cut must not leave stale stem WAVs that can be mistaken for the latest cut.

const fs = require('fs');
const path = require('path');
const { cutStems, planStemCut, roundUpStemBars } = require('../src/main/stem-cutter');
const { readWavInfo } = require('../src/main/files');

function makeBarMarkedWav(file, { bpm = 120, totalBars = 16 } = {}) {
  const sr = 44100;
  const barSec = 240 / bpm;
  const dur = totalBars * barSec;
  const frames = Math.floor(dur * sr);
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    const bar = Math.floor(t / barSec);
    const freq = 220 + bar * 80;
    const v = Math.sin(2 * Math.PI * freq * t) * 0.45;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
  return readWavInfo(file);
}

function fileHash(p) {
  const b = fs.readFileSync(p);
  let h = 0;
  for (let i = 44; i < b.length; i += 97) h = (h * 31 + b[i]) | 0;
  return h;
}

const root = path.join(__dirname, '..', '.tmp-stem-cutter-test');
fs.mkdirSync(root, { recursive: true });
const src = path.join(root, 'loop_source.wav');
makeBarMarkedWav(src);

const bpm = 120;
const cut1 = cutStems(src, {
  bpm,
  cutId: 1,
  manual: true,
  segments: [
    { startBar: 0, bars: 4 },
    { startBar: 4, bars: 4 },
    { startBar: 8, bars: 4 },
    { startBar: 12, bars: 4 },
  ],
  baseName: 'loop',
});
const cut1Hashes = cut1.stems.map((s) => fileHash(s.path));
const cut2 = cutStems(src, {
  bpm,
  cutId: 2,
  manual: true,
  segments: [
    { startBar: 8, bars: 4 },
    { startBar: 12, bars: 4 },
  ],
  baseName: 'loop',
});

const dirFiles = fs.readdirSync(cut2.stemsDir).sort();
const onlyLatestBatch = dirFiles.length === 2
  && dirFiles.every((f) => f.includes('_2.wav'));
const pathsUnique = cut1.stems[0].path !== cut2.stems[0].path;
const newAudioDiffers = fileHash(cut2.stems[0].path) !== cut1Hashes[0];
const matchesBar8 = fileHash(cut2.stems[0].path) === cut1Hashes[2];

const ok = onlyLatestBatch && pathsUnique && newAudioDiffers && matchesBar8;
console.log(`[recut-clears-stale] files=${dirFiles.join(',')} uniquePaths=${pathsUnique} bar8match=${matchesBar8} ${ok ? 'OK' : 'FAIL'}`);
if (!ok) process.exit(1);

const barSec = 240 / bpm;
const tailPlan = planStemCut({
  lengthSeconds: 10.8 * barSec,
  bpm,
  previewBars: 4,
  gapBars: 0,
  stemBars: 4,
  trimTail: false,
});
// 10.8 bars: preview 4 + one stem rounded 6.8→8 bars
const tailOk = tailPlan.stemCount === 1
  && tailPlan.stems[0].bars === 8
  && tailPlan.stems[0].startBar === 4;
console.log(`[tail-round-up] stems=${tailPlan.stemCount} last=${tailPlan.stems[0]?.bars}b ${tailOk ? 'OK' : 'FAIL'}`);
if (!tailOk) process.exit(1);

if (roundUpStemBars(3.8, 4) !== 4 || roundUpStemBars(6.8, 4) !== 8) {
  console.error('[round-up-stem-bars] FAIL');
  process.exit(1);
}
console.log('[round-up-stem-bars] OK');
