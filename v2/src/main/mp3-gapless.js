// MP3 gapless metadata — encoder delay/padding in samples (iTunSMPB, LAME/Xing).

const fs = require('fs');

/**
 * Read gapless sample counts from MP3 tags.
 * Returns { delaySamples, paddingSamples } or null if unknown.
 * Sample counts are at the file's native sample rate (usually 44100).
 */
function readMp3Gapless(filePath) {
  const buf = fs.readFileSync(filePath);
  const itunes = parseITunSMPB(buf);
  if (itunes) return itunes;
  const lame = parseLameXingGapless(buf);
  if (lame) return lame;
  return null;
}

function parseITunSMPB(buf) {
  const latin = buf.toString('latin1');
  const idx = latin.indexOf('iTunSMPB');
  if (idx < 0) return null;
  const chunk = latin.slice(idx, idx + 120);
  const m = chunk.match(/(\d{8})\s+([0-9A-Fa-f]{8})\s+([0-9A-Fa-f]{8})/);
  if (!m) return null;
  const delay = parseInt(m[2], 16);
  const padding = parseInt(m[3], 16);
  if (!Number.isFinite(delay) || !Number.isFinite(padding)) return null;
  return { delaySamples: delay, paddingSamples: padding, source: 'iTunSMPB' };
}

/** LAME / Xing / Info VBR header gapless fields (576-sample granules). */
function parseLameXingGapless(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit - 4; i++) {
    const tag = buf.toString('ascii', i, i + 4);
    if (tag !== 'Xing' && tag !== 'Info') continue;
    const flags = buf.readUInt32BE(i + 4);
    let off = i + 8;
    if (flags & 1) off += 4;
    if (flags & 2) off += 4;
    if (flags & 4) off += 100;
    if (flags & 8) off += 4;
    if (off + 24 > buf.length) continue;
    const lameMark = buf.toString('ascii', off, off + 4);
    if (lameMark !== 'LAME') continue;
    const delayGranules = ((buf[off + 21] & 0xff) << 4) | ((buf[off + 22] & 0xf0) >> 4);
    const padGranules = ((buf[off + 22] & 0x0f) << 8) | (buf[off + 23] & 0xff);
    const delaySamples = delayGranules * 576;
    const paddingSamples = padGranules * 576;
    if (delaySamples > 0 || paddingSamples > 0) {
      return { delaySamples, paddingSamples, source: 'LAME' };
    }
  }
  return null;
}

/** Scale gapless counts when decoded sample rate differs from tag reference (44100). */
function scaleGapless(gapless, sampleRate) {
  if (!gapless) return null;
  const ref = gapless.sampleRate || 44100;
  if (sampleRate === ref) return gapless;
  const ratio = sampleRate / ref;
  return {
    delaySamples: Math.round(gapless.delaySamples * ratio),
    paddingSamples: Math.round(gapless.paddingSamples * ratio),
    source: gapless.source,
  };
}

function stripGaplessPadding(samples, channels, delaySamples, paddingSamples) {
  const frames = Math.floor(samples.length / channels);
  const start = Math.max(0, Math.min(frames, Math.round(delaySamples || 0)));
  const end = Math.max(start + 1, frames - Math.max(0, Math.round(paddingSamples || 0)));
  if (start === 0 && end === frames) {
    return { samples, strippedStart: 0, strippedEnd: 0 };
  }
  const out = samples.subarray(start * channels, end * channels);
  return {
    samples: out,
    strippedStart: start,
    strippedEnd: frames - end,
  };
}

function peakRmsInRange(samples, channels, startFrame, frameCount) {
  const frames = Math.floor(samples.length / channels);
  const f0 = Math.max(0, startFrame);
  const f1 = Math.min(frames, f0 + Math.max(0, frameCount));
  let sum = 0;
  let n = 0;
  for (let f = f0; f < f1; f++) {
    const base = f * channels;
    for (let c = 0; c < channels; c++) {
      const v = samples[base + c];
      sum += v * v;
      n += 1;
    }
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/**
 * Strip encoder delay/padding only when the affected region is actually silent.
 * ffmpeg-decoded MP3 usually starts at the first audible sample — bogus or
 * album-scale LAME/Xing gapless tags must not eat musical intro/outro.
 */
function safeStripGaplessPadding(samples, channels, sampleRate, gapless, options = {}) {
  const frames = Math.floor(samples.length / channels);
  if (!gapless || !frames) {
    return { samples, strippedStart: 0, strippedEnd: 0 };
  }

  const absFloor = options.absFloor ?? 3e-5;
  const maxStartMs = options.maxStartMs ?? 120;
  const maxEndMs = options.maxEndMs ?? 500;
  const maxGranuleSamples = 576 * 4;

  let delaySamples = Math.max(0, Math.round(gapless.delaySamples || 0));
  let paddingSamples = Math.max(0, Math.round(gapless.paddingSamples || 0));
  if (delaySamples > maxGranuleSamples) delaySamples = 0;
  if (paddingSamples > maxGranuleSamples) paddingSamples = 0;

  const maxStartFrames = Math.round((maxStartMs / 1000) * sampleRate);
  const maxEndFrames = Math.round((maxEndMs / 1000) * sampleRate);

  let start = 0;
  if (delaySamples > 0) {
    const check = Math.min(frames, delaySamples, maxStartFrames);
    if (check > 0 && peakRmsInRange(samples, channels, 0, check) < absFloor) {
      start = check;
    }
  }

  let end = frames;
  if (paddingSamples > 0) {
    const check = Math.min(frames - start, paddingSamples, maxEndFrames);
    const regionStart = frames - check;
    if (check > 0 && peakRmsInRange(samples, channels, regionStart, check) < absFloor) {
      end = regionStart;
    }
  }

  if (start === 0 && end === frames) {
    return { samples, strippedStart: 0, strippedEnd: 0 };
  }

  return {
    samples: samples.subarray(start * channels, end * channels),
    strippedStart: start,
    strippedEnd: frames - end,
  };
}

module.exports = {
  readMp3Gapless,
  scaleGapless,
  stripGaplessPadding,
  safeStripGaplessPadding,
};
