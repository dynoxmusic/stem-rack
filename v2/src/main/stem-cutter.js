// Stem Cutter — slice loop WAVs (preview + trailing stems) into individual stems (4/4 bars).

const fs = require('fs');
const path = require('path');
const { readWavInfo, barsFromDuration, sanitize, tempDir } = require('./files');
const { prepareLoopSource, probeDuration } = require('./loop-prepare');
const { readFloatWav, writeFloatWav, snapWavToBars, alignLoopToBarGrid } = require('./audio-trim');

const PCM = 1;
const IEEE_FLOAT = 3;

function barSeconds(bpm) {
  if (!bpm || bpm <= 0) throw new Error('BPM must be greater than 0');
  return 240 / bpm;
}

/** Bars that fit the preview + gap + stem pattern (trim target when tail is misaligned). */
function fitAlgorithmBars(totalBars, previewBars, gapBars, stemBars) {
  let bar = previewBars + gapBars;
  let fit = previewBars;
  while (bar + stemBars <= totalBars) {
    fit = bar + stemBars;
    bar += stemBars + gapBars;
  }
  return fit;
}

/** Round a partial tail up to the next full stem block (3.8→4, 6.8→8 when stem=4). */
function roundUpStemBars(remainingBars, stemBars) {
  const rem = Number(remainingBars);
  const stem = Math.max(1, Math.round(Number(stemBars) || 1));
  if (!Number.isFinite(rem) || rem <= 0.015) return 0;
  return Math.ceil(rem / stem) * stem;
}

function totalBarsCeil(lengthSeconds, bpm) {
  const barSec = barSeconds(bpm);
  const exact = lengthSeconds / barSec;
  return Math.max(1, Math.ceil(exact - 1e-9));
}

function planStemCut({ lengthSeconds, bpm, previewBars, gapBars, stemBars, trimTail, alignNudgeSec = 0 }) {
  const preview = Math.max(0, Math.round(Number(previewBars) || 0));
  const gap = Math.max(0, Math.round(Number(gapBars) || 0));
  const stem = Math.max(1, Math.round(Number(stemBars) || 1));
  const barSec = barSeconds(bpm);
  const exactBars = lengthSeconds / barSec;
  const totalBars = totalBarsCeil(lengthSeconds, bpm);
  const tailBars = exactBars - Math.floor(exactBars);
  const misalignedTail = Math.abs(exactBars - Math.round(exactBars)) > 0.015
    || Math.abs(exactBars - totalBars) > 0.015;

  const fitBars = fitAlgorithmBars(totalBars, preview, gap, stem);
  const effectiveTotalBars = trimTail && misalignedTail ? fitBars : totalBars;

  const stems = [];
  let bar = preview + gap;
  let index = 1;
  while (bar + stem <= effectiveTotalBars) {
    stems.push({
      index,
      startBar: bar,
      startSec: bar * barSec + alignNudgeSec,
      durationSec: stem * barSec,
      bars: stem,
    });
    bar += stem + gap;
    index += 1;
  }

  if (!trimTail && stems.length) {
    const last = stems[stems.length - 1];
    const contentBars = exactBars - last.startBar;
    const rounded = roundUpStemBars(contentBars, stem);
    if (rounded > last.bars) {
      last.bars = rounded;
      last.durationSec = rounded * barSec;
    }
    bar = last.startBar + last.bars;
  } else if (!trimTail) {
    const start = preview + gap;
    const contentBars = exactBars - start;
    const rounded = roundUpStemBars(contentBars, stem);
    if (rounded > 0.015 && start < exactBars) {
      stems.push({
        index: 1,
        startBar: start,
        startSec: start * barSec + alignNudgeSec,
        durationSec: rounded * barSec,
        bars: rounded,
      });
      bar = start + rounded;
    }
  }

  const finalTotalBars = Math.max(effectiveTotalBars, bar);

  return {
    totalBars,
    effectiveTotalBars: finalTotalBars,
    fitBars,
    tailBars: exactBars - Math.floor(exactBars),
    misalignedTail,
    stemCount: stems.length,
    stems,
    barSec,
    effectiveLengthSeconds: finalTotalBars * barSec,
    unusedTailBars: Math.max(0, totalBars - fitBars),
  };
}

function readWavPcm(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let pos = 12;
  let audioFormat = PCM;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = 0;
  let dataSize = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const chunkStart = pos + 8;
    if (id === 'fmt ') {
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
  if (!dataSize || !channels || !sampleRate || !bitsPerSample) {
    throw new Error('Invalid WAV — missing fmt or data chunk');
  }
  if (audioFormat !== PCM && audioFormat !== IEEE_FLOAT) {
    throw new Error('Unsupported WAV format — use 16-bit PCM or 32-bit float');
  }
  const pcm = buf.subarray(dataOffset, dataOffset + dataSize);
  return { audioFormat, channels, sampleRate, bitsPerSample, pcm, dataSize };
}

function writeWavPcm(destPath, pcm, { audioFormat, channels, sampleRate, bitsPerSample }) {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(audioFormat, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(destPath, Buffer.concat([header, pcm]));
}

function extractSegment(wav, startSec, durationSec) {
  const bytesPerFrame = wav.channels * (wav.bitsPerSample / 8);
  const startFrame = Math.round(startSec * wav.sampleRate);
  const numFrames = Math.max(1, Math.round(durationSec * wav.sampleRate));
  const startByte = startFrame * bytesPerFrame;
  const endByte = startByte + numFrames * bytesPerFrame;
  if (startByte >= wav.pcm.length) throw new Error('Cut start beyond file length');
  const slice = wav.pcm.subarray(startByte, Math.min(endByte, wav.pcm.length));
  const actualFrames = Math.floor(slice.length / bytesPerFrame);
  const expectedBytes = numFrames * bytesPerFrame;
  if (slice.length < expectedBytes) {
    const padded = Buffer.alloc(expectedBytes);
    slice.copy(padded);
    return { pcm: padded, lengthSeconds: numFrames / wav.sampleRate };
  }
  return { pcm: slice, lengthSeconds: actualFrames / wav.sampleRate };
}

async function stageSource(srcPath) {
  const ext = path.extname(srcPath).toLowerCase();
  if (ext !== '.wav' && ext !== '.mp3') throw new Error('WAV or MP3 only');
  const dir = path.join(tempDir(), `stem-cutter-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const base = sanitize(path.basename(srcPath, ext));
  const rawName = ext === '.mp3' ? `${base}_raw.mp3` : `${base}_raw.wav`;
  const rawPath = path.join(dir, rawName);
  fs.copyFileSync(srcPath, rawPath);
  const estLen = await probeDuration(rawPath);
  return buildStageResult({
    tempDir: dir,
    rawPath,
    tempPath: null,
    baseName: base,
    fileName: path.basename(srcPath),
    lengthSeconds: estLen,
    sourceExt: ext,
    prepared: false,
  });
}

async function stageSourceBuffer(buffer, fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext !== '.wav' && ext !== '.mp3') throw new Error('WAV or MP3 only');
  const dir = path.join(tempDir(), `stem-cutter-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const base = sanitize(path.basename(fileName, ext));
  const rawName = ext === '.mp3' ? `${base}_raw.mp3` : `${base}_raw.wav`;
  const rawPath = path.join(dir, rawName);
  fs.writeFileSync(rawPath, buffer);
  const estLen = await probeDuration(rawPath);
  return buildStageResult({
    tempDir: dir,
    rawPath,
    tempPath: null,
    baseName: base,
    fileName: path.basename(fileName),
    lengthSeconds: estLen,
    sourceExt: ext,
    prepared: false,
  });
}

async function processLoopAtBpm({ rawPath, tempDir, baseName, fileName, sourceExt, bpm }) {
  if (!rawPath || !bpm || bpm <= 0) throw new Error('Missing raw file or BPM');
  const dest = path.join(tempDir, `${baseName}_source.wav`);
  const prep = await prepareLoopSource(rawPath, dest, { bpm, trimEdges: true });
  return buildStageResult({
    tempDir,
    rawPath,
    tempPath: dest,
    baseName,
    fileName,
    lengthSeconds: prep.lengthSeconds,
    sourceExt,
    prepared: true,
    convertedFromMp3: prep.convertedFromMp3,
    prep,
  });
}

function buildStageResult({
  tempDir, rawPath, tempPath, baseName, fileName, lengthSeconds,
  sourceExt, prepared, convertedFromMp3, prep,
}) {
  return {
    tempDir,
    rawPath,
    tempPath,
    baseName,
    fileName,
    lengthSeconds,
    sourceExt,
    prepared: !!prepared,
    convertedFromMp3: !!convertedFromMp3,
    trim: prep?.trimmed || prep?.barSnapped ? {
      removedStartSec: prep.removedStartSec,
      removedEndSec: prep.removedEndSec,
      barSnapped: prep.barSnapped,
      snappedBars: prep.snappedBars,
      endTrimDeferredToBars: prep.endTrimDeferredToBars,
      barTrimSec: prep.barTrimSec,
    } : null,
  };
}

function planManualStemCut({ lengthSeconds, bpm, segments, alignNudgeSec = 0 }) {
  const barSec = barSeconds(bpm);
  const totalBars = barsFromDuration(lengthSeconds, bpm) || Math.max(1, Math.round(lengthSeconds / barSec));
  const list = (segments || []).map((seg, i) => ({
    index: i + 1,
    startBar: Math.max(0, Math.round(Number(seg.startBar) || 0)),
    bars: Math.max(1, Math.round(Number(seg.bars) || 1)),
  }));
  const stems = [];
  for (const seg of list) {
    if (seg.startBar + seg.bars > totalBars) {
      throw new Error(`Cut ${seg.index} runs past the file (${seg.startBar + seg.bars} bars, file is ${totalBars})`);
    }
    stems.push({
      index: seg.index,
      startBar: seg.startBar,
      startSec: seg.startBar * barSec + alignNudgeSec,
      durationSec: seg.bars * barSec,
      bars: seg.bars,
    });
  }
  for (let i = 0; i < stems.length; i++) {
    for (let j = i + 1; j < stems.length; j++) {
      const a = stems[i];
      const b = stems[j];
      const aEnd = a.startBar + a.bars;
      const bEnd = b.startBar + b.bars;
      if (a.startBar < bEnd && b.startBar < aEnd) {
        throw new Error(`Cuts ${a.index} and ${b.index} overlap`);
      }
    }
  }
  return {
    totalBars,
    effectiveTotalBars: totalBars,
    stemCount: stems.length,
    stems,
    barSec,
    mode: 'manual',
  };
}

function clearStemOutputDir(outDir) {
  if (!outDir) return;
  if (fs.existsSync(outDir)) {
    for (const name of fs.readdirSync(outDir)) {
      try { fs.unlinkSync(path.join(outDir, name)); } catch (_) { /* ignore */ }
    }
  } else {
    fs.mkdirSync(outDir, { recursive: true });
  }
}

function writeStemOutputs(tempPath, wav, plan, baseName, cutId) {
  const outDir = path.join(path.dirname(tempPath), 'stems');
  clearStemOutputDir(outDir);
  const batch = cutId || Date.now();
  const base = sanitize(baseName || path.basename(tempPath, path.extname(tempPath)).replace(/_source$/, ''));
  const outputs = [];
  for (const stem of plan.stems) {
    const displayName = `${base}_Stem_${String(stem.index).padStart(2, '0')}`;
    const fileName = `${displayName}_${batch}.wav`;
    const dest = path.join(outDir, fileName);
    const { pcm, lengthSeconds } = extractSegment(wav, stem.startSec, stem.durationSec);
    writeWavPcm(dest, pcm, wav);
    outputs.push({
      index: stem.index,
      path: dest,
      name: displayName,
      bars: stem.bars,
      lengthSeconds,
      startBar: stem.startBar,
      cutId: batch,
    });
  }
  return { plan, stems: outputs, sourcePath: tempPath, stemsDir: outDir, cutId: batch };
}

function cutStems(tempPath, options) {
  const wav = readWavPcm(tempPath);
  const info = readWavInfo(tempPath);
  const baseName = options.baseName || path.basename(tempPath, path.extname(tempPath)).replace(/_source$/, '');

  if (options.manual && Array.isArray(options.segments) && options.segments.length) {
    const plan = planManualStemCut({
      lengthSeconds: info.lengthSeconds,
      bpm: options.bpm,
      segments: options.segments,
      alignNudgeSec: options.alignNudgeSec || 0,
    });
    if (!plan.stemCount) throw new Error('Add at least one cut');
    return writeStemOutputs(tempPath, wav, plan, baseName, options.cutId);
  }

  const plan = planStemCut({
    lengthSeconds: info.lengthSeconds,
    bpm: options.bpm,
    previewBars: options.previewBars,
    gapBars: options.gapBars,
    stemBars: options.stemBars,
    trimTail: !!options.trimTail,
    alignNudgeSec: options.alignNudgeSec || 0,
  });
  if (!plan.stemCount) {
    throw new Error('No stems fit — check BPM and bar layout');
  }

  return writeStemOutputs(tempPath, wav, plan, baseName, options.cutId);
}

async function alignStagedLoop(tempPath, bpm, alignNudgeSec = 0) {
  if (!tempPath || !bpm || bpm <= 0) throw new Error('BPM required');
  const { samples, channels, sampleRate } = readFloatWav(tempPath);
  const aligned = alignLoopToBarGrid(samples, channels, sampleRate, bpm, alignNudgeSec);
  if (aligned.trimmed) {
    writeFloatWav(tempPath, aligned.samples, channels, sampleRate);
  }
  const lengthSeconds = aligned.samples.length / channels / sampleRate;
  return {
    lengthSeconds,
    bars: aligned.bars,
    exactBars: aligned.exactBars,
    trimmed: !!aligned.trimmed,
    removedStartSec: aligned.removedStartSec || 0,
    removedEndSec: aligned.removedEndSec || 0,
    previousAlignNudgeSec: alignNudgeSec,
  };
}

function snapStagedToBars(tempPath, bpm) {
  if (!tempPath || !bpm || bpm <= 0) throw new Error('BPM required');
  return snapWavToBars(tempPath, bpm);
}

function discardSession({ tempPath, stemsDir, rawPath, tempDir }) {
  const root = tempDir || (tempPath ? path.dirname(tempPath) : rawPath ? path.dirname(rawPath) : null);
  if (root && fs.existsSync(root)) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    return;
  }
  const paths = [];
  if (tempPath && fs.existsSync(tempPath)) paths.push(tempPath);
  if (rawPath && fs.existsSync(rawPath)) paths.push(rawPath);
  if (stemsDir && fs.existsSync(stemsDir)) {
    for (const f of fs.readdirSync(stemsDir)) paths.push(path.join(stemsDir, f));
  }
  for (const p of paths) {
    try { fs.unlinkSync(p); } catch (_) { /* ignore */ }
  }
}

module.exports = {
  planStemCut,
  planManualStemCut,
  roundUpStemBars,
  stageSource,
  stageSourceBuffer,
  processLoopAtBpm,
  alignStagedLoop,
  cutStems,
  clearStemOutputDir,
  discardSession,
  snapStagedToBars,
  fitAlgorithmBars,
};
