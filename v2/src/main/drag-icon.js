// Minimal waveform PNG for native OS drag cursor (macOS requires non-empty icon).

const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SIZE = 64;
const ICON_VERSION = 2;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function barAlpha(x, y, left, right, top, bottom) {
  if (x < left - 1 || x >= right + 1 || y < top - 1 || y >= bottom + 1) return 0;
  const ax = x < left ? 1 - (left - x) : x >= right ? 1 - (x - right + 1) : 1;
  const ay = y < top ? 1 - (top - y) : y >= bottom ? 1 - (y - bottom + 1) : 1;
  return Math.max(0, Math.min(1, ax * ay));
}

function pixelAt(x, y) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const heights = [0.22, 0.38, 0.54, 0.72, 0.92, 0.68, 0.5, 0.36, 0.24];
  const barW = 3;
  const gap = 2.25;
  const maxH = 36;
  const totalW = heights.length * barW + (heights.length - 1) * gap;
  let bx = cx - totalW / 2;

  let shadow = 0;
  let fill = 0;

  for (let i = 0; i < heights.length; i++) {
    const h = heights[i] * maxH;
    const left = bx;
    const right = bx + barW;
    const top = cy - h / 2;
    const bottom = cy + h / 2;
    const a = barAlpha(x, y, left, right, top, bottom);
    if (a > fill) fill = a;
    const sa = barAlpha(x, y, left + 0.5, right + 0.5, top + 1.5, bottom + 1.5) * 0.45;
    if (sa > shadow) shadow = sa;
    bx += barW + gap;
  }

  if (fill > 0) {
    const t = 0.88 + fill * 0.12;
    return [Math.round(248 * t), Math.round(250 * t), Math.round(255 * t), Math.round(240 * fill)];
  }
  if (shadow > 0) {
    return [0, 0, 0, Math.round(55 * shadow)];
  }
  return [0, 0, 0, 0];
}

function buildDragIconPng() {
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
  for (let row = 0; row < SIZE; row++) {
    const off = row * (SIZE * 4 + 1);
    raw[off] = 0;
    for (let col = 0; col < SIZE; col++) {
      const [r, g, b, a] = pixelAt(col, row);
      const i = off + 1 + col * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let cachedPath = null;
let cachedNative = null;
let cachedHash = null;

function ensureDragIconFile(userDataDir, nativeImage) {
  const png = buildDragIconPng();
  const hash = crypto.createHash('md5').update(png).digest('hex').slice(0, 8);
  const target = path.join(userDataDir, `drag-wave-icon-v${ICON_VERSION}.png`);
  const img = nativeImage.createFromBuffer(png);
  if (img.isEmpty()) throw new Error('Generated drag icon PNG is invalid');
  if (!fs.existsSync(target) || cachedHash !== hash) {
    fs.writeFileSync(target, png);
  }
  cachedPath = target;
  cachedNative = img;
  cachedHash = hash;
  return { path: target, image: img };
}

function getDragIcon(userDataDir, nativeImage) {
  if (cachedNative && !cachedNative.isEmpty()) {
    return { path: cachedPath, image: cachedNative };
  }
  return ensureDragIconFile(userDataDir, nativeImage);
}

module.exports = { buildDragIconPng, ensureDragIconFile, getDragIcon };
