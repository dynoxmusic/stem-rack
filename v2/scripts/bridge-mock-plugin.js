#!/usr/bin/env node
// Mock DAW bridge plugin — connects to the bridge server like the real VST would.

const WebSocket = require('ws');
const {
  DEFAULT_PORT,
  MSG,
  parseJsonMessage,
} = require('../src/main/bridge/protocol');

const port = Number(process.env.BRIDGE_PORT) || DEFAULT_PORT;
const bpmStart = Number(process.env.BRIDGE_BPM) || 128;
const daw = process.env.BRIDGE_DAW || 'FL Studio (mock)';

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let seq = 0;
let ppq = 0;
let bpm = bpmStart;
let playing = true;
let tick = null;

ws.on('open', () => {
  console.log(`[mock-plugin] connected to ws://127.0.0.1:${port}`);
  ws.send(JSON.stringify({
    type: MSG.HELLO,
    v: 1,
    plugin: 'StemRackConnect',
    pluginVersion: '0.1.0-mock',
    daw,
    host: process.platform,
  }));
  tick = setInterval(() => {
    if (!playing) return;
    ppq += (bpm / 60) * (1 / 30) * 4;
    ws.send(JSON.stringify({
      type: MSG.TRANSPORT,
      seq: ++seq,
      bpm,
      ppq,
      playing,
      recording: false,
      sampleRate: 44100,
      timeSig: [4, 4],
    }));
  }, 1000 / 30);
});

ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const msg = parseJsonMessage(data.toString());
  if (!msg) return;
  if (msg.type === MSG.HELLO) {
    console.log('[mock-plugin] app hello:', msg.app, msg.appVersion);
  }
});

ws.on('close', () => {
  if (tick) clearInterval(tick);
  console.log('[mock-plugin] disconnected');
  process.exit(0);
});

ws.on('error', (err) => {
  console.error('[mock-plugin] error:', err.message);
  console.error('Start Stem Rack first (npm start) so the bridge server is listening.');
  process.exit(1);
});

process.on('SIGINT', () => {
  playing = false;
  ws.close();
});

// Ramp BPM after 5s to test live tempo updates
setTimeout(() => {
  bpm = bpmStart + 12;
  console.log(`[mock-plugin] tempo change → ${bpm} BPM`);
}, 5000);
