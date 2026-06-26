// Offline stretch/pitch via Rubber Band R3, plus the SEAMLESS-LOOP assembly that was
// validated headlessly in the prototype (render 3 copies, keep the middle period, ~6ms
// equal-power crossfade at the seam). A one-pass render fades in/flushes out at its edges,
// so looping it dips to near-silence every cycle — the middle-period trick removes that.
//
// The heavy DSP runs in a child `node` process (render-worker.js) so it never blocks
// Electron's UI thread.

const { spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function resolvePackagedPath(p) {
  if (p.includes(`${path.sep}app.asar${path.sep}`)) {
    const unpacked = p.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return p;
}

const WORKER = resolvePackagedPath(path.join(__dirname, 'render-worker.js'));

function workerNodeBin() {
  if (process.env.RB_NODE) return process.env.RB_NODE;
  try {
    const { app } = require('electron');
    if (app?.isPackaged) return process.execPath;
  } catch (_) { /* not in Electron */ }
  return 'node';
}

function workerSpawnEnv() {
  const env = { ...process.env };
  if (workerNodeBin() === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

let stretchChain = Promise.resolve();
let activeChild = null;
let stretchEpoch = 0;
const STRETCH_TIMEOUT_MS = 120000;

function cancelStretchPipeline() {
  stretchEpoch++;
  if (activeChild) {
    try { activeChild.kill('SIGKILL'); } catch (_) { /* ignore */ }
    activeChild = null;
  }
  stretchChain = Promise.resolve();
}

function tmpFile(tag) {
  return path.join(os.tmpdir(), `rbjob-${process.pid}-${crypto.randomBytes(4).toString('hex')}-${tag}.bin`);
}

function writeJob(file, channels) {
  const ch = channels.length;
  const frames = ch > 0 ? channels[0].length : 0;
  const buf = Buffer.allocUnsafe(8 + ch * frames * 4);
  buf.writeUInt32LE(ch, 0);
  buf.writeUInt32LE(frames, 4);
  let off = 8;
  for (let c = 0; c < ch; c++) {
    const arr = channels[c];
    for (let i = 0; i < frames; i++) { buf.writeFloatLE(arr[i], off); off += 4; }
  }
  fs.writeFileSync(file, buf);
}

function readJob(file) {
  const buf = fs.readFileSync(file);
  const ch = buf.readUInt32LE(0);
  const frames = buf.readUInt32LE(4);
  const out = [];
  let off = 8;
  for (let c = 0; c < ch; c++) {
    const arr = new Float32Array(frames);
    for (let i = 0; i < frames; i++) { arr[i] = buf.readFloatLE(off); off += 4; }
    out.push(arr);
  }
  return out;
}

function renderViaWorkerInner(channels, sampleRate, timeRatio, pitchScale, formant, epoch) {
  return new Promise((resolve, reject) => {
    if (epoch !== stretchEpoch) return reject(new Error('stretch cancelled'));
    const inPath = tmpFile('in');
    const outPath = tmpFile('out');
    try { writeJob(inPath, channels); } catch (e) { return reject(e); }
    const args = [WORKER, inPath, outPath, String(sampleRate), String(timeRatio),
      String(pitchScale), formant ? '1' : '0'];
    const child = spawn(workerNodeBin(), args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: workerSpawnEnv(),
    });
    activeChild = child;
    const err = [];
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }, STRETCH_TIMEOUT_MS);
    child.stderr?.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      clearTimeout(timeout);
      if (activeChild === child) activeChild = null;
      cleanup();
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (activeChild === child) activeChild = null;
      if (epoch !== stretchEpoch) {
        cleanup();
        return reject(new Error('stretch cancelled'));
      }
      if (timedOut) {
        cleanup();
        return reject(new Error('stretch timed out'));
      }
      if (code !== 0) {
        cleanup();
        const msg = Buffer.concat(err).toString('utf8').trim();
        return reject(new Error(msg || `render worker exited ${code}`));
      }
      try { const out = readJob(outPath); cleanup(); resolve(out); }
      catch (e) { cleanup(); reject(e); }
    });
    function cleanup() {
      for (const f of [inPath, outPath]) { try { fs.unlinkSync(f); } catch (_) {} }
    }
  });
}

function renderViaWorker(channels, sampleRate, timeRatio, pitchScale, formant, options = {}) {
  if (options.priority) cancelStretchPipeline();
  const epoch = stretchEpoch;
  const run = () => renderViaWorkerInner(channels, sampleRate, timeRatio, pitchScale, formant, epoch);
  const p = stretchChain.then(run, run);
  stretchChain = p.catch(() => {});
  return p;
}

function extend(channels, reps) {
  return channels.map((src) => {
    const out = new Float32Array(src.length * reps);
    for (let r = 0; r < reps; r++) out.set(src, r * src.length);
    return out;
  });
}

// Keep the interior (2nd) period of a 3x render; crossfade ~6ms across the seam.
function assembleSeamless(full, P, sr) {
  const xfade = Math.min(Math.round(sr * 0.006), Math.floor(P / 4));
  const out = full.map((ch) => new Float32Array(P));
  for (let c = 0; c < full.length; c++) {
    const src = full[c];
    for (let i = 0; i < P; i++) out[c][i] = src[P + i];
    if (xfade > 0) {
      for (let i = 0; i < xfade; i++) {
        const t = i / xfade;
        const wa = Math.cos(t * Math.PI * 0.5);
        const wb = Math.sin(t * Math.PI * 0.5);
        const tail = src[P + P - xfade + i];
        const head = src[P + i];
        out[c][i] = tail * wa + head * wb;
        out[c][P - xfade + i] = out[c][P - xfade + i] * wb + src[P + P - xfade + i] * wa;
      }
    }
  }
  return out;
}

function normalize(out, ref) {
  let peak = 0;
  for (const ch of out) for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
  let refPeak = 0;
  for (const ch of ref) for (let i = 0; i < ch.length; i++) refPeak = Math.max(refPeak, Math.abs(ch[i]));
  if (peak < 1e-9 || refPeak < 1e-9) return;
  const g = Math.min(1, refPeak / peak);
  if (Math.abs(g - 1) < 0.02) return;
  for (const ch of out) {
    for (let i = 0; i < ch.length; i++) ch[i] *= g;
  }
}

/**
 * Render a sound to a seamless, looped, tempo/pitch-shifted buffer.
 */
async function stretchSeamless(channels, sampleRate, timeRatio, pitchScale, formant, options = {}) {
  const seamless = options.seamless === true;
  const isIdentity = Math.abs(timeRatio - 1) < 1e-3 && Math.abs(pitchScale - 1) < 1e-4;
  if (isIdentity) return { channels, sampleRate };

  if (!seamless) {
    const result = await renderViaWorker(channels, sampleRate, timeRatio, pitchScale, formant, options);
    normalize(result, channels);
    return { channels: result, sampleRate };
  }

  const baseFrames = channels[0].length;
  const P = Math.round(baseFrames * timeRatio);
  const tripled = extend(channels, 3);
  const full = await renderViaWorker(tripled, sampleRate, timeRatio, pitchScale, formant, options);

  let result;
  if (P >= 16 && full[0].length >= 2 * P + 8) {
    result = assembleSeamless(full, P, sampleRate);
  } else {
    result = await renderViaWorker(channels, sampleRate, timeRatio, pitchScale, formant, options);
  }
  normalize(result, channels);
  return { channels: result, sampleRate };
}

module.exports = { stretchSeamless, renderViaWorker, cancelStretchPipeline };
