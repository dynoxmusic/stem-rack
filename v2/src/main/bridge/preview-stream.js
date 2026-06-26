// Uploads full preview loops to the plugin (Splice-style host-clock playback).
// The plugin holds the buffer and reads position from the DAW playhead each audio block.

const { encodePreviewChunk, MSG } = require('./protocol');

const CHUNK_FRAMES = 2048;
const LOOP_XFADE_FRAMES = 256;
const GAIN = 0.9;

function samplesPerQuarter(bpm, sampleRate) {
  const rate = Number(bpm) || 120;
  const sr = Number(sampleRate) || 44100;
  return sr * 60 / rate;
}

function equalPowerCrossfade(t, aL, aR, bL, bR) {
  const x = Math.max(0, Math.min(1, t));
  const wa = Math.cos(x * Math.PI * 0.5);
  const wb = Math.sin(x * Math.PI * 0.5);
  return [aL * wa + bL * wb, aR * wa + bR * wb];
}

/** Bake loop-seam crossfade into upload buffer (plugin also crossfades at read). */
function sampleAt(pcm, lengthFrames, globalFrame) {
  const wrapped = ((globalFrame % lengthFrames) + lengthFrames) % lengthFrames;
  let L = pcm[wrapped * 2];
  let R = pcm[wrapped * 2 + 1];

  const x = LOOP_XFADE_FRAMES;
  if (x > 0 && lengthFrames > x * 2 && wrapped >= lengthFrames - x) {
    const t = (wrapped - (lengthFrames - x)) / x;
    const head = wrapped - (lengthFrames - x);
    const hL = pcm[head * 2];
    const hR = pcm[head * 2 + 1];
    [L, R] = equalPowerCrossfade(t, L, R, hL, hR);
  }
  return [L * GAIN, R * GAIN];
}

function buildUploadPcm(pcm, lengthFrames) {
  const out = new Float32Array(lengthFrames * 2);
  for (let i = 0; i < lengthFrames; i++) {
    const [L, R] = sampleAt(pcm, lengthFrames, i);
    out[i * 2] = L;
    out[i * 2 + 1] = R;
  }
  return out;
}

/** Used for tests + one-shot alignment at preview start. */
function framePosFromPpq({
  ppq, loopBars, beatsPerBar, lengthFrames, bpm, sampleRate, anchorPpq, anchorFrame,
}) {
  const loopQuarters = loopBars * beatsPerBar;
  if (loopQuarters <= 0 || lengthFrames <= 0) return 0;
  const delta = Number(ppq) - Number(anchorPpq);
  const samples = delta * samplesPerQuarter(bpm, sampleRate);
  let frame = Math.floor(Number(anchorFrame) + samples);
  frame %= lengthFrames;
  if (frame < 0) frame += lengthFrames;
  return frame;
}

class PreviewStream {
  constructor(sendJson, sendBinary) {
    this.sendJson = sendJson;
    this.sendBinary = sendBinary;
    this.session = null;
    this.transport = null;
  }

  _abortSession() {
    if (!this.session) return;
    this.sendJson({ type: MSG.PREVIEW_STOP, id: this.session.id });
    this.session = null;
  }

  stop(id) {
    if (!this.session) return;
    if (id && this.session.id !== id) return;
    this.sendJson({ type: MSG.PREVIEW_STOP, id: this.session.id });
    this.session = null;
  }

  updateTransport(st) {
    if (!st) return;
    this.transport = {
      ppq: st.ppq,
      playing: !!st.playing,
      bpm: st.bpm,
      sampleRate: st.sampleRate,
      timeInSamples: st.timeInSamples,
      at: Date.now(),
    };
  }

  start(payload) {
    this._abortSession();
    if (!payload?.id || !payload?.pcm) return { ok: false };

    const id = String(payload.id);
    const sampleRate = Number(payload.sampleRate) || 44100;
    const pcmRaw = new Float32Array(payload.pcm);
    const lengthFrames = Number(payload.lengthFrames) || Math.floor(pcmRaw.length / 2);
    if (lengthFrames <= 0 || pcmRaw.length < lengthFrames * 2) return { ok: false };

    const startFrac = Number(payload.startFrac) || 0;
    const syncToTransport = payload.syncToTransport === true;
    const loopBars = Number(payload.loopBars) || 0;
    const beatsPerBar = Number(payload.beatsPerBar) || 4;
    const bpm = Number(payload.bpm) || 120;
    const loopQuarters = Number(payload.loopQuarters) > 0
      ? Number(payload.loopQuarters)
      : (lengthFrames * bpm / (sampleRate * 60));

    const ok = this.sendJson({
      type: MSG.PREVIEW_START,
      id,
      sampleRate,
      channels: 2,
      lengthFrames,
      startFrac,
      syncToTransport,
      loopBars,
      beatsPerBar,
      loopQuarters,
      bpm,
    });
    if (!ok) return { ok: false };

    for (let off = 0; off < lengthFrames; off += CHUNK_FRAMES) {
      const frames = Math.min(CHUNK_FRAMES, lengthFrames - off);
      const slice = pcmRaw.subarray(off * 2, (off + frames) * 2);
      const buf = encodePreviewChunk({
        previewId: id,
        frameOffset: off,
        frameCount: frames,
        samples: slice,
      });
      if (!this.sendBinary(buf)) return { ok: false };
    }

    if (!this.sendJson({ type: MSG.PREVIEW_READY, id })) return { ok: false };

    this.session = { id, lengthFrames, startFrac, syncToTransport };
    return { ok: true };
  }
}

module.exports = {
  PreviewStream,
  CHUNK_FRAMES,
  framePosFromPpq,
  samplesPerQuarter,
  sampleAt,
  buildUploadPcm,
  LOOP_XFADE_FRAMES,
};
