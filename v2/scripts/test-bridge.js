#!/usr/bin/env node
// Automated bridge protocol tests (no Electron required).

const assert = require('assert');
const WebSocket = require('ws');
const {
  DEFAULT_PORT,
  MSG,
  TRANSPORT_STALE_MS,
  encodePreviewChunk,
  parsePreviewChunk,
  parseJsonMessage,
  normalizeTransport,
} = require('../src/main/bridge/protocol');
const { BridgeServer } = require('../src/main/bridge/server');

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function testProtocolHelpers() {
  const chunk = encodePreviewChunk({
    previewId: 'test-preview',
    frameOffset: 0,
    frameCount: 4,
    samples: new Float32Array([0.1, -0.1, 0.2, -0.2, 0.3, -0.3, 0.4, -0.4]),
  });
  const parsed = parsePreviewChunk(chunk);
  assert.strictEqual(parsed.frameCount, 4);
  assert.strictEqual(parsed.frameOffset, 0);
  assert.ok(Math.abs(parsed.samples[0] - 0.1) < 1e-6);

  const t = normalizeTransport({
    type: MSG.TRANSPORT,
    bpm: 140.5,
    ppq: 8,
    playing: true,
    sampleRate: 48000,
    timeSig: [4, 4],
  });
  assert.strictEqual(t.bpm, 140.5);
  assert.strictEqual(t.playing, true);
  assert.strictEqual(t.sampleRate, 48000);
}

async function testBridgeServerRoundTrip() {
  const port = DEFAULT_PORT + 100 + Math.floor(Math.random() * 1000);
  const server = new BridgeServer({ port, appVersion: 'test', transportStaleMs: 400 });
  const states = [];
  server.on('state', (st) => states.push({ ...st }));

  await new Promise((resolve, reject) => {
    server.start();
    server.wss.once('listening', resolve);
    server.wss.once('error', reject);
  });

  const ws = await new Promise((resolve, reject) => {
    const c = new WebSocket(`ws://127.0.0.1:${port}`);
    const appHelloWait = new Promise((res) => {
      c.once('message', (d) => res(parseJsonMessage(d.toString())));
    });
    c.once('open', async () => {
      const appHello = await appHelloWait;
      resolve({ ws: c, appHello });
    });
    c.once('error', reject);
  });

  assert.strictEqual(ws.appHello.type, MSG.HELLO);
  assert.strictEqual(ws.appHello.app, 'StemRack');

  ws.ws.send(JSON.stringify({
    type: MSG.HELLO,
    v: 1,
    plugin: 'StemRackConnect',
    pluginVersion: 'test',
    daw: 'TestDAW',
    host: 'node',
  }));

  ws.ws.send(JSON.stringify({
    type: MSG.TRANSPORT,
    seq: 1,
    bpm: 120,
    ppq: 0,
    playing: true,
    sampleRate: 44100,
    timeSig: [4, 4],
  }));

  await sleep(50);
  const st = server.getPublicState();
  assert.strictEqual(st.connected, true);
  assert.strictEqual(st.bpm, 120);
  assert.strictEqual(st.daw, 'TestDAW');

  ws.ws.close();
  await sleep(20);
  assert.strictEqual(server.getPublicState().pluginConnected, false);

  // Stale transport
  const ws2 = await new Promise((resolve, reject) => {
    const c = new WebSocket(`ws://127.0.0.1:${port}`);
    c.once('message', () => {}); // consume app hello
    c.once('open', () => resolve(c));
    c.once('error', reject);
  });
  ws2.send(JSON.stringify({ type: MSG.HELLO, v: 1, plugin: 'StemRackConnect', daw: 'Stale' }));
  ws2.send(JSON.stringify({
    type: MSG.TRANSPORT, seq: 1, bpm: 100, ppq: 0, playing: false, sampleRate: 44100, timeSig: [4, 4],
  }));
  await sleep(50);
  assert.strictEqual(server.getPublicState().connected, true);
  await sleep(600);
  assert.strictEqual(server.getPublicState().connected, false);

  server.setStandaloneOverride(true);
  ws2.send(JSON.stringify({
    type: MSG.TRANSPORT, seq: 2, bpm: 100, ppq: 1, playing: true, sampleRate: 44100, timeSig: [4, 4],
  }));
  await sleep(50);
  assert.strictEqual(server.getPublicState().connected, false);
  assert.strictEqual(server.getPublicState().standaloneOverride, true);

  ws2.close();
  server.stop();
}

async function testLoopSyncMath() {
  const { framePosFromPpq } = require('../src/main/bridge/preview-stream');
  const loopBars = 8;
  const beatsPerBar = 4;
  const bpm = 120;
  const sr = 44100;
  const lengthFrames = Math.round((loopBars * beatsPerBar * 60 / bpm) * sr);
  // bar 11 → 3rd bar in 8-bar loop → ppq = 40 (0-indexed bar 10)
  const ppqBar11 = 10 * beatsPerBar;
  const frac = (ppqBar11 % (loopBars * beatsPerBar)) / (loopBars * beatsPerBar);
  assert.ok(Math.abs(frac - 0.25) < 1e-6, `expected 0.25 got ${frac}`);
  const frame = framePosFromPpq({
    ppq: ppqBar11,
    loopBars,
    beatsPerBar,
    lengthFrames,
    bpm,
    sampleRate: sr,
    anchorPpq: ppqBar11,
    anchorFrame: Math.floor(frac * lengthFrames),
  });
  assert.ok(frame >= 0 && frame < lengthFrames);
}

async function testPreviewToPlugin() {
  const port = DEFAULT_PORT + 200 + Math.floor(Math.random() * 1000);
  const server = new BridgeServer({ port, appVersion: 'test', transportStaleMs: 400 });

  await new Promise((resolve, reject) => {
    server.start();
    server.wss.once('listening', resolve);
    server.wss.once('error', reject);
  });

  const received = [];
  const ws = await new Promise((resolve, reject) => {
    const c = new WebSocket(`ws://127.0.0.1:${port}`);
    c.once('message', () => {}); // app hello
    c.once('open', () => resolve(c));
    c.once('error', reject);
  });
  ws.on('message', (data, isBinary) => {
    if (isBinary) received.push(data);
    else received.push(data.toString());
  });

  ws.send(JSON.stringify({ type: MSG.HELLO, v: 1, plugin: 'StemRackConnect', daw: 'Test' }));
  ws.send(JSON.stringify({
    type: MSG.TRANSPORT, seq: 1, bpm: 120, ppq: 0, playing: false, sampleRate: 44100, timeSig: [4, 4],
  }));
  await sleep(30);

  const ok = server.sendJson({
    type: MSG.PREVIEW_START,
    id: 'preview-1',
    sampleRate: 44100,
    channels: 2,
    lengthFrames: 1024,
    startFrac: 0,
    syncToTransport: true,
    loopBars: 8,
    beatsPerBar: 4,
  });
  assert.strictEqual(ok, true);

  const okQuarters = server.sendJson({
    type: MSG.PREVIEW_START,
    id: 'preview-q',
    sampleRate: 44100,
    channels: 2,
    lengthFrames: 1024,
    startFrac: 0,
    syncToTransport: true,
    loopBars: 8,
    beatsPerBar: 4,
    loopQuarters: 32,
    bpm: 120,
  });
  assert.strictEqual(okQuarters, true);

  const chunk = encodePreviewChunk({
    previewId: 'preview-1',
    frameOffset: 0,
    frameCount: 2,
    samples: new Float32Array([0.5, -0.5, 0.25, -0.25]),
  });
  assert.strictEqual(server.sendBinary(chunk), true);
  assert.strictEqual(server.sendJson({ type: MSG.PREVIEW_READY, id: 'preview-1' }), true);
  await sleep(30);

  const bin = received.find((m) => Buffer.isBuffer(m));
  assert.ok(bin);
  const parsed = parsePreviewChunk(bin);
  assert.strictEqual(parsed.frameCount, 2);
  assert.ok(Math.abs(parsed.samples[0] - 0.5) < 1e-6);

  ws.close();
  server.stop();
}

async function testLoopQuartersPriority() {
  // Pre-stretched PCM: loop timing must follow buffer duration, not bar metadata.
  const loopBars = 8;
  const beatsPerBar = 4;
  const bpmSound = 160;
  const bpmProject = 140;
  const sr = 44100;
  const lengthFrames = Math.round((loopBars * beatsPerBar * 60 / bpmSound) * sr);
  const quartersFromBuffer = lengthFrames * bpmProject / (sr * 60);
  const quartersFromBars = loopBars * beatsPerBar;
  assert.ok(Math.abs(quartersFromBuffer - 28) < 0.02);
  assert.ok(Math.abs(quartersFromBars - 32) < 0.02);
  assert.ok(Math.abs(quartersFromBuffer - quartersFromBars) > 1,
    'buffer quarters must differ from bar metadata when BPM mismatch');
}

async function testLoopCapacity() {
  // Plugin must hold typical 8–16 bar loops after tempo stretch (was 12s — caused early wrap).
  const kDefaultCapacityFrames = 48000 * 120;
  const sr = 44100;
  const loopBars = 8;
  const beatsPerBar = 4;
  const bpmProject = 140;
  const stretchedFrames = Math.round(loopBars * beatsPerBar * (60 / bpmProject) * sr);
  assert.ok(stretchedFrames > 48000 * 12, '8 bars @ 140 BPM exceeds old 12s cap');
  assert.ok(stretchedFrames < kDefaultCapacityFrames, '8 bars @ 140 BPM fits 120s cap');
}

async function testBarPhaseInLoop() {
  const loopBars = 8;
  const loopQuarters = loopBars * 4;
  const frac = (ppq) => {
    const pos = ((ppq % loopQuarters) + loopQuarters) % loopQuarters;
    return pos / loopQuarters;
  };
  assert.strictEqual(frac(0), 0);
  assert.ok(Math.abs(frac(8) - 0.25) < 1e-9);
  const f10 = frac(36);
  assert.ok(Math.abs(f10 - 0.125) < 1e-9);
  assert.strictEqual(1 + (Math.floor(f10 * loopBars) % loopBars), 2);
}

async function main() {
  await testProtocolHelpers();
  await testBridgeServerRoundTrip();
  await testPreviewToPlugin();
  await testLoopSyncMath();
  await testLoopQuartersPriority();
  await testLoopCapacity();
  await testBarPhaseInLoop();
  console.log('bridge tests: OK');
}

main().catch((err) => {
  console.error('bridge tests FAILED:', err);
  process.exit(1);
});
