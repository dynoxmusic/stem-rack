// Peak-relative edge trim (FL-style): remove sub-threshold lead/trail silence and MP3 padding.

const fs = require('fs');

const IEEE_FLOAT = 3;
const WAVE_EXTENSIBLE = 0xfffe;
const PCM = 1;

function isFloat32Wav(audioFormat, fmtStart, buf, bitsPerSample) {
  if (bitsPerSample !== 32) return false;
  if (audioFormat === IEEE_FLOAT) return true;
  if (audioFormat === WAVE_EXTENSIBLE && fmtStart + 28 <= buf.length) {
    return buf.readUInt32LE(fmtStart + 24) === IEEE_FLOAT;
  }
  return false;
}

function isPcmWav(audioFormat, fmtStart, buf, bitsPerSample) {
  if (audioFormat === PCM) return bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32;
  if (audioFormat === WAVE_EXTENSIBLE && fmtStart + 28 <= buf.length) {
    const sub = buf.readUInt32LE(fmtStart + 24);
    return sub === PCM && (bitsPerSample === 16 || bitsPerSample === 24);
  }
  return false;
}

/**
 * FL-style edge trim: RMS envelope, peak-relative threshold (~−54 dB), sustained
 * detection, zero-cross refinement. Optional DC offset removal.
 */
function trimFloat32Interleaved(samples, channels, sampleRate, options = {}) {
  if (!samples?.length || !channels || !sampleRate) {
    return { samples, trimStartFrame: 0, trimEndFrame: 0, trimmed: false };
  }

  let work = samples;
  if (options.removeDc !== false) {
    work = removeDcOffset(samples, channels);
  }

  const frames = Math.floor(work.length / channels);
  if (frames < 2) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false };
  }

  const thresholdDb = options.thresholdDb ?? -54;
  const absFloor = options.absFloor ?? 8e-6;
  const winMs = options.winMs ?? 4;
  const sustainMs = options.sustainMs ?? 8;
  const zcMs = options.zcMs ?? 6;
  const minKeepMs = options.minKeepMs ?? 50;

  const winFrames = Math.max(1, Math.round((winMs / 1000) * sampleRate));
  const sustainFrames = Math.max(1, Math.round((sustainMs / 1000) * sampleRate));
  const zcRange = Math.max(1, Math.round((zcMs / 1000) * sampleRate));
  const minKeep = Math.max(1, Math.round((minKeepMs / 1000) * sampleRate));

  const rms = buildRmsEnvelope(work, channels, frames, winFrames);
  let peak = 0;
  for (let i = 0; i < rms.length; i++) if (rms[i] > peak) peak = rms[i];

  if (peak < absFloor) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false, peak };
  }

  const thresh = Math.max(peak * Math.pow(10, thresholdDb / 20), absFloor);

  const rmsAt = (f) => rms[Math.min(rms.length - 1, Math.floor(f / winFrames))];

  const sustainedAboveFromStart = () => {
    let run = 0;
    for (let f = 0; f < frames; f++) {
      if (rmsAt(f) >= thresh) {
        run += 1;
        if (run >= sustainFrames) return Math.max(0, f - sustainFrames + 1);
      } else {
        run = 0;
      }
    }
    return 0;
  };

  const sustainedAboveFromEnd = () => {
    let run = 0;
    for (let f = frames - 1; f >= 0; f--) {
      if (rmsAt(f) >= thresh) {
        run += 1;
        if (run >= sustainFrames) return Math.min(frames, f + sustainFrames);
      } else {
        run = 0;
      }
    }
    return frames;
  };

  let start = sustainedAboveFromStart();
  let end = sustainedAboveFromEnd();

  start = refineZeroCrossing(work, channels, start, zcRange, 'backward');
  end = refineZeroCrossing(work, channels, end, zcRange, 'forward');

  if (end - start < minKeep) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false, peak, threshold: thresh };
  }

  if (start === 0 && end === frames) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false, peak, threshold: thresh };
  }

  const outLen = (end - start) * channels;
  const out = new Float32Array(outLen);
  out.set(work.subarray(start * channels, end * channels));
  return {
    samples: out,
    trimStartFrame: start,
    trimEndFrame: end,
    trimmed: true,
    peak,
    threshold: thresh,
    removedStartSec: start / sampleRate,
    removedEndSec: (frames - end) / sampleRate,
  };
}

/**
 * Remove only true digital silence at the file start — not quiet musical content.
 * Peak-independent absolute RMS floor, capped so we never eat a performance intro.
 */
function trimLeadingDigitalSilence(samples, channels, sampleRate, options = {}) {
  if (!samples?.length || !channels || !sampleRate) {
    return { samples, trimStartFrame: 0, trimmed: false, removedStartSec: 0 };
  }

  const work = options.removeDc !== false ? removeDcOffset(samples, channels) : samples;
  const frames = Math.floor(work.length / channels);
  if (frames < 2) {
    return { samples: work, trimStartFrame: 0, trimmed: false, removedStartSec: 0 };
  }

  const absFloor = options.absFloor ?? 3e-5;
  const winMs = options.winMs ?? 4;
  const sustainMs = options.sustainMs ?? 5;
  const maxTrimMs = options.maxTrimMs ?? 80;
  const zcMs = options.zcMs ?? 6;

  const winFrames = Math.max(1, Math.round((winMs / 1000) * sampleRate));
  const sustainFrames = Math.max(1, Math.round((sustainMs / 1000) * sampleRate));
  const maxTrimFrames = Math.max(0, Math.round((maxTrimMs / 1000) * sampleRate));
  const zcRange = Math.max(1, Math.round((zcMs / 1000) * sampleRate));
  const searchEnd = Math.min(frames, maxTrimFrames + sustainFrames);

  const rms = buildRmsEnvelope(work, channels, frames, winFrames);
  const rmsAt = (f) => rms[Math.min(rms.length - 1, Math.floor(f / winFrames))];

  if (rmsAt(0) >= absFloor) {
    return { samples: work, trimStartFrame: 0, trimmed: false, removedStartSec: 0 };
  }

  let start = 0;
  let run = 0;
  for (let f = 0; f < searchEnd; f++) {
    if (rmsAt(f) >= absFloor) {
      run += 1;
      if (run >= sustainFrames) {
        start = Math.max(0, f - sustainFrames + 1);
        break;
      }
    } else {
      run = 0;
    }
  }

  if (start <= 0) {
    return { samples: work, trimStartFrame: 0, trimmed: false, removedStartSec: 0 };
  }

  start = Math.min(start, maxTrimFrames);
  start = refineZeroCrossing(work, channels, start, zcRange, 'backward');

  const out = new Float32Array((frames - start) * channels);
  out.set(work.subarray(start * channels));
  return {
    samples: out,
    trimStartFrame: start,
    trimmed: true,
    removedStartSec: start / sampleRate,
    mode: 'digital-silence',
  };
}

function removeDcOffset(samples, channels) {
  const frames = Math.floor(samples.length / channels);
  const out = new Float32Array(samples.length);
  for (let c = 0; c < channels; c++) {
    let sum = 0;
    for (let f = 0; f < frames; f++) sum += samples[f * channels + c];
    const mean = sum / frames;
    for (let f = 0; f < frames; f++) out[f * channels + c] = samples[f * channels + c] - mean;
  }
  return out;
}

function buildRmsEnvelope(samples, channels, frames, winFrames) {
  const buckets = Math.ceil(frames / winFrames);
  const rms = new Float32Array(buckets);
  for (let w = 0; w < buckets; w++) {
    const f0 = w * winFrames;
    const f1 = Math.min(frames, f0 + winFrames);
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
    rms[w] = n ? Math.sqrt(sum / n) : 0;
  }
  return rms;
}

/** Hop-sampled RMS + attack flux for onset detection. */
function buildTransientEnvelope(samples, channels, frames, sampleRate, hopMs = 1) {
  const hop = Math.max(1, Math.round((hopMs / 1000) * sampleRate));
  const winShort = Math.max(hop, Math.round(0.002 * sampleRate));
  const winLong = Math.max(winShort, Math.round(0.012 * sampleRate));
  const count = Math.max(1, Math.ceil(frames / hop));
  const rms = new Float32Array(count);
  const rmsShort = new Float32Array(count);
  const rmsLong = new Float32Array(count);
  const flux = new Float32Array(count);
  const attack = new Float32Array(count);

  const rmsInWindow = (f0, win) => {
    const f1 = Math.min(frames, f0 + win);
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
  };

  for (let i = 0; i < count; i++) {
    const f0 = i * hop;
    rms[i] = rmsInWindow(f0, winShort);
    rmsShort[i] = rms[i];
    rmsLong[i] = rmsInWindow(f0, winLong);
    flux[i] = i > 0 ? Math.max(0, rms[i] - rms[i - 1]) : 0;

    const f1 = Math.min(frames, f0 + winShort);
    let maxDeriv = 0;
    for (let f = Math.max(1, f0); f < f1; f++) {
      const base = f * channels;
      const prevBase = (f - 1) * channels;
      let prev = 0;
      let cur = 0;
      for (let c = 0; c < channels; c++) {
        prev += Math.abs(samples[prevBase + c]);
        cur += Math.abs(samples[base + c]);
      }
      prev /= channels;
      cur /= channels;
      maxDeriv = Math.max(maxDeriv, cur - prev);
    }
    attack[i] = Math.max(0, maxDeriv);
  }

  const novelty = new Float32Array(count);
  for (let i = 1; i < count; i++) {
    const bandRise = Math.max(0, rmsShort[i] - rmsLong[i]);
    novelty[i] = flux[i] + attack[i] + bandRise * 0.5;
  }

  return { rms, flux, attack, novelty, hop, winShort, winLong };
}

function estimateLeadNoiseFloor(rms, peak, absFloor, leadHops) {
  const end = Math.min(rms.length, Math.max(1, leadHops));
  let minRms = peak;
  let sum = 0;
  for (let i = 0; i < end; i++) {
    if (rms[i] < minRms) minRms = rms[i];
    sum += rms[i];
  }
  const mean = sum / end;
  const relFloor = peak * Math.pow(10, -72 / 20);
  return Math.max(absFloor, minRms * 2.5, mean * 0.55, relFloor);
}

function maxRmsInRange(rms, from, to) {
  let mx = 0;
  const lo = Math.max(0, from);
  const hi = Math.min(rms.length - 1, to);
  for (let i = lo; i <= hi; i++) if (rms[i] > mx) mx = rms[i];
  return mx;
}

/** First sustained frame above peak-relative threshold (RMS envelope). */
function findSustainedStartFrame(samples, channels, sampleRate, peak, options = {}) {
  const frames = Math.floor(samples.length / channels);
  const thresholdDb = options.thresholdDb ?? -50;
  const absFloor = options.absFloor ?? 8e-6;
  const winMs = options.winMs ?? 4;
  const sustainMs = options.sustainMs ?? 6;
  const winFrames = Math.max(1, Math.round((winMs / 1000) * sampleRate));
  const sustainFrames = Math.max(1, Math.round((sustainMs / 1000) * sampleRate));
  const rms = buildRmsEnvelope(samples, channels, frames, winFrames);
  const thresh = Math.max(peak * Math.pow(10, thresholdDb / 20), absFloor);
  const rmsAt = (f) => rms[Math.min(rms.length - 1, Math.floor(f / winFrames))];

  let run = 0;
  for (let f = 0; f < frames; f++) {
    if (rmsAt(f) >= thresh) {
      run += 1;
      if (run >= sustainFrames) return Math.max(0, f - sustainFrames + 1);
    } else {
      run = 0;
    }
  }
  return 0;
}

function findOnsetHop(rms, flux, attack, novelty, hop, sampleRate, peak, options = {}) {
  const absFloor = options.absFloor ?? 6e-6;
  const onsetDb = options.onsetDb ?? -48;
  const fluxRatio = options.fluxRatio ?? 0.01;
  const attackRatio = options.attackRatio ?? 0.012;
  const onsetSustainMs = options.onsetSustainMs ?? 4;
  const leadScanMs = options.leadScanMs ?? 300;

  const onsetThresh = Math.max(peak * Math.pow(10, onsetDb / 20), absFloor);
  const fluxThresh = peak * fluxRatio;
  const attackThresh = peak * attackRatio;
  const onsetSustainHops = Math.max(1, Math.round((onsetSustainMs / 1000) * sampleRate / hop));
  const leadHops = Math.min(rms.length, Math.max(8, Math.round((leadScanMs / 1000) * sampleRate / hop)));
  const noiseFloor = estimateLeadNoiseFloor(rms, peak, absFloor, leadHops);

  let searchFrom = 0;
  while (searchFrom < rms.length && rms[searchFrom] < noiseFloor * 1.35) searchFrom += 1;

  for (let i = Math.max(1, searchFrom); i < rms.length; i++) {
    if (rms[i] < noiseFloor * 1.8) continue;

    const prevMax = maxRmsInRange(rms, i - 4, i - 1);
    const riseRatio = rms[i] / Math.max(prevMax, noiseFloor, absFloor);
    const fluxHit = flux[i] >= fluxThresh || novelty[i] >= fluxThresh;
    const attackHit = attack[i] >= attackThresh;
    const energyHit = rms[i] >= onsetThresh;
    const riseHit = riseRatio >= 1.9 && rms[i] >= noiseFloor * 3;

    if (!energyHit && !riseHit) continue;
    if (!fluxHit && !attackHit && !riseHit) continue;

    let sustained = true;
    for (let j = i; j < i + onsetSustainHops && j < rms.length; j++) {
      if (rms[j] < noiseFloor * 1.6) { sustained = false; break; }
    }
    if (!sustained) continue;

    let onset = i;
    for (let j = i; j > Math.max(0, i - 16); j--) {
      if (rms[j] < noiseFloor * 1.25) {
        onset = Math.min(i, j + 1);
        break;
      }
      onset = j;
    }
    return onset;
  }

  return -1;
}

/**
 * Trim by detecting the first transient onset and last decay tail (FL-style).
 * Cuts empty lead/trail silence, then refines to zero crossings.
 * When maxEndTrimSec is set and the detected end cut exceeds it, the end is left
 * intact so a later bar snap (at BPM) can trim to the nearest bar instead.
 */
function trimByTransients(samples, channels, sampleRate, options = {}) {
  if (!samples?.length || !channels || !sampleRate) {
    return { samples, trimStartFrame: 0, trimEndFrame: 0, trimmed: false };
  }
  const work = options.removeDc !== false ? removeDcOffset(samples, channels) : samples;
  const frames = Math.floor(work.length / channels);
  if (frames < 2) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false };
  }

  const trimStart = options.trimStart !== false;
  const tailDb = options.tailDb ?? -54;
  const absFloor = options.absFloor ?? 6e-6;
  const tailSilenceMs = options.tailSilenceMs ?? 8;
  const zcMs = options.zcMs ?? 5;
  const minKeepMs = options.minKeepMs ?? 40;

  const { rms, flux, attack, novelty, hop } = buildTransientEnvelope(work, channels, frames, sampleRate);
  let peak = 0;
  for (let i = 0; i < rms.length; i++) if (rms[i] > peak) peak = rms[i];
  if (peak < absFloor) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false, peak };
  }

  const tailThresh = Math.max(peak * Math.pow(10, tailDb / 20), absFloor);
  const tailSilenceHops = Math.max(1, Math.round((tailSilenceMs / 1000) * sampleRate / hop));
  const zcRange = Math.max(1, Math.round((zcMs / 1000) * sampleRate));
  const minKeep = Math.max(1, Math.round((minKeepMs / 1000) * sampleRate));

  const onsetHop = trimStart ? findOnsetHop(rms, flux, attack, novelty, hop, sampleRate, peak, options) : -1;
  let start = trimStart
    ? (onsetHop >= 0 ? onsetHop * hop : findSustainedStartFrame(work, channels, sampleRate, peak, options))
    : 0;

  let endHop = rms.length;
  let lastAudibleHop = -1;
  for (let i = rms.length - 1; i >= 0; i--) {
    if (rms[i] >= tailThresh) {
      lastAudibleHop = i;
      break;
    }
  }
  if (lastAudibleHop >= 0) {
    endHop = lastAudibleHop + 1;
    let trailingSilent = 0;
    for (let i = lastAudibleHop + 1; i < rms.length; i++) {
      if (rms[i] < tailThresh) trailingSilent += 1;
      else break;
    }
    if (trailingSilent < tailSilenceHops && lastAudibleHop < rms.length - 1) {
      endHop = rms.length;
    }
  }

  let end = Math.min(frames, endHop * hop);

  const onsetFrame = trimStart && onsetHop >= 0 ? onsetHop * hop : start;
  if (trimStart) {
    start = refineZeroCrossing(work, channels, start, zcRange, 'backward');
    start = Math.max(start, Math.max(0, onsetFrame - zcRange));
  }
  end = refineZeroCrossing(work, channels, end, zcRange, 'forward');

  let endTrimDeferredToBars = false;
  const maxEndTrimSec = options.maxEndTrimSec;
  if (maxEndTrimSec != null && maxEndTrimSec > 0) {
    const wouldRemoveEndSec = (frames - end) / sampleRate;
    if (wouldRemoveEndSec > maxEndTrimSec) {
      end = frames;
      endTrimDeferredToBars = true;
    }
  }

  if (end - start < minKeep || (start === 0 && end === frames)) {
    return { samples: work, trimStartFrame: 0, trimEndFrame: frames, trimmed: false, peak };
  }

  const out = work.subarray(start * channels, end * channels);
  return {
    samples: out,
    trimStartFrame: start,
    trimEndFrame: end,
    trimmed: true,
    peak,
    removedStartSec: start / sampleRate,
    removedEndSec: (frames - end) / sampleRate,
    endTrimDeferredToBars,
    mode: 'transient',
  };
}

/**
 * Snap loop length to the nearest whole bar count at BPM.
 * Trims excess from the tail, sliding the cut to a quiet zero-crossing (FL-style).
 */
function snapFloatToBars(samples, channels, sampleRate, bpm, options = {}) {
  const frames = Math.floor(samples.length / channels);
  const barSec = 240 / bpm;
  const durationSec = frames / sampleRate;
  const exactBars = durationSec / barSec;
  const targetBars = Math.round(exactBars);
  const alignTol = options.alignTol ?? 0.008;
  const force = options.force === true;

  if (!force && (Math.abs(exactBars - targetBars) <= alignTol || targetBars < 1)) {
    return {
      samples,
      snapped: false,
      bars: targetBars,
      exactBars,
    };
  }

  const targetFrames = Math.round(targetBars * barSec * sampleRate);
  if (targetFrames >= frames) {
    return { samples, snapped: false, bars: targetBars, exactBars, tooShort: true };
  }

  const excess = frames - targetFrames;
  const search = Math.min(
    Math.round(barSec * sampleRate * 0.5),
    Math.max(Math.round(sampleRate * 0.02), excess + Math.round(sampleRate * 0.005)),
  );
  const ideal = targetFrames;
  const lo = Math.max(0, ideal - search);
  const hi = Math.min(frames, ideal + search);

  let bestFrame = ideal;
  let bestScore = Infinity;
  for (let cut = lo; cut <= hi; cut++) {
    const score = tailCutScore(samples, channels, cut, ideal, sampleRate);
    if (score < bestScore) {
      bestScore = score;
      bestFrame = cut;
    }
  }

  bestFrame = refineZeroCrossing(samples, channels, bestFrame, Math.round(sampleRate * 0.004), 'backward');
  bestFrame = Math.min(bestFrame, targetFrames);

  const out = samples.subarray(0, bestFrame * channels);
  return {
    samples: out,
    snapped: true,
    bars: targetBars,
    exactBars,
    trimmedFrames: frames - bestFrame,
    trimmedSec: (frames - bestFrame) / sampleRate,
  };
}

function tailCutScore(samples, channels, cut, targetFrame, sampleRate) {
  const frames = Math.floor(samples.length / channels);
  let energy = 0;
  const win = Math.min(96, Math.max(8, frames - cut));
  for (let f = cut; f < cut + win && f < frames; f++) {
    const base = f * channels;
    for (let c = 0; c < channels; c++) energy += Math.abs(samples[base + c]);
  }
  energy /= Math.max(1, win * channels);
  const dist = Math.abs(cut - targetFrame) / sampleRate;
  let zcBonus = 0;
  if (cut > 0) {
    const a = samples[(cut - 1) * channels];
    const b = samples[cut * channels];
    if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) zcBonus = -0.003;
  }
  return energy * 0.25 + dist * 2.5 + zcBonus;
}

function refineZeroCrossing(samples, channels, frame, range, direction) {
  const frames = Math.floor(samples.length / channels);
  const at = (f) => samples[Math.min(samples.length - 1, f * channels)];
  if (direction === 'backward') {
    const lo = Math.max(0, frame - range);
    for (let f = frame; f >= lo; f--) {
      if (f === 0) return 0;
      const a = at(f - 1);
      const b = at(f);
      if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) return f;
    }
    return frame;
  }
  const hi = Math.min(frames - 1, frame + range);
  for (let f = frame; f <= hi; f++) {
    if (f >= frames - 1) return frames;
    const a = at(f);
    const b = at(f + 1);
    if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) return f + 1;
  }
  return frame;
}

function readFloatWavBuffer(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let pos = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let fmtStart = 0;
  let dataOffset = 0;
  let dataSize = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const chunkStart = pos + 8;
    if (id === 'fmt ') {
      fmtStart = chunkStart;
      audioFormat = buf.readUInt16LE(chunkStart);
      channels = buf.readUInt16LE(chunkStart + 2);
      sampleRate = buf.readUInt32LE(chunkStart + 4);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (id === 'data') {
      dataOffset = chunkStart;
      dataSize = size;
    }
    pos = chunkStart + size + (size % 2);
  }
  if (!dataSize || !channels || !sampleRate) {
    throw new Error('Invalid WAV — missing fmt or data chunk');
  }

  const bytesPerSample = bitsPerSample / 8;
  const bytesPerFrame = channels * bytesPerSample;
  const frameCount = Math.floor(dataSize / bytesPerFrame);
  const samples = new Float32Array(frameCount * channels);

  if (isFloat32Wav(audioFormat, fmtStart, buf, bitsPerSample)) {
    for (let f = 0; f < frameCount; f++) {
      for (let c = 0; c < channels; c++) {
        samples[f * channels + c] = buf.readFloatLE(dataOffset + (f * channels + c) * 4);
      }
    }
    return { samples, channels, sampleRate, frameCount };
  }

  if (isPcmWav(audioFormat, fmtStart, buf, bitsPerSample)) {
    for (let f = 0; f < frameCount; f++) {
      for (let c = 0; c < channels; c++) {
        const off = dataOffset + (f * channels + c) * bytesPerSample;
        let v = 0;
        if (bitsPerSample === 16) v = buf.readInt16LE(off) / 32768;
        else if (bitsPerSample === 24) {
          const b0 = buf[off];
          const b1 = buf[off + 1];
          const b2 = buf[off + 2];
          let n = (b2 << 16) | (b1 << 8) | b0;
          if (n & 0x800000) n |= ~0xffffff;
          v = n / 8388608;
        }
        samples[f * channels + c] = v;
      }
    }
    return { samples, channels, sampleRate, frameCount };
  }

  throw new Error(`Unsupported WAV (${audioFormat} / ${bitsPerSample}-bit) — use PCM or 32-bit float`);
}

function readFloatWav(filePath) {
  return readFloatWavBuffer(fs.readFileSync(filePath));
}

function writeFloatWav(filePath, samples, channels, sampleRate) {
  const frameCount = Math.floor(samples.length / channels);
  const dataSize = frameCount * channels * 4;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(IEEE_FLOAT, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 4, 28);
  header.writeUInt16LE(channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  const pcm = Buffer.alloc(dataSize);
  for (let i = 0; i < samples.length; i++) pcm.writeFloatLE(samples[i], i * 4);
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
}

function startTrimSecForAlign(alignNudgeSec, barSec) {
  if (alignNudgeSec >= 0) return alignNudgeSec;
  return Math.ceil(-alignNudgeSec / barSec) * barSec + alignNudgeSec;
}

/**
 * Trim partial bars from the start/end so the loop is an exact bar count at BPM.
 * alignNudgeSec is the bar-grid offset from the BPM preview (nudge controls).
 */
function alignLoopToBarGrid(samples, channels, sampleRate, bpm, alignNudgeSec = 0, options = {}) {
  const barSec = 240 / bpm;
  const frames = Math.floor(samples.length / channels);
  if (frames < 2 || !barSec) {
    return { samples, trimmed: false, bars: 0, exactBars: 0 };
  }

  const durationSec = frames / sampleRate;
  const exactBars = durationSec / barSec;
  const startTrimSec = startTrimSecForAlign(Number(alignNudgeSec) || 0, barSec);
  let startFrame = Math.round(Math.max(0, startTrimSec) * sampleRate);
  startFrame = Math.min(startFrame, Math.max(0, frames - Math.round(barSec * sampleRate * 0.5)));
  startFrame = refineZeroCrossing(samples, channels, startFrame, Math.round(sampleRate * 0.004), 'forward');

  const remainingSec = (frames - startFrame) / sampleRate;
  const fullBars = Math.max(1, Math.ceil(remainingSec / barSec - 1e-9));
  let endFrame = startFrame + Math.round(fullBars * barSec * sampleRate);

  let out;
  let paddedEndSec = 0;
  if (endFrame > frames) {
    paddedEndSec = (endFrame - frames) / sampleRate;
    out = new Float32Array((endFrame - startFrame) * channels);
    out.set(samples.subarray(startFrame * channels, frames * channels));
  } else {
    endFrame = refineZeroCrossing(samples, channels, endFrame, Math.round(sampleRate * 0.004), 'backward');
    endFrame = Math.max(startFrame + 1, Math.min(endFrame, startFrame + Math.round(fullBars * barSec * sampleRate) + Math.round(sampleRate * 0.006)));
    out = samples.subarray(startFrame * channels, endFrame * channels);
  }

  const alignTol = options.alignTol ?? 0.008;
  const keptBars = out.length / channels / sampleRate / barSec;
  if (startFrame === 0 && paddedEndSec === 0 && endFrame === frames && Math.abs(exactBars - fullBars) <= alignTol && Math.abs(startTrimSec) < 0.001) {
    return { samples, trimmed: false, bars: fullBars, exactBars };
  }

  return {
    samples: out,
    trimmed: true,
    bars: fullBars,
    exactBars,
    removedStartSec: startFrame / sampleRate,
    removedEndSec: paddedEndSec > 0 ? 0 : (frames - endFrame) / sampleRate,
    paddedEndSec,
    previousAlignNudgeSec: alignNudgeSec,
  };
}

function snapWavToBars(filePath, bpm) {
  const { samples, channels, sampleRate } = readFloatWav(filePath);
  const snap = snapFloatToBars(samples, channels, sampleRate, bpm);
  if (!snap.snapped) {
    return {
      lengthSeconds: samples.length / channels / sampleRate,
      bars: snap.bars,
      snapped: false,
      exactBars: snap.exactBars,
    };
  }
  writeFloatWav(filePath, snap.samples, channels, sampleRate);
  const lengthSeconds = snap.samples.length / channels / sampleRate;
  return {
    lengthSeconds,
    bars: snap.bars,
    snapped: true,
    exactBars: snap.exactBars,
    trimmedSec: snap.trimmedSec,
  };
}

module.exports = {
  trimFloat32Interleaved,
  trimLeadingDigitalSilence,
  trimByTransients,
  alignLoopToBarGrid,
  readFloatWav,
  readFloatWavBuffer,
  writeFloatWav,
  snapFloatToBars,
  snapWavToBars,
};
