// Standalone Node worker that runs the Rubber Band native addon offline.
// Spawned by stretch.js (see there for why this is a separate process).
//
// Usage: node render-worker.js <inPath> <outPath> <sampleRate> <timeRatio> <pitchScale> <formant0|1>
//
// Binary file format (little-endian), used for both in and out:
//   uint32 channels
//   uint32 framesPerChannel
//   float32[channels * framesPerChannel]   (channel-major)

const fs = require('fs');
const path = require('path');

function readAudio(file) {
  const buf = fs.readFileSync(file);
  const channels = buf.readUInt32LE(0);
  const frames = buf.readUInt32LE(4);
  const out = [];
  let off = 8;
  for (let c = 0; c < channels; c++) {
    const arr = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      arr[i] = buf.readFloatLE(off);
      off += 4;
    }
    out.push(arr);
  }
  return { channels, frames, data: out };
}

function writeAudio(file, channelsData) {
  const channels = channelsData.length;
  const frames = channels > 0 ? channelsData[0].length : 0;
  const buf = Buffer.allocUnsafe(8 + channels * frames * 4);
  buf.writeUInt32LE(channels, 0);
  buf.writeUInt32LE(frames, 4);
  let off = 8;
  for (let c = 0; c < channels; c++) {
    const arr = channelsData[c];
    for (let i = 0; i < frames; i++) {
      buf.writeFloatLE(arr[i], off);
      off += 4;
    }
  }
  fs.writeFileSync(file, buf);
}

function loadAddon() {
  let base = path.join(__dirname, '..', '..', 'native', 'rubberband', 'build');
  if (base.includes(`${path.sep}app.asar${path.sep}`)) {
    const unpacked = base.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpacked)) base = unpacked;
  }
  const candidates = [
    path.join(base, 'Release', 'rubberband.node'),
    path.join(base, 'Debug', 'rubberband.node'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return require(p);
  }
  throw new Error(
    'rubberband.node not built. Run: npm run fetch:rubberband && npm run build:native'
  );
}

function main() {
  const [inPath, outPath, sr, tr, ps, formant] = process.argv.slice(2);
  const { data } = readAudio(inPath);
  const rb = loadAddon();
  const out = rb.stretch(
    data,
    Number(sr),
    Number(tr),
    Number(ps),
    formant === '1'
  );
  // out is an array of Float32Array (one per channel)
  writeAudio(outPath, out.map((x) => Float32Array.from(x)));
}

main();
