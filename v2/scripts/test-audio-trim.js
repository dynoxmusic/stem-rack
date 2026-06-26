#!/usr/bin/env node
// Headless trim sanity checks: silence + tone + silence, noisy lead, sharp attack.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { trimByTransients, trimLeadingDigitalSilence, writeFloatWav, readFloatWav } = require('../src/main/audio-trim');

const sr = 44100;
const channels = 2;

function synthCase({ leadSec, toneSec, tailSec, toneFn, leadNoise = 0 }) {
  const frames = Math.round((leadSec + toneSec + tailSec) * sr);
  const samples = new Float32Array(frames * channels);
  for (let f = 0; f < frames; f++) {
    const t = f / sr;
    let v = 0;
    if (t < leadSec) v = (Math.random() * 2 - 1) * leadNoise;
    else if (t < leadSec + toneSec) v = toneFn(t - leadSec);
    samples[f * 2] = v;
    samples[f * 2 + 1] = v;
  }
  return samples;
}

function runCase(name, samples, { leadSec, tailSec, toneSec, tolStart = 0.02, tolEnd = 0.02, tolKeep = 0.03 }) {
  const tmp = path.join(os.tmpdir(), `stem-trim-test-${Date.now()}-${name}.wav`);
  writeFloatWav(tmp, samples, channels, sr);
  const read = readFloatWav(tmp);
  const trimmed = trimByTransients(read.samples, channels, sr);
  fs.unlinkSync(tmp);

  const outSec = trimmed.samples.length / channels / sr;
  const startErr = Math.abs(trimmed.removedStartSec - leadSec);
  const endErr = Math.abs(trimmed.removedEndSec - tailSec);
  const toneKept = Math.abs(outSec - toneSec);
  const ok = startErr <= tolStart && endErr <= tolEnd && toneKept <= tolKeep;
  console.log(`[${name}] start err ${startErr.toFixed(4)} end err ${endErr.toFixed(4)} kept err ${toneKept.toFixed(4)} ${ok ? 'OK' : 'FAIL'}`);
  return ok;
}

const ok = [
  runCase('clean', synthCase({
    leadSec: 0.08,
    toneSec: 0.5,
    tailSec: 0.12,
    toneFn: (t) => Math.sin(2 * Math.PI * 440 * t) * 0.6,
  }), { leadSec: 0.08, toneSec: 0.5, tailSec: 0.12 }),
  runCase('noisy-lead', synthCase({
    leadSec: 0.15,
    toneSec: 0.5,
    tailSec: 0.1,
    leadNoise: 0.0004,
    toneFn: (t) => Math.sin(2 * Math.PI * 440 * t) * 0.6,
  }), { leadSec: 0.15, toneSec: 0.5, tailSec: 0.1, tolStart: 0.025 }),
  runCase('sharp-attack', synthCase({
    leadSec: 0.12,
    toneSec: 0.45,
    tailSec: 0.08,
    toneFn: (t) => {
      const attack = Math.min(1, t * 200);
      return Math.sin(2 * Math.PI * 80 * t) * attack * 0.85;
    },
  }), { leadSec: 0.12, toneSec: 0.45, tailSec: 0.08, tolStart: 0.01, tolEnd: 0.2, tolKeep: 0.2 }),
  (() => {
    const samples = synthCase({
      leadSec: 0.08,
      toneSec: 0.5,
      tailSec: 2.0,
      toneFn: (t) => Math.sin(2 * Math.PI * 440 * t) * 0.6,
    });
    const trimmed = trimByTransients(samples, channels, sr, { maxEndTrimSec: 0.5 });
    const outSec = trimmed.samples.length / channels / sr;
    const ok = trimmed.endTrimDeferredToBars
      && trimmed.removedEndSec < 0.01
      && Math.abs(outSec - (0.5 + 2.0)) < 0.05;
    console.log(`[long-tail-deferred] deferred=${trimmed.endTrimDeferredToBars} endRemoved=${trimmed.removedEndSec.toFixed(4)} kept=${outSec.toFixed(3)}s ${ok ? 'OK' : 'FAIL'}`);
    return ok;
  })(),
  (() => {
    const frames = Math.round(1.2 * sr);
    const samples = new Float32Array(frames * channels);
    for (let f = 0; f < frames; f++) {
      const t = f / sr;
      const fade = Math.min(1, t / 0.35);
      const v = Math.sin(2 * Math.PI * 220 * t) * fade * 0.08;
      samples[f * 2] = v;
      samples[f * 2 + 1] = v;
    }
    const lead = trimLeadingDigitalSilence(samples, channels, sr);
    const outSec = lead.samples.length / channels / sr;
    const ok = lead.removedStartSec < 0.005 && outSec > 1.15;
    console.log(`[quiet-fade-intro] removedStart=${lead.removedStartSec.toFixed(4)} kept=${outSec.toFixed(3)}s ${ok ? 'OK' : 'FAIL'}`);
    return ok;
  })(),
  (() => {
    const samples = synthCase({
      leadSec: 0.04,
      toneSec: 0.5,
      tailSec: 0.05,
      toneFn: (t) => Math.sin(2 * Math.PI * 440 * t) * 0.6,
    });
    const lead = trimLeadingDigitalSilence(samples, channels, sr);
    const ok = lead.removedStartSec >= 0.03 && lead.removedStartSec <= 0.06;
    console.log(`[digital-silence-lead] removedStart=${lead.removedStartSec.toFixed(4)} ${ok ? 'OK' : 'FAIL'}`);
    return ok;
  })(),
].every(Boolean);

if (!ok) {
  console.error('TRIM TEST FAILED');
  process.exit(1);
}
console.log('TRIM TEST OK');

const { alignLoopToBarGrid } = require('../src/main/audio-trim');
const bpm = 120;
const barSec = 240 / bpm;
const barFrames = Math.round(barSec * sr);
const totalFrames = barFrames * 8 + Math.round(barSec * 0.35 * sr);
const misaligned = new Float32Array(totalFrames * channels);
for (let f = 0; f < totalFrames; f++) {
  const v = Math.sin(2 * Math.PI * 440 * (f / sr)) * 0.5;
  misaligned[f * 2] = v;
  misaligned[f * 2 + 1] = v;
}
const aligned = alignLoopToBarGrid(misaligned, channels, sr, bpm, 0);
const outBars = aligned.samples.length / channels / sr / barSec;
const alignOk = aligned.trimmed && aligned.bars === 9 && Math.abs(outBars - 9) < 0.02;
console.log(`[bar-align] bars=${aligned.bars} trimmed=${aligned.trimmed} ${alignOk ? 'OK' : 'FAIL'}`);
if (!alignOk) process.exit(1);
