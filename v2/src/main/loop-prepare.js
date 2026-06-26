// Decode MP3 → float WAV, strip encoder silence at edges, write staged source for Stem Cutter.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  trimByTransients,
  trimLeadingDigitalSilence,
  readFloatWav,
  writeFloatWav,
} = require('./audio-trim');
const { readMp3Gapless, scaleGapless, safeStripGaplessPadding } = require('./mp3-gapless');

function ffmpegPath() {
  try {
    let bin = require('ffmpeg-static');
    if (!bin) return null;
    // Packaged Electron: require() points inside app.asar; spawn() needs app.asar.unpacked.
    if (bin.includes(`${path.sep}app.asar${path.sep}`)) {
      const unpacked = bin.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
      if (fs.existsSync(unpacked)) bin = unpacked;
    }
    return fs.existsSync(bin) ? bin : null;
  } catch (_) {
    return null;
  }
}

/** Decode MP3 (or other ffmpeg-readable audio) to 32-bit float WAV. */
function decodeToFloatWav(srcPath, destPath) {
  const bin = ffmpegPath();
  if (!bin) throw new Error('MP3 support requires ffmpeg — run npm install in the v2 folder');
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, [
      '-hide_banner', '-loglevel', 'error',
      '-i', srcPath,
      '-vn',
      '-c:a', 'pcm_f32le',
      '-sample_fmt', 'flt',
      '-f', 'wav',
      '-y', destPath,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const err = [];
    proc.stderr.on('data', (c) => err.push(c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0 && fs.existsSync(destPath)) resolve(destPath);
      else reject(new Error(Buffer.concat(err).toString('utf8').split('\n').filter(Boolean).pop() || `ffmpeg exited ${code}`));
    });
  });
}

/** Probe duration via ffmpeg (MP3) or WAV header. */
function probeDuration(srcPath) {
  const ext = path.extname(srcPath).toLowerCase();
  if (ext === '.wav') {
    try {
      const { readWavInfo } = require('./files');
      return Promise.resolve(readWavInfo(srcPath).lengthSeconds);
    } catch (_) { return Promise.resolve(0); }
  }
  const bin = ffmpegPath();
  if (!bin) return Promise.resolve(0);
  return new Promise((resolve) => {
    const proc = spawn(bin, ['-hide_banner', '-i', srcPath, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const err = [];
    proc.stderr.on('data', (c) => err.push(c));
    proc.on('close', () => {
      const m = Buffer.concat(err).toString('utf8').match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      if (!m) { resolve(0); return; }
      resolve(parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]));
    });
    proc.on('error', () => resolve(0));
  });
}

/**
 * Decode → gapless strip → transient trim → bar snap at BPM → staged WAV.
 */
async function prepareLoopSource(srcPath, destPath, { bpm, trimEdges = true } = {}) {
  if (!bpm || bpm <= 0) throw new Error('BPM required to prepare loop');
  const ext = path.extname(srcPath).toLowerCase();
  const tmpDecoded = `${destPath}.decode.wav`;
  const gaplessMeta = ext === '.mp3' ? readMp3Gapless(srcPath) : null;
  try {
    if (ext === '.mp3') {
      await decodeToFloatWav(srcPath, tmpDecoded);
    } else if (ext === '.wav') {
      fs.copyFileSync(srcPath, tmpDecoded);
    } else {
      throw new Error('Unsupported format — use WAV or MP3');
    }

    let { samples, channels, sampleRate } = readFloatWav(tmpDecoded);
    let gaplessStrip = { strippedStart: 0, strippedEnd: 0 };

    if (gaplessMeta) {
      const scaled = scaleGapless(gaplessMeta, sampleRate);
      const stripped = safeStripGaplessPadding(samples, channels, sampleRate, scaled);
      samples = stripped.samples;
      gaplessStrip = {
        strippedStart: stripped.strippedStart,
        strippedEnd: stripped.strippedEnd,
        source: scaled.source,
        delaySamples: scaled.delaySamples,
        paddingSamples: scaled.paddingSamples,
      };
    }

    let outSamples = samples;
    let trim = { trimmed: false, removedStartSec: 0, removedEndSec: 0 };

    if (trimEdges) {
      const lead = trimLeadingDigitalSilence(samples, channels, sampleRate, {
        maxTrimMs: 80,
      });
      const leadSamples = lead.samples;
      const t = trimByTransients(leadSamples, channels, sampleRate, {
        trimStart: false,
        maxEndTrimSec: 0.5,
      });
      outSamples = t.samples;
      trim = {
        trimmed: !!(lead.trimmed || t.trimmed),
        removedStartSec: (lead.removedStartSec || 0) + (t.removedStartSec || 0),
        removedEndSec: t.removedEndSec || 0,
        trimStartFrame: t.trimStartFrame,
        trimEndFrame: t.trimEndFrame,
        endTrimDeferredToBars: !!t.endTrimDeferredToBars,
        mode: t.mode || 'transient',
      };
    }

    writeFloatWav(destPath, outSamples, channels, sampleRate);
    const lengthSeconds = outSamples.length / channels / sampleRate;
    return {
      lengthSeconds,
      sampleRate,
      channels,
      convertedFromMp3: ext === '.mp3',
      sourceExt: ext,
      gapless: gaplessStrip.strippedStart || gaplessStrip.strippedEnd ? gaplessStrip : null,
      ...trim,
    };
  } finally {
    try { fs.unlinkSync(tmpDecoded); } catch (_) { /* ignore */ }
  }
}

module.exports = {
  prepareLoopSource,
  decodeToFloatWav,
  probeDuration,
  ffmpegPath,
};
