// Crop an animated GIF — composite each frame, crop the same region, re-encode.

const { parseGIF, decompressFrames } = require('gifuct-js');
const { GIFEncoder, quantize, applyPalette } = require('gifenc');

function blitPatch(canvas, gw, gh, patch, dims) {
  for (let y = 0; y < dims.height; y++) {
    for (let x = 0; x < dims.width; x++) {
      const pi = (y * dims.width + x) * 4;
      if (patch[pi + 3] === 0) continue;
      const cx = dims.left + x;
      const cy = dims.top + y;
      if (cx < 0 || cy < 0 || cx >= gw || cy >= gh) continue;
      const ci = (cy * gw + cx) * 4;
      canvas[ci] = patch[pi];
      canvas[ci + 1] = patch[pi + 1];
      canvas[ci + 2] = patch[pi + 2];
      canvas[ci + 3] = patch[pi + 3];
    }
  }
}

function cropRgba(rgba, gw, gh, sx, sy, sw, sh) {
  const x0 = Math.max(0, Math.round(sx));
  const y0 = Math.max(0, Math.round(sy));
  const cw = Math.max(1, Math.min(Math.round(sw), gw - x0));
  const ch = Math.max(1, Math.min(Math.round(sh), gh - y0));
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const si = ((y0 + y) * gw + (x0 + x)) * 4;
      const di = (y * cw + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = rgba[si + 3];
    }
  }
  return { rgba: out, width: cw, height: ch };
}

function hasTransparency(rgba) {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 250) return true;
  }
  return false;
}

function cropAnimatedGif(buffer, crop) {
  const { sx, sy, sw, sh } = crop;
  const parsed = parseGIF(buffer);
  const frames = decompressFrames(parsed, true);
  if (!frames.length) throw new Error('GIF has no frames');

  const gw = parsed.lsd.width;
  const gh = parsed.lsd.height;
  const canvas = new Uint8ClampedArray(gw * gh * 4);
  let saved = null;
  const croppedFrames = [];

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (i > 0) {
      const disp = frames[i - 1].disposalType;
      if (disp === 2) canvas.fill(0);
      else if (disp === 3 && saved) canvas.set(saved);
    }
    if (frame.disposalType === 3) saved = new Uint8ClampedArray(canvas);

    blitPatch(canvas, gw, gh, frame.patch, frame.dims);
    croppedFrames.push({
      ...cropRgba(canvas, gw, gh, sx, sy, sw, sh),
      delay: frame.delay || 100,
    });
  }

  const cw = croppedFrames[0].width;
  const ch = croppedFrames[0].height;
  const encoder = GIFEncoder();

  for (const f of croppedFrames) {
    const alpha = hasTransparency(f.rgba);
    const format = alpha ? 'rgba4444' : 'rgb565';
    const palette = quantize(f.rgba, 256, { format });
    const index = applyPalette(f.rgba, palette, format);
    const opts = { palette, delay: f.delay, dispose: 2 };
    if (alpha) {
      opts.transparent = true;
      const ti = palette.findIndex((c) => c.length > 3 && c[3] === 0);
      if (ti >= 0) opts.transparentIndex = ti;
    }
    encoder.writeFrame(index, cw, ch, opts);
  }

  encoder.finish();
  return Buffer.from(encoder.bytes());
}

module.exports = { cropAnimatedGif };
