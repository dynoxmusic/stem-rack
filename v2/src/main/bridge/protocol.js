// Stem Rack bridge protocol v1 — shared constants + helpers.

const PROTOCOL_VERSION = 1;
const DEFAULT_PORT = 45892;
const TRANSPORT_STALE_MS = 2000;
const PREVIEW_MAGIC = 0x534B4352; // 'SRCK' little-endian

const MSG = {
  HELLO: 'hello',
  TRANSPORT: 'transport',
  PING: 'ping',
  PONG: 'pong',
  PREVIEW_START: 'preview_start',
  PREVIEW_READY: 'preview_ready',
  PREVIEW_STOP: 'preview_stop',
};

function parseJsonMessage(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const msg = JSON.parse(raw);
    if (!msg || typeof msg.type !== 'string') return null;
    return msg;
  } catch {
    return null;
  }
}

function normalizeHello(msg) {
  return {
    plugin: String(msg.plugin || 'Unknown'),
    pluginVersion: String(msg.pluginVersion || ''),
    daw: String(msg.daw || 'DAW'),
    host: String(msg.host || ''),
    v: Number(msg.v) || 1,
  };
}

function normalizeTransport(msg) {
  const bpm = Number(msg.bpm);
  const ppq = Number(msg.ppq);
  const sampleRate = Number(msg.sampleRate);
  const timeSig = Array.isArray(msg.timeSig) ? msg.timeSig : [4, 4];
  let timeInSamples = null;
  if (msg.timeInSamples != null) {
    const tis = Number(msg.timeInSamples);
    if (Number.isFinite(tis)) timeInSamples = Math.floor(tis);
  }
  return {
    seq: Number(msg.seq) || 0,
    bpm: Number.isFinite(bpm) && bpm > 0 ? bpm : null,
    ppq: Number.isFinite(ppq) ? ppq : null,
    playing: !!msg.playing,
    recording: !!msg.recording,
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 44100,
    timeInSamples,
    timeSig: [
      Math.max(1, parseInt(timeSig[0], 10) || 4),
      Math.max(1, parseInt(timeSig[1], 10) || 4),
    ],
    at: Date.now(),
  };
}

function encodePreviewChunk({ previewId, frameOffset, frameCount, samples }) {
  const channels = 2;
  const frames = Math.min(frameCount, Math.floor(samples.length / channels));
  const header = Buffer.alloc(16);
  header.writeUInt32LE(PREVIEW_MAGIC, 0);
  header.writeUInt32LE(hashPreviewId(previewId), 4);
  header.writeUInt32LE(frameOffset >>> 0, 8);
  header.writeUInt32LE(frames >>> 0, 12);
  const pcm = Buffer.alloc(frames * channels * 4);
  for (let i = 0; i < frames * channels; i++) {
    pcm.writeFloatLE(samples[i] || 0, i * 4);
  }
  return Buffer.concat([header, pcm]);
}

function parsePreviewChunk(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.readUInt32LE(0) !== PREVIEW_MAGIC) return null;
  const previewIdHash = buf.readUInt32LE(4);
  const frameOffset = buf.readUInt32LE(8);
  const frameCount = buf.readUInt32LE(12);
  const bytes = frameCount * 2 * 4;
  if (buf.length < 16 + bytes) return null;
  const samples = new Float32Array(frameCount * 2);
  for (let i = 0; i < frameCount * 2; i++) {
    samples[i] = buf.readFloatLE(16 + i * 4);
  }
  return { previewIdHash, frameOffset, frameCount, samples };
}

function hashPreviewId(id) {
  const s = String(id || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function appHello(appVersion) {
  return JSON.stringify({
    type: MSG.HELLO,
    v: PROTOCOL_VERSION,
    app: 'StemRack',
    appVersion: appVersion || '0.0.1',
  });
}

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_PORT,
  TRANSPORT_STALE_MS,
  PREVIEW_MAGIC,
  MSG,
  parseJsonMessage,
  normalizeHello,
  normalizeTransport,
  encodePreviewChunk,
  parsePreviewChunk,
  hashPreviewId,
  appHello,
};
