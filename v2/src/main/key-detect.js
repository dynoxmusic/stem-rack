// Per-sample key detection via Essentia.js KeyExtractor (MTG / UPF).
// AGPL-3.0 — same licensing consideration as other GPL tooling in this repo.
// Returns suggestions only — never auto-fills metadata.

const { readFloatWav, readFloatWavBuffer } = require('./audio-trim');

const KEY_ROOT = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3,
  E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8,
  A: 9, 'A#': 10, Bb: 10, B: 11,
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const PROFILES = ['edmm', 'edma', 'krumhansl', 'temperley', 'bgate'];

let engine = null;
let enginePromise = null;

function loadEngine() {
  if (engine) return Promise.resolve(engine);
  if (!enginePromise) {
    enginePromise = (async () => {
      const { Essentia, EssentiaWASM } = require('essentia.js');
      engine = new Essentia(EssentiaWASM);
      return engine;
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

function toMono(samples, channels) {
  if (channels === 1) return samples;
  const frames = Math.floor(samples.length / channels);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += samples[f * channels + c];
    out[f] = sum / channels;
  }
  return out;
}

/** Prefer the middle of the clip — loops often fade in/out at the edges. */
function analysisSegment(mono, sampleRate, maxSec = 48) {
  const maxSamples = Math.min(mono.length, Math.floor(maxSec * sampleRate));
  if (maxSamples < Math.floor(0.35 * sampleRate)) return mono;
  if (mono.length <= maxSamples) {
    const skip = Math.min(Math.floor(0.2 * sampleRate), Math.floor(mono.length * 0.08));
    return mono.subarray(skip, maxSamples);
  }
  const start = Math.floor((mono.length - maxSamples) / 2);
  return mono.subarray(start, start + maxSamples);
}

function keyLabel(root, qual) {
  if (root == null || qual == null) return null;
  const name = NOTE_NAMES[root] || '?';
  return qual === 'min' ? `${name}m` : name;
}

function relativeMajor(minorRoot) {
  return (minorRoot + 3) % 12;
}

function relativeMinor(majorRoot) {
  return (majorRoot + 9) % 12;
}

function toRelativePair(root, qual) {
  if (qual === 'min') {
    return { minorRoot: root, majorRoot: relativeMajor(root) };
  }
  return { minorRoot: relativeMinor(root), majorRoot: root };
}

function parseProfileResult(raw) {
  const root = KEY_ROOT[raw?.key];
  if (root === undefined) return null;
  const qual = raw.scale === 'minor' ? 'min' : 'maj';
  const strength = Number(raw.strength);
  if (!Number.isFinite(strength)) return null;
  return { root, qual, strength };
}

function runProfiles(ess, vector, sampleRate) {
  const results = [];
  for (const profile of PROFILES) {
    const raw = ess.KeyExtractor(
      vector,
      true,
      4096,
      4096,
      12,
      3500,
      60,
      25,
      0.2,
      profile,
      sampleRate,
    );
    const parsed = parseProfileResult(raw);
    if (parsed) results.push({ ...parsed, profile });
  }
  return results;
}

/** Collapse profile hits into relative major/minor odds for the best-matching pair. */
function buildSuggestion(profileResults) {
  if (!profileResults.length) return null;

  const pairs = new Map();
  for (const r of profileResults) {
    const { minorRoot, majorRoot } = toRelativePair(r.root, r.qual);
    if (!pairs.has(minorRoot)) {
      pairs.set(minorRoot, {
        minorRoot,
        majorRoot,
        minWeight: 0,
        majWeight: 0,
      });
    }
    const p = pairs.get(minorRoot);
    if (r.qual === 'min') p.minWeight += r.strength;
    else p.majWeight += r.strength;
  }

  let best = null;
  let bestTotal = 0;
  for (const p of pairs.values()) {
    const total = p.minWeight + p.majWeight;
    if (total > bestTotal) {
      bestTotal = total;
      best = p;
    }
  }
  if (!best || bestTotal <= 0) return null;

  const minorPct = Math.round((best.minWeight / bestTotal) * 100);
  const majorPct = 100 - minorPct;
  const avgStrength = bestTotal / profileResults.length;

  return {
    minorRoot: best.minorRoot,
    majorRoot: best.majorRoot,
    minorLabel: keyLabel(best.minorRoot, 'min'),
    majorLabel: keyLabel(best.majorRoot, 'maj'),
    minorPct,
    majorPct,
    strength: avgStrength,
  };
}

async function detectKeyFromSamples(samples, channels, sampleRate) {
  const ess = await loadEngine();
  const mono = analysisSegment(toMono(samples, channels), sampleRate);
  if (mono.length < Math.floor(0.25 * sampleRate)) {
    return { ok: true, suggestion: null, reason: 'too_short' };
  }

  const vector = ess.arrayToVector(mono);
  try {
    const profileResults = runProfiles(ess, vector, sampleRate);
    const suggestion = buildSuggestion(profileResults);
    if (!suggestion) {
      return { ok: true, suggestion: null, reason: 'no_result' };
    }
    return { ok: true, suggestion };
  } finally {
    if (vector && typeof vector.delete === 'function') vector.delete();
  }
}

async function detectKeyFromFile(filePath) {
  const { samples, channels, sampleRate } = readFloatWav(filePath);
  return detectKeyFromSamples(samples, channels, sampleRate);
}

async function detectKeyFromBuffer(arrayBuffer) {
  const buf = Buffer.isBuffer(arrayBuffer) ? arrayBuffer : Buffer.from(arrayBuffer);
  const { samples, channels, sampleRate } = readFloatWavBuffer(buf);
  return detectKeyFromSamples(samples, channels, sampleRate);
}

module.exports = {
  detectKeyFromFile,
  detectKeyFromBuffer,
  detectKeyFromSamples,
};
