// v2 renderer — UI wired to window.api (SQLite + Rubber Band R3 + bridge).

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const COVER_GRADS = [
  'linear-gradient(140deg,#6f7e96,#3c4763)', 'linear-gradient(140deg,#a87f7f,#5a3a3c)',
  'linear-gradient(140deg,#8aa07d,#46583a)', 'linear-gradient(140deg,#a8957d,#5a4a39)',
  'linear-gradient(140deg,#8a7da0,#46395a)', 'linear-gradient(140deg,#6f9a94,#395a55)',
  'linear-gradient(140deg,#8a8a96,#45454f)',
];

let folders = [];
let sounds = [];
let tagRank = [];
const tagLib = new Set();

function rememberTag(t) {
  t = String(t).trim().toLowerCase();
  if (!t) return;
  tagLib.add(t);
  if (!tagRank.includes(t)) tagRank.push(t);
}
function sortTagsByRank(list) {
  return [...list].sort((a, b) => {
    const ia = tagRank.indexOf(a);
    const ib = tagRank.indexOf(b);
    return (ia < 0 ? 99999 : ia) - (ib < 0 ? 99999 : ib) || a.localeCompare(b);
  });
}

/* ---- Weave (multi-stem mixer) ---- */
const WEAVE_MAX = 8;
const WEAVE_DEFAULT_TAGS = ['lead', 'chords', 'counter'];
const WEAVE_COLORS = ['#6c8cff', '#a86cff', '#48dcc5', '#ff8c6c', '#ffd43b', '#6cff8c', '#ff6cb8', '#8c6cff'];
let weaveScope = 'all';
let weavePoolFolder = 'all';
let weaveSlots = [];
let weavePlaying = false;
let weaveLoading = false;
let weaveGen = 0;
let weaveAudio = null;
let weaveSoloUid = null;
let weavePickUid = null;
let weavePlayheadRaf = null;
const WEAVE_WAVE_PLACEHOLDER = Array(24).fill(0.06);

function weaveNewUid() { return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`; }
function defaultWeaveSlot(tag) {
  return { uid: weaveNewUid(), tag: tag || '', soundId: null, volume: 0.85, muted: false, locked: false };
}
function loadWeaveSlotsFromSettings(lines) {
  if (!Array.isArray(lines) || !lines.length) {
    weaveSlots = WEAVE_DEFAULT_TAGS.map((t) => defaultWeaveSlot(t));
    return;
  }
  weaveSlots = lines.slice(0, WEAVE_MAX).map((row) => ({
    ...defaultWeaveSlot(row.tag || ''),
    tag: String(row.tag || ''),
    volume: clampPreviewVolume(row.volume ?? 0.85),
  }));
}
function isWeaveView() { return state.folder === 'weave'; }
function weaveEsc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }

function weaveProjectBpm() {
  return (bridgeLinked() && state.bridgeBpm) ? state.bridgeBpm : state.bpm;
}

function weaveProcParams(s) {
  const projectBpm = weaveProjectBpm();
  const bpmRatio = (s.bpm && projectBpm) ? (s.bpm / projectBpm) : 1;
  const tempo = bpmRatio / state.speed;
  const target = keyShiftTarget(s);
  const semis = target ? transposeSemis(s.root, target.root) : 0;
  return { tempo, semis, keyTarget: target };
}

function weaveProcessSig(s) {
  const p = weaveProcParams(s);
  return { sig: p.tempo.toFixed(4) + '_' + p.semis, ...p };
}

function weaveFilledSlots() {
  return weaveSlots.filter((slot) => slot.soundId != null);
}

function weaveSyncBarsForSlots(slots = weaveFilledSlots()) {
  let minBars = null;
  for (const slot of slots) {
    const s = sounds.find((x) => x.id === slot.soundId);
    if (!s) continue;
    let bars = loopBarsForSound(s);
    if (!bars && s.dur && s.bpm) bars = barsFromDuration(s.dur, s.bpm);
    if (bars && bars > 0) minBars = minBars == null ? bars : Math.min(minBars, bars);
  }
  return minBars || 8;
}

function weaveLoopDurationSec(syncBars) {
  const bpm = weaveProjectBpm();
  if (!bpm || !syncBars) return 0;
  return syncBars * 4 * (60 / bpm);
}

function trimBufferToWeaveBars(buf, syncBars) {
  if (!buf || !syncBars) return buf;
  const frames = exactLoopFramesAtBpm(syncBars, 4, weaveProjectBpm(), buf.sampleRate);
  if (!frames || buf.length <= frames) return buf;
  return trimBufferFrames(buf, frames);
}

async function weaveProcessedBuffer(s, syncBars, opts = {}) {
  const { sig, tempo, semis } = weaveProcessSig(s);
  const trimKey = `${stretchCacheKey(s, sig)}_wb${syncBars}`;
  const cached = stretchLru.get(trimKey);
  if (cached) return cached;

  const baseKey = stretchCacheKey(s, sig);
  let buf = stretchLru.get(baseKey);
  if (!buf) {
    buf = await currentProcessed(s, { weave: true, background: opts.background });
  }
  if (!buf) return null;
  buf = trimBufferToWeaveBars(buf, syncBars);
  if (buf) stretchLru.set(trimKey, buf);
  return buf;
}

function weaveDragPayloadFor(s, syncBars) {
  const { tempo, semis } = weaveProcessSig(s);
  const exportBpm = Math.round(weaveProjectBpm());
  const target = keyShiftTarget(s);
  return {
    soundId: s.id,
    filePath: s.filePath,
    baseName: s.name,
    exportBpm,
    keyRoot: target ? target.root : s.root,
    keyQual: target ? target.qual : s.qual,
    bars: syncBars,
    timeRatio: tempo,
    pitchScale: Math.pow(2, semis / 12),
  };
}

function weaveDragCacheKey(s, syncBars) {
  const { sig } = weaveProcessSig(s);
  return `weave:${s.id}:${sig}:b${syncBars}`;
}

let weaveDragExportCache = new Map();

async function ensureWeaveDragExport(s, syncBars) {
  if (!s?.filePath) return null;
  const key = weaveDragCacheKey(s, syncBars);
  const hit = weaveDragExportCache.get(key);
  if (hit?.path) return hit.path;
  if (hit?.promise) return hit.promise;
  const promise = window.api.sounds.prepareDrag(weaveDragPayloadFor(s, syncBars)).then((filePath) => {
    weaveDragExportCache.set(key, { path: filePath, promise: null });
    return filePath;
  }).catch((err) => {
    weaveDragExportCache.delete(key);
    console.error('[weave-drag]', err);
    return null;
  });
  weaveDragExportCache.set(key, { path: null, promise });
  return promise;
}

function prefetchWeaveDragExports() {
  const slots = weaveFilledSlots();
  if (!slots.length) return;
  const syncBars = weaveSyncBarsForSlots(slots);
  for (const slot of slots) {
    const s = sounds.find((x) => x.id === slot.soundId);
    if (s) ensureWeaveDragExport(s, syncBars).catch(() => {});
  }
}

async function weaveBeginDrag() {
  const slots = weaveFilledSlots();
  if (!slots.length) {
    toast('Nothing to drag — fill at least one line first');
    return;
  }
  const syncBars = weaveSyncBarsForSlots(slots);
  const paths = [];
  for (const slot of slots) {
    const s = sounds.find((x) => x.id === slot.soundId);
    if (!s) continue;
    const p = await ensureWeaveDragExport(s, syncBars);
    if (p) paths.push(p);
  }
  if (paths.length !== slots.length) {
    prefetchWeaveDragExports();
    toast('Preparing stretched WAVs… hold <b>Drag all</b> again in a moment');
    return;
  }
  const result = window.api.sounds.beginMultiFileDrag({ paths });
  if (result?.ok) {
    toast(`Dragging <b>${paths.length}</b> stems · ${syncBars} bars @ ${Math.round(weaveProjectBpm())} BPM`);
    return;
  }
  toast(`Drag failed — ${result?.error || 'unknown error'}`);
}

function weavePool(tag, excludeIds = []) {
  if (!String(tag || '').trim()) return [];
  const t = String(tag).trim();
  let arr = sounds.filter((s) => (s.tags || []).some((x) => tagEq(x, t)) && !excludeIds.includes(s.id));
  if (weaveScope === 'folder') {
    const f = weavePoolFolder;
    if (f === 'favorites') arr = arr.filter((s) => s.fav);
    else if (f !== 'all' && !Number.isNaN(Number(f))) {
      arr = arr.filter((s) => (s.folders || []).includes(Number(f)));
    }
  }
  return arr;
}

function weavePickRandom(slot) {
  const exclude = weaveSlots.filter((x) => x.uid !== slot.uid).map((x) => x.soundId).filter((id) => id != null);
  const pool = weavePool(slot.tag, exclude);
  if (!pool.length) {
    slot.soundId = null;
    return false;
  }
  slot.soundId = pool[Math.floor(Math.random() * pool.length)].id;
  return true;
}

function weaveFrac() {
  if (!weaveAudio) return 0;
  const d = weaveAudio.loopDur || weaveAudio.sources?.[0]?.dur;
  if (!d) return 0;
  const ctx = AC();
  return ((ctx.currentTime - weaveAudio.startTime) % d) / d;
}

function weaveStopAudio() {
  if (weavePlayheadRaf) { cancelAnimationFrame(weavePlayheadRaf); weavePlayheadRaf = null; }
  if (!weaveAudio) return;
  const ctx = AC();
  for (const layer of weaveAudio.sources) {
    try {
      layer.gain.gain.cancelScheduledValues(ctx.currentTime);
      layer.gain.gain.setValueAtTime(0, ctx.currentTime);
      layer.src.stop(ctx.currentTime);
    } catch (_) {}
  }
  weaveAudio = null;
}

function weaveStopIfPlaying() {
  if (!weavePlaying && !weaveAudio) return;
  weaveGen++;
  weaveStopAudio();
  weavePlaying = false;
  weaveLoading = false;
  syncWeaveUi();
  updateTransportPlayback();
}

async function saveWeaveTemplate() {
  try {
    const weaveLines = weaveSlots.map((s) => ({ tag: s.tag, volume: s.volume }));
    userSettings.weaveLines = weaveLines;
    userSettings.weaveScope = weaveScope;
    await window.api.settings.set({ weaveLines, weaveScope });
  } catch (_) {}
}

function weaveSlotAudible(slot) {
  if (!slot.soundId || slot.muted) return false;
  if (weaveSoloUid) return slot.uid === weaveSoloUid;
  return true;
}

async function weavePlayAt(frac = 0) {
  weaveGen++;
  const gen = weaveGen;
  weaveLoading = true;
  syncWeaveUi();
  updateTransportPlayback();

  playGen++;
  stopAudio({ fast: true });
  state.playing = null;
  state.dawArmedId = null;
  updatePlayingRows();

  const slots = weaveSlots.filter(weaveSlotAudible);
  if (!slots.length) {
    weaveLoading = false;
    weavePlaying = false;
    weaveStopAudio();
    syncWeaveUi();
    updateTransportPlayback();
    return;
  }

  const syncBars = weaveSyncBarsForSlots(slots);
  const loopDur = weaveLoopDurationSec(syncBars);

  const loaded = [];
  let stretchSkipped = 0;
  for (const slot of slots) {
    if (gen !== weaveGen) return;
    const s = sounds.find((x) => x.id === slot.soundId);
    if (!s) continue;
    const buf = await weaveProcessedBuffer(s, syncBars);
    if (!buf) { stretchSkipped++; continue; }
    loaded.push({ slot, s, buf });
  }

  if (gen !== weaveGen) return;

  if (!loaded.length) {
    weaveLoading = false;
    weavePlaying = false;
    weaveStopAudio();
    syncWeaveUi();
    updateTransportPlayback();
    toast(stretchSkipped
      ? 'Weave stretch <b>failed</b> — stems need tempo/key processing. Try again or check the engine badge.'
      : 'No weave stems to play');
    return;
  }
  if (stretchSkipped) {
    toast(`<b>${stretchSkipped}</b> stem${stretchSkipped === 1 ? '' : 's'} skipped — stretch failed`);
  }

  weaveStopAudio();
  const ctx = AC();
  if (ctx.state === 'suspended') await ctx.resume();
  const now = ctx.currentTime;
  const sources = [];

  for (const row of loaded) {
    if (!row?.buf) continue;
    const src = ctx.createBufferSource();
    src.buffer = row.buf;
    src.loop = true;
    const gain = ctx.createGain();
    src.connect(gain).connect(masterOut());
    const vol = row.slot.volume * 0.92;
    const dur = row.buf.duration || loopDur;
    const off = dur > 0 ? (frac * dur) % dur : 0;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.012);
    src.start(now, Math.min(off, row.buf.duration - 0.001));
    sources.push({ src, gain, slotUid: row.slot.uid, soundId: row.s.id, dur: row.buf.duration || loopDur });
  }

  weaveAudio = { sources, startTime: now, gen, loopDur: sources[0]?.dur || loopDur, syncBars };
  weavePlaying = sources.length > 0;
  weaveLoading = false;
  syncWeaveUi();
  updateTransportPlayback();
  if (weavePlaying) runWeavePlayhead();
  prefetchWeaveDragExports();
}

async function reprocessWeave() {
  if (!weavePlaying) return;
  const frac = weaveFrac();
  for (const slot of weaveSlots) {
    if (slot.soundId) dropStretchForSound(slot.soundId);
  }
  await weavePlayAt(frac);
}

function weaveEnsureSounds() {
  let any = false;
  for (const slot of weaveSlots) {
    if (!slot.tag?.trim()) continue;
    if (!slot.soundId) weavePickRandom(slot);
    if (slot.soundId) any = true;
  }
  return any;
}

function weaveTogglePlay() {
  if (weavePlaying) {
    weaveStopIfPlaying();
    return;
  }
  if (!weaveEnsureSounds()) {
    toast('No sounds match your tags — check tags or widen the pool');
    return;
  }
  renderWeaveLines();
  void weavePlayAt(0);
}

function weaveShuffleAll() {
  for (const slot of weaveSlots) {
    if (!slot.locked && slot.tag?.trim()) weavePickRandom(slot);
  }
  renderWeaveLines();
  void saveWeaveTemplate();
  if (weavePlaying) void weavePlayAt(weaveFrac());
}

function weaveSoundMeta(s) {
  if (!s) return '';
  const key = s.root == null ? 'No key' : `${NOTES[s.root]} ${s.qual}`;
  return `${s.bpm} BPM · ${key}`;
}

function weaveWaveHTML(s) {
  const peaks = s ? peaksFor(s.id, s.name) : WEAVE_WAVE_PLACEHOLDER;
  const bars = waveBarsHTML(peaks);
  const emptyCls = s ? '' : ' empty-wave';
  return `<div class="wave${emptyCls}" draggable="false" title="${s ? 'Stem waveform' : 'No sound yet'}"><div class="wave-base">${bars}</div><div class="wave-accent"><div class="wave-accent-inner">${bars}</div></div><div class="ticks"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><span class="ph"></span></div>`;
}

function patchWeaveWave(uid, peaks) {
  const line = document.querySelector(`[data-weave-line="${uid}"]`);
  if (!line) return;
  const bars = waveBarsHTML(peaks);
  const base = line.querySelector('.wave-base');
  const accent = line.querySelector('.wave-accent-inner');
  if (base) base.innerHTML = bars;
  if (accent) accent.innerHTML = bars;
}

function updateWeavePlayheads(frac) {
  const pct = `${(Math.max(0, Math.min(1, frac)) * 100).toFixed(2)}%`;
  document.querySelectorAll('.weave-line.playing .wave').forEach((wave) => {
    const ph = wave.querySelector('.ph');
    const accent = wave.querySelector('.wave-accent');
    if (ph) { ph.style.display = 'block'; ph.style.left = pct; }
    if (accent) accent.style.width = pct;
  });
}

function runWeavePlayhead() {
  if (weavePlayheadRaf) cancelAnimationFrame(weavePlayheadRaf);
  const tick = () => {
    if (!weavePlaying || !weaveAudio) {
      weavePlayheadRaf = null;
      return;
    }
    updateWeavePlayheads(weaveFrac());
    weavePlayheadRaf = requestAnimationFrame(tick);
  };
  weavePlayheadRaf = requestAnimationFrame(tick);
}

function renderWeaveLines() {
  const el = document.getElementById('weaveLines');
  if (!el) return;
  if (!weaveSlots.length) {
    el.innerHTML = '<div class="weave-empty">Add a line to start weaving.</div>';
    return;
  }
  el.innerHTML = weaveSlots.map((slot, i) => {
    const s = slot.soundId ? sounds.find((x) => x.id === slot.soundId) : null;
    const pool = weavePool(slot.tag, []);
    const poolHint = !slot.tag?.trim()
      ? 'Set a tag'
      : (pool.length ? `${pool.length} match${pool.length === 1 ? '' : 'es'}` : 'No matches');
    const poolCls = slot.tag?.trim() && !pool.length ? 'warn' : '';
    const color = WEAVE_COLORS[i % WEAVE_COLORS.length];
    const playing = weavePlaying && weaveSlotAudible(slot) && weaveAudio?.sources?.some((x) => x.slotUid === slot.uid);
    const lockOn = slot.locked ? ' on' : '';
    const muteOn = slot.muted ? ' on' : '';
    const soloOn = weaveSoloUid === slot.uid ? ' on' : '';
    const emptySlot = !s;
    return `<div class="weave-line${emptySlot ? ' empty-slot' : ''}${playing ? ' playing' : ''}" data-weave-line="${slot.uid}"${s ? ` data-sound-id="${s.id}"` : ''}>
      <div class="weave-line-stripe" style="background:${color}"></div>
      <div class="weave-line-tag">
        <label>Tag</label>
        <input class="inp weave-tag-inp" data-weave-tag="${slot.uid}" value="${weaveEsc(slot.tag)}" placeholder="e.g. lead" list="weaveTagList" autocomplete="off">
        <span class="pool-hint ${poolCls}">${poolHint}</span>
      </div>
      <div class="weave-line-wave">${weaveWaveHTML(s)}</div>
      <div class="weave-line-sound${emptySlot ? ' empty' : ''}">
        <div class="weave-line-name">${s ? weaveEsc(s.name) : 'Empty'}</div>
        <div class="weave-line-meta">${s ? weaveEsc(weaveSoundMeta(s)) : 'Reroll or pick'}</div>
      </div>
      <div class="weave-line-actions">
        <button type="button" class="weave-ibtn${lockOn}" data-weave-lock="${slot.uid}" title="${slot.locked ? 'Locked — skipped on shuffle' : 'Lock line'}">
          <svg viewBox="0 0 24 24" fill="none"><rect x="5" y="11" width="14" height="10" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button type="button" class="weave-ibtn" data-weave-reroll="${slot.uid}" title="Reroll random match">
          <svg viewBox="0 0 24 24" fill="none"><path d="M4 4v5h5M20 20v-5h-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.6 9A7 7 0 0 1 19 8.5M18.4 15A7 7 0 0 1 5 15.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button type="button" class="weave-ibtn" data-weave-pick="${slot.uid}" title="Pick manually">
          <svg viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.8"/><path d="m20 20-3-3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button type="button" class="weave-ibtn${muteOn}" data-weave-mute="${slot.uid}" title="${slot.muted ? 'Unmute' : 'Mute'}">
          <svg viewBox="0 0 24 24" fill="none"><path d="M11 5 6 9H3v6h3l5 4V5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="${slot.muted ? 'M16 9l5 6M21 9l-5 6' : 'M15 9a4 4 0 0 1 0 6'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button type="button" class="weave-ibtn${soloOn}" data-weave-solo="${slot.uid}" title="Solo">
          <svg viewBox="0 0 24 24" fill="none"><text x="12" y="16" text-anchor="middle" font-size="11" font-weight="800" fill="currentColor">S</text></svg>
        </button>
        <button type="button" class="weave-ibtn weave-rm" data-weave-rm="${slot.uid}" title="Remove line" ${weaveSlots.length <= 1 ? 'disabled style="opacity:.35"' : ''}>
          <svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        </button>
      </div>
      ${emptySlot ? '' : `<div class="weave-line-foot">
        <input type="range" class="weave-vol" min="0" max="100" value="${Math.round(slot.volume * 100)}" data-weave-vol="${slot.uid}" aria-label="Line volume">
        <span class="weave-vol-lbl tnum">${Math.round(slot.volume * 100)}%</span>
      </div>`}
    </div>`;
  }).join('');

  let dl = document.getElementById('weaveTagList');
  if (!dl) {
    dl = document.createElement('datalist');
    dl.id = 'weaveTagList';
    document.body.appendChild(dl);
  }
  dl.innerHTML = sortTagsByRank([...tagLib]).map((t) => `<option value="${weaveEsc(t)}">`).join('');

  for (const slot of weaveSlots) {
    if (slot.soundId == null) continue;
    queuePeakHydrate(slot.soundId);
    const snd = sounds.find((x) => x.id === slot.soundId);
    if (snd) ensureAudio(snd).catch(() => {});
  }
  if (weavePlaying) {
    updateWeavePlayheads(weaveFrac());
    runWeavePlayhead();
  }
}

function syncWeaveUi() {
  renderWeaveLines();
  const playBtn = document.getElementById('weavePlayBtn');
  const playLbl = document.getElementById('weavePlayLbl');
  const scopeEl = document.getElementById('weaveScope');
  if (scopeEl) scopeEl.value = weaveScope;
  if (playBtn) {
    playBtn.classList.toggle('playing', weavePlaying);
    playBtn.disabled = weaveLoading || !weaveSlots.some((s) => s.tag?.trim());
    const ic = playBtn.querySelector('svg');
    if (ic) ic.outerHTML = weavePlaying
      ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
  }
  if (playLbl) playLbl.textContent = weaveLoading ? 'Loading…' : (weavePlaying ? 'Stop weave' : 'Play weave');
  const dragBtn = document.getElementById('weaveDragBtn');
  const filled = weaveFilledSlots();
  if (dragBtn) dragBtn.disabled = !filled.length;
  const syncLbl = document.getElementById('weaveSyncLbl');
  if (syncLbl) {
    if (filled.length) {
      const bars = weaveSyncBarsForSlots(filled);
      syncLbl.textContent = `${bars} bars @ ${Math.round(weaveProjectBpm())} BPM`;
      syncLbl.hidden = false;
    } else {
      syncLbl.hidden = true;
    }
  }
  updateTransportPlayback();
}

function syncWeaveView() {
  syncWeaveUi();
}

function openWeavePick(uid) {
  weavePickUid = uid;
  const slot = weaveSlots.find((x) => x.uid === uid);
  if (!slot) return;
  document.getElementById('weavePickTitle').textContent = `Pick for “${slot.tag || 'line'}”`;
  document.getElementById('weavePickSub').textContent = slot.tag ? `Tag: ${slot.tag}` : 'Any sound in your library';
  document.getElementById('weavePickSearch').value = '';
  document.getElementById('weavePickTagOnly').checked = !!slot.tag?.trim();
  renderWeavePickList();
  document.getElementById('weavePickScrim').classList.add('show');
  document.getElementById('weavePickSearch').focus();
}

function closeWeavePick() {
  document.getElementById('weavePickScrim')?.classList.remove('show');
  weavePickUid = null;
}

function weavePickCandidates() {
  const slot = weaveSlots.find((x) => x.uid === weavePickUid);
  if (!slot) return [];
  const q = (document.getElementById('weavePickSearch')?.value || '').trim().toLowerCase();
  const tagOnly = document.getElementById('weavePickTagOnly')?.checked !== false;
  let arr = sounds.slice();
  if (tagOnly && slot.tag?.trim()) {
    arr = arr.filter((s) => (s.tags || []).some((t) => tagEq(t, slot.tag)));
  }
  if (q) {
    arr = arr.filter((s) => s.name.toLowerCase().includes(q) || (s.tags || []).some((t) => t.includes(q))
      || (s.root != null && (NOTES[s.root].toLowerCase() + ' ' + s.qual).includes(q)) || String(s.bpm).includes(q));
  }
  arr.sort((a, b) => combined(b).c - combined(a).c);
  return arr;
}

function renderWeavePickList() {
  const list = document.getElementById('weavePickList');
  if (!list) return;
  const slot = weaveSlots.find((x) => x.uid === weavePickUid);
  const arr = weavePickCandidates();
  if (!arr.length) {
    list.innerHTML = '<div class="weave-pick-empty">No sounds match. Try clearing the search or turning off tag filter.</div>';
    return;
  }
  const curId = slot?.soundId;
  list.innerHTML = arr.slice(0, 120).map((s) =>
    `<button type="button" class="weave-pick-item ${s.id === curId ? 'on' : ''}" data-weave-pick-id="${s.id}">
      <span class="nm">${weaveEsc(s.name)}</span>
      <span class="meta tnum">${weaveEsc(weaveSoundMeta(s))}</span>
    </button>`).join('');
}

function weaveSlotByUid(uid) { return weaveSlots.find((x) => x.uid === uid); }

function weaveOnTagChange(uid, tag) {
  const slot = weaveSlotByUid(uid);
  if (!slot) return;
  slot.tag = tag.trim();
  rememberTag(slot.tag);
  slot.soundId = null;
  if (slot.tag) weavePickRandom(slot);
  renderWeaveLines();
  void saveWeaveTemplate();
  prefetchWeaveDragExports();
  if (weavePlaying) void weavePlayAt(weaveFrac());
}

function weaveOnReroll(uid) {
  const slot = weaveSlotByUid(uid);
  if (!slot?.tag?.trim()) {
    toast('Set a tag first');
    return;
  }
  if (!weavePickRandom(slot)) toast(`No sounds tagged <b>${weaveEsc(slot.tag)}</b> in this pool`);
  renderWeaveLines();
  prefetchWeaveDragExports();
  if (weavePlaying) void weavePlayAt(weaveFrac());
}

function weaveOnPickSound(id) {
  const slot = weaveSlotByUid(weavePickUid);
  if (!slot) return;
  slot.soundId = id;
  closeWeavePick();
  renderWeaveLines();
  prefetchWeaveDragExports();
  if (weavePlaying) void weavePlayAt(weaveFrac());
}

/* ---- bounded caches (safe for hundreds/thousands of samples) ---- */
const AUDIO_CACHE = { decodeMax: 20, stretchMax: 8, peakMax: 512, prefetchAhead: 1, prefetchBehind: 1, transportEpoch: 0 };
class LruMap {
  constructor(max) { this.max = max; this.map = new Map(); this.pins = new Set(); this.pinPrefixes = new Set(); }
  _touch(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
  }
  get(key) {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this._touch(key, val);
    return val;
  }
  set(key, val) {
    this._touch(key, val);
    this.evict();
  }
  has(key) { return this.map.has(key); }
  delete(key) { this.map.delete(key); this.pins.delete(key); }
  clear() { this.map.clear(); this.pins.clear(); this.pinPrefixes.clear(); }
  pin(key) { if (key != null) this.pins.add(key); }
  pinPrefix(prefix) { if (prefix) this.pinPrefixes.add(prefix); }
  clearPins() { this.pins.clear(); this.pinPrefixes.clear(); }
  isPinned(key) {
    if (this.pins.has(key)) return true;
    for (const p of this.pinPrefixes) { if (key.startsWith(p)) return true; }
    return false;
  }
  deleteMatching(fn) { for (const k of [...this.map.keys()]) if (fn(k)) this.delete(k); }
  evict() {
    while (this.map.size > this.max) {
      let dropped = false;
      for (const k of this.map.keys()) {
        if (this.isPinned(k)) continue;
        this.map.delete(k);
        dropped = true;
        break;
      }
      if (!dropped) break;
    }
  }
}
const decodeLru = new LruMap(AUDIO_CACHE.decodeMax);
const stretchLru = new LruMap(AUDIO_CACHE.stretchMax);
const peakLru = new LruMap(AUDIO_CACHE.peakMax);
const decodeInflight = new Map();

function peaksFor(id, name) { return peakLru.get(String(id)) || randPeaks(name); }
function stretchCacheKey(s, sig) { return `${AUDIO_CACHE.transportEpoch}:${s.id}:${sig}`; }
function invalidateStretchCache() {
  AUDIO_CACHE.transportEpoch++;
  stretchLru.clear();
  stretchInflight.clear();
  prefetchGen++;
  prefetchStretchQueue = [];
  invalidateDragExportCache();
  window.api.stretchCancel?.().catch(() => {});
}
function dropStretchForSound(id) {
  stretchLru.deleteMatching((k) => k.startsWith(`${AUDIO_CACHE.transportEpoch}:${id}:`));
}
function pinAudioIds(ids) {
  decodeLru.clearPins();
  stretchLru.clearPins();
  for (const id of ids) {
    if (id == null) continue;
    decodeLru.pin(String(id));
    stretchLru.pinPrefix(`${AUDIO_CACHE.transportEpoch}:${id}:`);
  }
}
function purgeAudioForSound(id) {
  const k = String(id);
  decodeLru.delete(k);
  peakLru.delete(k);
  dropStretchForSound(id);
}

const state = {
  folder: 'all', q: 'all', sort: 'add', sortDir: 'desc', search: '', tag: null,
  bpm: 140, root: null, qual: 'min', speed: 1, keyLock: true, connected: false, pluginConnected: false,
  dawName: null, bridgePlaying: false, bridgePpq: null, bridgePpqAt: 0, bridgeTimeInSamples: null,
  bridgeOverride: false, bridgeHostSr: 44100, bridgeBpm: null, bridgeTimeSig: [4, 4],
  playlistSync: false,
  previewVolume: 1,
  dawArmedId: null,
  playing: null, sel: null, searchFocus: false,
};
const lastMeta = { tags: [], root: 0, qual: 'maj', noKey: false, bpm: '', bars: '', folder: '' };
let keyDetectSeq = 0;
let stemKeyDetectSeq = 0;
let engine = { rubberband: false, persistent: false };
let rbWarned = false;

/* ---- undo / redo ---- */
const hist = { undo: [], redo: [], max: 50, busy: false };

function updateHistBtns() {
  const u = document.getElementById('undoBtn');
  const r = document.getElementById('redoBtn');
  if (u) u.disabled = hist.busy || !hist.undo.length;
  if (r) r.disabled = hist.busy || !hist.redo.length;
}
function pushHist(label, undo, redo) {
  hist.undo.push({ label, undo, redo });
  hist.redo = [];
  if (hist.undo.length > hist.max) hist.undo.shift();
  updateHistBtns();
}
async function runHist(stackFrom, stackTo, which) {
  if (hist.busy || !stackFrom.length) return;
  const act = stackFrom.pop();
  hist.busy = true;
  updateHistBtns();
  try {
    await act[which]();
    stackTo.push(act);
    toast(`${which === 'undo' ? 'Undid' : 'Redid'} <b>${act.label}</b>`);
  } catch (err) {
    stackFrom.push(act);
    toast(`${which === 'undo' ? 'Undo' : 'Redo'} failed — ${err.message}`);
  }
  hist.busy = false;
  invalidateStretchCache();
  await reloadLibrary();
  render();
  reprocessLive();
  schedulePrefetchAfterTransport();
  updateHistBtns();
}
async function doUndo() { await runHist(hist.undo, hist.redo, 'undo'); }
async function doRedo() { await runHist(hist.redo, hist.undo, 'redo'); }

function transportSnap() {
  return {
    bpm: state.bpm, root: state.root, qual: state.qual, keyLock: state.keyLock,
    connected: state.connected, pluginConnected: state.pluginConnected,
  };
}
function applyTransportSnap(snap) {
  state.bpm = snap.bpm;
  state.root = snap.root;
  state.qual = snap.qual;
  state.keyLock = snap.keyLock;
  state.connected = snap.connected;
  state.pluginConnected = snap.pluginConnected ?? false;
  invalidateStretchCache();
  renderKeyGrid();
  updateTransport();
  renderList();
}
function recordTransportHist(before, after, label) {
  if (before.bpm === after.bpm && before.root === after.root && before.qual === after.qual
    && before.keyLock === after.keyLock && before.connected === after.connected
    && (before.pluginConnected ?? false) === (after.pluginConnected ?? false)) return;
  pushHist(label,
    async () => applyTransportSnap(before),
    async () => applyTransportSnap(after));
}
function soundMetaFromApp(s) {
  if (!s) return null;
  return {
    id: s.id, name: s.name, keyRoot: s.root, keyQuality: s.qual, bpm: s.bpm, bars: s.bars,
    tags: [...(s.tags || [])], folderId: s.folder ?? null, folders: [...(s.folders || [])],
  };
}
async function applySoundMeta(meta) {
  await window.api.sounds.update(meta.id, {
    name: meta.name, keyRoot: meta.keyRoot, keyQuality: meta.keyQuality,
    bpm: meta.bpm, bars: meta.bars, tags: meta.tags, folderId: meta.folderId,
  });
  const snap = await window.api.sounds.snapshot(meta.id);
  const current = snap?.folder_ids || [];
  const target = [...new Set(meta.folders || [])];
  for (const fid of current) {
    if (!target.includes(fid)) await window.api.sounds.removeFromFolder(meta.id, fid);
  }
  for (const fid of target) {
    if (!current.includes(fid)) await window.api.sounds.addToFolder(meta.id, fid);
  }
}
function recordSoundMetaHist(before, after, label) {
  pushHist(label || 'Edit metadata',
    async () => applySoundMeta(before),
    async () => applySoundMeta(after));
}
function recordSoundDeleteHist(snap) {
  pushHist('Delete sound',
    async () => { await window.api.sounds.restore(snap); },
    async () => { await window.api.sounds.delete(snap.id); });
}
function recordFolderMembershipHist(sid, folderId, added, folderName) {
  const label = added ? `Add to ${folderName}` : `Remove from ${folderName}`;
  pushHist(label,
    async () => { if (added) await window.api.sounds.removeFromFolder(sid, folderId); else await window.api.sounds.addToFolder(sid, folderId); },
    async () => { if (added) await window.api.sounds.addToFolder(sid, folderId); else await window.api.sounds.removeFromFolder(sid, folderId); });
}
function recordClearFoldersHist(sid, beforeFolders) {
  pushHist('Remove from all folders',
    async () => { for (const fid of beforeFolders) await window.api.sounds.addToFolder(sid, fid); },
    async () => { await window.api.sounds.clearFolders(sid); });
}
function recordFolderDeleteHist(snap, removeSounds) {
  const label = removeSounds ? 'Delete folder and sounds' : 'Delete folder';
  pushHist(label,
    async () => { await window.api.folders.restore(snap); },
    async () => { await window.api.folders.delete(snap.folder.id, removeSounds); });
}
function recordFolderReorderHist(beforeIds, afterIds) {
  pushHist('Reorder folders',
    async () => { await window.api.folders.reorder(beforeIds); },
    async () => { await window.api.folders.reorder(afterIds); });
}
function recordFolderRenameHist(folderId, beforeName, afterName) {
  pushHist('Rename folder',
    async () => { await window.api.folders.rename(folderId, beforeName); },
    async () => { await window.api.folders.rename(folderId, afterName); });
}
function recordFavoriteHist(sid, before, after) {
  pushHist(after ? 'Favorite sound' : 'Unfavorite sound',
    async () => { await window.api.sounds.setFavorite(sid, before); },
    async () => { await window.api.sounds.setFavorite(sid, after); });
}

function warnRubberBandMissing() {
  if (rbWarned || engine.rubberband) return;
  rbWarned = true;
  toast('Stretch engine not built — playing <b>dry</b> audio. Run <b>npm run setup</b> in v2 for Rubber Band R3.');
}
let userSettings = { username: '', theme: 'default', surface: 'matte', darkMode: true, bgMotion: false, bgLiquid: false, bgSpaceParticles: false, bgSpaceDots: false, bgNebulaAurora: true, bgNebulaDots: true };

const THEMES = [
  { id: 'default', name: 'Default', desc: 'Cool grey · subtle blue', swatch: 'linear-gradient(135deg,#0c0d10 30%,#3a4048 55%,#2a4560 85%)' },
  { id: 'citrine', name: 'Citrine', desc: 'Warm gold & amber glow', swatch: 'linear-gradient(135deg,#6b4a08,#d4a017 45%,#f0c850 80%)' },
  { id: 'carnelian', name: 'Carnelian', desc: 'Coral, rose & amber', swatch: 'linear-gradient(135deg,#d44a8a,#ff7a45 50%,#ffb347)' },
  { id: 'jade', name: 'Jade', desc: 'Moss & earth green', swatch: 'linear-gradient(135deg,#3d8a52,#7cb868 55%,#a8c256)' },
  { id: 'amethyst', name: 'Amethyst', desc: 'Soft lilac & violet', swatch: 'linear-gradient(135deg,#9b7ad8,#c8a8e8 55%,#ddd0f5)' },
  { id: 'azurite', name: 'Azurite', desc: 'Azure blue & sky cyan', swatch: 'linear-gradient(135deg,#003d8f,#007fff 48%,#5ec8e8 88%)' },
  { id: 'garnet', name: 'Garnet', desc: 'Deep crimson & wine', swatch: 'linear-gradient(135deg,#4a0810,#a01828 55%,#d03040)' },
  { id: 'fluorite', name: 'Fluorite', desc: 'Space purple · teal grain', swatch: 'linear-gradient(135deg,#06060a 30%,#a855f7 58%,#2dd4bf 88%)' },
  { id: 'forge', name: 'Forge', desc: 'Output heat · teal connect', swatch: 'linear-gradient(135deg,#08080a 35%,#ee6b3d 68%,#6ecfc9 92%)' },
  { id: 'opal', name: 'Opal', desc: 'Periwinkle veil · sea-glass rose', swatch: 'linear-gradient(135deg,#141828 30%,#8b7fd4 58%,#e8a8c4 82%,#6ec4c4)' },
];
const SURFACES = [
  { id: 'matte', name: 'Matte', desc: 'Solid fills · flat layout' },
  { id: 'glass', name: 'Glossy', desc: 'Frosted blur · floating panels' },
  { id: 'studio', name: 'Studio', desc: 'Pro plugin · textures & depth' },
  { id: 'space', name: 'Space', desc: 'Output grain · reflective glass' },
  { id: 'nebula', name: 'Nebula', desc: 'Aurora + dot grid · mouse-reactive' },
];

/* ---- scoring (same as prototype) ---- */
const SQ2 = Math.SQRT2;
function bpmScore(sb, pb) { let r = sb / pb; while (r > SQ2) r /= 2; while (r < 1 / SQ2) r *= 2; return Math.min(Math.abs(Math.log2(r)) / 0.5, 1); }
function keyScoreForSound(s) {
  if (s?.root == null || state.root == null) return null;
  const target = keyShiftTarget(s);
  const goal = target ? target.root : state.root;
  let d = Math.abs(s.root - goal) % 12;
  d = Math.min(d, 12 - d);
  return d / 6;
}
function combined(s) { const b = bpmScore(s.bpm, state.bpm); const k = keyScoreForSound(s); const c = (k == null) ? b : (Math.max(b, k) * 0.62 + ((b + k) / 2) * 0.38); return { b, k, c }; }
function hue(c) { return 145 - c * 137; }
function dotColor(c) {
  const h = hue(c).toFixed(0);
  if (isDark()) return `hsl(${h}, ${Math.min(58, 38 + c * 30)}%, ${(44 - c * 5).toFixed(1)}%)`;
  return `hsl(${h}, ${(68 + c * 16).toFixed(0)}%, ${(46 - c * 4).toFixed(1)}%)`;
}
function isDark() { return document.documentElement.dataset.theme === 'dark'; }
function fitTintStops(c) {
  const h = hue(c).toFixed(0);
  if (isNebulaSurface()) {
    const sa = Math.min(52, 34 + c * 26);
    const sb = Math.max(22, sa - 18);
    return {
      c1: `hsla(${h}, ${sa}%, ${(14 - c * 2).toFixed(1)}%, 0.4)`,
      c2: `hsla(${h}, ${sb}%, ${(10 - c * 1.5).toFixed(1)}%, 0.1)`,
    };
  }
  if (isDark()) {
    const sa = Math.min(58, 38 + c * 30);
    const sb = Math.max(22, sa - 18);
    return {
      c1: `hsl(${h}, ${sa}%, ${(19 - c * 3).toFixed(1)}%)`,
      c2: `hsl(${h}, ${sb}%, ${(13 - c * 2).toFixed(1)}%)`,
    };
  }
  const s = 70 + c * 18;
  const s2 = Math.max(38, s - 26);
  return {
    c1: `hsl(${h}, ${s}%, ${(91 - c * 9).toFixed(1)}%)`,
    c2: `hsl(${h}, ${s2}%, ${(97.5 - c * 2.5).toFixed(1)}%)`,
  };
}
function fitLabel(o) { const base = o.c < 0.22 ? 'Clean — drag it straight in' : o.c < 0.45 ? 'Light processing' : o.c < 0.72 ? 'Moderate — preview first' : 'Heavy stretch — preview carefully'; return base + (o.k == null ? ' · no key, BPM only' : ''); }
function keyShiftActive() { return state.keyLock && state.root != null; }
function bridgeLinked() { return state.pluginConnected && !state.bridgeOverride; }
function previewProcessingActive() { return bridgeLinked() || keyShiftActive(); }
function rowAppearance(o) {
  if (!previewProcessingActive()) {
    return { cls: 'neutral', bg: '', dot: 'var(--ink-3)', tip: 'Native preview — original tempo and pitch' };
  }
  const { c1, c2 } = fitTintStops(o.c);
  return { cls: 'fit-tinted', bg: `--fit-tint-1:${c1};--fit-tint-2:${c2};`, dot: dotColor(o.c), tip: fitLabel(o) };
}

function seeded(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return () => { h += 0x6D2B79F5; let t = h; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function randPeaks(name) { const r = seeded(name); const n = 42, p = []; for (let i = 0; i < n; i++) { const e = Math.sin((i / n) * Math.PI); p.push(0.18 + (0.2 + 0.8 * e) * Math.pow(r(), 1.4) * 0.82); } return p; }
function fmtLen(s) { if (!s || s <= 0) return '—'; const m = Math.floor(s / 60), sec = Math.round(s % 60); return `${m}:${String(sec).padStart(2, '0')}`; }
/** Whole bars in 4/4 from clip length and BPM (nearest bar). */
function barsFromDuration(seconds, bpm) {
  if (!seconds || !bpm || bpm <= 0) return null;
  return Math.max(1, Math.round((seconds * bpm) / 240));
}

function loopBarsForSound(s) {
  if (!s) return null;
  if (s.bars && s.bars > 0) return s.bars;
  if (s.bpm && s.dur) return barsFromDuration(s.dur, s.bpm);
  return null;
}

function loopQuartersForSync(s, lengthFrames, sampleRate, bpm) {
  const loopBars = loopBarsForSound(s);
  const beatsPerBar = 4; // loops are authored/tagged as 4/4 bar grids
  if (loopBars != null && loopBars > 0) return loopBars * beatsPerBar;
  const rate = Number(bpm) || state.bridgeBpm || state.bpm;
  const sr = Number(sampleRate) || state.bridgeHostSr || 44100;
  if (lengthFrames > 0 && sr > 0 && rate > 0) {
    return lengthFrames * rate / (sr * 60);
  }
  return 0;
}

/** 1-based bar index within the loop (e.g. bar 10 in FL → bar 2 of an 8-bar loop). */
function loopBarIndexFromPpq(s, ppq, ctx = loopSyncCtx(s?.id)) {
  const bars = loopBarsForSound(s);
  if (!bars || bars <= 0 || ppq == null || !Number.isFinite(ppq)) return null;
  const frac = loopFracFromPpq(s, ppq, ctx);
  return 1 + (Math.floor(frac * bars) % bars);
}

/** Fraction through the loop (0–1) from DAW PPQ — matches uploaded PCM length at host BPM. */
function loopFracFromPpq(s, ppq, { lengthFrames, sampleRate, bpm, loopQuarters } = {}, timeSig = state.bridgeTimeSig) {
  if (ppq == null || !Number.isFinite(ppq)) return 0;
  const quarters = loopQuarters > 0
    ? loopQuarters
    : loopQuartersForSync(s, lengthFrames, sampleRate, bpm);
  if (quarters <= 0) return 0;
  const pos = ((ppq % quarters) + quarters) % quarters;
  return pos / quarters;
}

function extrapolatedBridgePpq() {
  if (!state.bridgePlaying || state.bridgePpq == null) return state.bridgePpq;
  const bpm = state.bridgeBpm || state.bpm;
  const elapsed = (performance.now() - state.bridgePpqAt) / 1000;
  return state.bridgePpq + elapsed * (bpm / 60);
}

function playlistSyncOn() {
  return state.playlistSync && bridgeLinked();
}

function dawSyncArmedOnly() {
  return playlistSyncOn() && !dawTransportPlaying();
}

function dawTransportPlaying() {
  return playlistSyncOn() && state.bridgePlaying;
}
/** True when length + BPM don't land on a clean bar boundary (tails, wrong BPM, etc.). */
function barsTimingMismatch(seconds, bpm, bars) {
  if (!seconds || seconds <= 0 || !bpm || bpm <= 0 || !bars || bars <= 0) return null;
  const exact = (seconds * bpm) / 240;
  const expectedSec = (bars * 240) / bpm;
  const errSec = Math.abs(seconds - expectedSec);
  const errBars = Math.abs(exact - bars);
  const mismatch = errBars > 0.06 || errSec > 0.1;
  return { mismatch, exact, errSec };
}
function isLoopItem(item) {
  return (item?.dur || 0) >= 4;
}

function freshImportMeta() {
  return { tags: [], root: 0, qual: 'maj', noKey: false, bpm: '', bars: '', folder: '' };
}

function setKeyDetectHint(text, tone = '') {
  const el = document.getElementById('keyDetectHint');
  if (!el) return;
  el.textContent = text || '';
  el.className = tone || '';
}

function setStemKeyDetectHint(text, tone = '') {
  const bpmEl = document.getElementById('stemBpmKeyDetectHint');
  const bpmWrap = document.getElementById('stemBpmKeyWrap');
  const bpmBelow = document.getElementById('stemBpmVizBelow');
  if (bpmEl) {
    bpmEl.textContent = text || '';
    if (bpmWrap) {
      bpmWrap.className = `stem-bpm-key-hint${tone ? ` ${tone}` : ''}`;
      bpmWrap.hidden = !text;
    }
    if (bpmBelow) bpmBelow.hidden = !text;
  }
  const verifyEl = document.getElementById('stemKeyDetectHint');
  const verifyWrap = verifyEl?.closest('.stem-key-detect-line');
  if (verifyEl) {
    verifyEl.textContent = text ? `— ${text}` : '';
    if (verifyWrap) verifyWrap.className = `stem-key-detect-line${tone ? ` ${tone}` : ''}`;
  }
}

function showKeySuggestion(result) {
  if (!result?.ok) {
    setKeyDetectHint(result?.error ? '— detect failed' : '', '');
    return;
  }
  const s = result.suggestion;
  if (!s) {
    setKeyDetectHint('— no tonal hint', 'low');
    return;
  }
  const tone = s.strength >= 0.72 ? 'ok' : 'low';
  setKeyDetectHint(
    `— likely ${s.minorLabel} ${s.minorPct}% · ${s.majorLabel} maj ${s.majorPct}%`,
    tone,
  );
}

async function detectKeyForPendingItem(item) {
  const seq = ++keyDetectSeq;
  setKeyDetectHint('— detecting…', 'detecting');
  let result;
  try {
    if (item.path) {
      result = await window.api.detectKey({ filePath: item.path });
    } else if (item.buffer) {
      result = await window.api.detectKey({ buffer: item.buffer });
    } else {
      const ab = await item.file.arrayBuffer();
      result = await window.api.detectKey({ buffer: ab });
    }
  } catch (err) {
    result = { ok: false, error: err.message || String(err) };
  }
  if (seq !== keyDetectSeq) return;
  if (!document.getElementById('scrim').classList.contains('show')) return;
  showKeySuggestion(result);
}

async function detectKeyForStemSession() {
  if (!stemSession) return;
  const wavPath = stemSession.tempPath
    || (stemSession.sourceExt === '.wav' ? stemSession.rawPath : null);
  const seq = ++stemKeyDetectSeq;
  if (!wavPath) {
    setStemKeyDetectHint(stemSession.sourceExt === '.mp3' ? 'Prepare loop for key hint' : '', '');
    return;
  }
  setStemKeyDetectHint('Detecting key…', 'detecting');
  let result;
  try {
    result = await window.api.detectKey({ filePath: wavPath });
  } catch (err) {
    result = { ok: false, error: err.message || String(err) };
  }
  if (seq !== stemKeyDetectSeq) return;
  if (!stemSession) return;
  if (!result?.ok) {
    setStemKeyDetectHint(result?.error ? 'Key detect failed' : '', '');
    return;
  }
  const s = result.suggestion;
  if (!s) {
    setStemKeyDetectHint('No clear key', 'low');
    return;
  }
  const tone = s.strength >= 0.72 ? 'ok' : 'low';
  setStemKeyDetectHint(
    `Key hint · likely ${s.minorLabel} ${s.minorPct}% · ${s.majorLabel} maj ${s.majorPct}%`,
    tone,
  );
}

function barsForItem(item, bpm) {
  const manual = parseInt(document.getElementById('fBars').value, 10);
  if (!isNaN(manual) && manual > 0) return manual;
  const auto = barsFromDuration(item?.dur, bpm);
  if (auto != null) return auto;
  return 4;
}
function syncAutoBars() {
  if (pending.length !== 1 || document.getElementById('fBars').readOnly) return;
  const bpm = parseInt(document.getElementById('fBpm').value, 10);
  if (isNaN(bpm) || bpm <= 0) return;
  const bars = barsFromDuration(pending[0].dur, bpm);
  if (bars != null) document.getElementById('fBars').value = bars;
}
function setBarsFieldMode(bulk, isLoop = false) {
  const fBars = document.getElementById('fBars');
  const hint = document.getElementById('barsHint');
  fBars.readOnly = bulk;
  if (hint) {
    hint.textContent = bulk
      ? '— per file from length'
      : '— auto from length when BPM is set';
  }
  if (bulk) {
    fBars.value = '';
    return;
  }
  syncAutoBars();
  const bpm = parseInt(document.getElementById('fBpm').value, 10);
  if (isNaN(bpm) || bpm <= 0) fBars.value = isLoop ? '' : fBars.value;
}

function mapSound(row) {
  const folderIds = row.folder_ids || (row.folder_id ? [row.folder_id] : []);
  return {
    id: row.id, name: row.name, folder: row.folder_id ?? folderIds[0] ?? null,
    folders: folderIds, root: row.key_root, qual: row.key_quality,
    bpm: row.bpm, bars: row.bars, tags: row.tags || [], fav: row.is_favorite,
    author: row.author || null,
    add: row.created_at, playedAt: row.last_played_at, filePath: row.file_path,
    lengthSeconds: row.length_seconds, peaks: peaksFor(row.id, row.name),
    _new: false,
  };
}

async function reloadLibrary() {
  folders = await window.api.folders.list();
  const rows = await window.api.sounds.list('all');
  sounds = rows.map(mapSound);
  const tags = await window.api.tags.list();
  tagRank = tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  tagLib.clear();
  tagRank.forEach((t) => tagLib.add(t));
  refreshStemFolderSelect();
}

function folderCover(f, i) { return f.cover_image_path || COVER_GRADS[i % COVER_GRADS.length]; }
function folderCount(id) { return sounds.filter((s) => (s.folders || []).includes(id)).length; }
function folderName(id) { const f = folders.find((x) => x.id === id); return f ? f.name : 'Unfiled'; }

/* ---- WAV decode ---- */
let actx = null;
let masterGain = null;
function AC() { if (!actx) actx = new AudioContext(); return actx; }
function clampPreviewVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}
function masterOut() {
  const ctx = AC();
  if (!masterGain) {
    masterGain = ctx.createGain();
    masterGain.gain.value = clampPreviewVolume(state.previewVolume);
    masterGain.connect(ctx.destination);
  }
  return masterGain;
}
function applyMasterVolume(v, { immediate = false } = {}) {
  state.previewVolume = clampPreviewVolume(v);
  const g = masterOut();
  const ctx = AC();
  if (immediate) {
    g.gain.cancelScheduledValues(ctx.currentTime);
    g.gain.setValueAtTime(state.previewVolume, ctx.currentTime);
  } else {
    g.gain.setTargetAtTime(state.previewVolume, ctx.currentTime, 0.012);
  }
}

async function readWavBuffer(ab, name) {
  try {
    const ctx = AC();
    const audio = await ctx.decodeAudioData(ab.slice(0));
    const ch = audio.getChannelData(0);
    const n = 42, peaks = [], block = Math.floor(ch.length / n) || 1;
    let mx = 0.0001;
    for (let i = 0; i < n; i++) { let m = 0; for (let j = 0; j < block; j++) { const v = Math.abs(ch[i * block + j] || 0); if (v > m) m = v; } peaks.push(m); if (m > mx) mx = m; }
    return { dur: audio.duration, peaks: peaks.map((p) => 0.14 + (p / mx) * 0.86), audioBuffer: audio };
  } catch (_) {
    return { dur: 0, peaks: randPeaks(name), audioBuffer: null };
  }
}

/** High-resolution min/max peaks for canvas waveforms (symmetric draw). */
function extractWavePeaks(audioBuffer, buckets, startFrac = 0, endFrac = 1) {
  const n = Math.max(32, Math.min(4096, Math.round(buckets)));
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const len = ch0.length;
  const s0 = Math.max(0, Math.min(1, startFrac));
  const s1 = Math.max(s0 + 1 / len, Math.min(1, endFrac));
  const i0 = Math.floor(s0 * len);
  const i1 = Math.min(len, Math.floor(s1 * len));
  const span = Math.max(1, i1 - i0);
  const block = span / n;
  const peaks = [];
  let mx = 0.0001;
  for (let i = 0; i < n; i++) {
    const start = i0 + Math.floor(i * block);
    const end = Math.min(i1, i0 + Math.floor((i + 1) * block));
    let min = 0;
    let max = 0;
    for (let j = start; j < end; j++) {
      let v = ch0[j];
      if (ch1) v = (v + ch1[j]) * 0.5;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    peaks.push({ min, max });
    const amp = Math.max(Math.abs(min), Math.abs(max));
    if (amp > mx) mx = amp;
  }
  const fullDur = audioBuffer.duration;
  return { peaks, max: mx, dur: fullDur * (s1 - s0), fullDur, viewStart: s0, viewEnd: s1 };
}

function stemWaveColors() {
  const s = getComputedStyle(document.documentElement);
  return {
    accent: s.getPropertyValue('--accent').trim() || '#6a7894',
    ink2: s.getPropertyValue('--ink-2').trim() || '#56565e',
    ink3: s.getPropertyValue('--ink-3').trim() || '#8c8c95',
    surface2: s.getPropertyValue('--surface-2').trim() || '#ececf0',
    border: s.getPropertyValue('--border').trim() || 'rgba(20,20,26,0.08)',
  };
}

function drawBarWaveform(canvas, waveData, {
  bpm = 0,
  showBarLabels = true,
  compact = false,
  labelPosition = 'top',
  viewStart = 0,
  viewEnd = 1,
  fullDur = null,
  regions = null,
  loopRegion = null,
  alignNudgeSec = 0,
  playheadSec = null,
  selectDraft = null,
} = {}) {
  if (!canvas || !waveData?.peaks?.length) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width * dpr));
  const h = Math.max(1, Math.floor(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  const { peaks, max: peakMax } = waveData;
  const cols = stemWaveColors();
  const fileDur = fullDur || waveData.fullDur || waveData.dur;
  const v0 = fullDur ? viewStart : (waveData.viewStart ?? 0);
  const v1 = fullDur ? viewEnd : (waveData.viewEnd ?? 1);
  const viewStartSec = fileDur * v0;
  const viewEndSec = fileDur * v1;
  const visibleSec = Math.max(0.0001, viewEndSec - viewStartSec);
  const timeToX = (t) => ((t - viewStartSec) / visibleSec) * w;

  const labelBand = (!compact && showBarLabels && bpm > 0)
    ? Math.round(15 * dpr)
    : 0;
  const waveH = h - labelBand;
  const padY = compact ? waveH * 0.1 : waveH * 0.08;
  const mid = waveH / 2;
  const ampH = (waveH - padY * 2) / 2;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cols.surface2;
  ctx.fillRect(0, 0, w, waveH);

  if (bpm > 0 && fileDur > 0) {
    const barSec = 240 / bpm;
    const barTime = (b) => b * barSec + alignNudgeSec;
    const barCount = Math.ceil((fileDur - alignNudgeSec) / barSec) + 1;
    const firstBar = Math.max(0, Math.floor((viewStartSec - alignNudgeSec) / barSec));
    const lastBar = Math.min(barCount, Math.ceil((viewEndSec - alignNudgeSec) / barSec) + 1);
    const dark = isDark();
    for (let b = firstBar; b < lastBar; b++) {
      const x0 = timeToX(barTime(b));
      const x1 = timeToX(Math.min(fileDur, barTime(b + 1)));
      const bw = x1 - x0;
      if (bw <= 0) continue;
      ctx.fillStyle = dark
        ? (b % 2 === 0 ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.065)')
        : (b % 2 === 0 ? 'rgba(128,140,180,0.07)' : 'rgba(128,140,180,0.14)');
      ctx.fillRect(x0, 0, bw, waveH);
    }
    ctx.strokeStyle = isDark()
      ? 'rgba(255,255,255,0.14)'
      : 'rgba(20,20,40,0.12)';
    ctx.lineWidth = Math.max(1, dpr * 0.6);
    for (let b = firstBar + 1; b < lastBar; b++) {
      const x = Math.round(timeToX(barTime(b))) + 0.5;
      if (x < 0 || x > w) continue;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, waveH);
      ctx.stroke();
    }
    const paintRegion = (reg, selected) => {
      const x0 = timeToX(barTime(reg.startBar));
      const x1 = timeToX(Math.min(fileDur, barTime(reg.startBar + reg.bars)));
      const rw = x1 - x0;
      if (rw <= 0) return;
      ctx.fillStyle = selected
        ? (dark ? 'rgba(120,150,255,0.32)' : 'rgba(95,124,255,0.28)')
        : (dark ? 'rgba(120,150,255,0.16)' : 'rgba(95,124,255,0.14)');
      ctx.fillRect(x0, 0, rw, waveH);
      ctx.strokeStyle = selected
        ? (dark ? 'rgba(160,180,255,0.55)' : 'rgba(70,100,220,0.45)')
        : (dark ? 'rgba(160,180,255,0.28)' : 'rgba(70,100,220,0.22)');
      ctx.lineWidth = Math.max(1, dpr * 0.8);
      ctx.strokeRect(x0 + 0.5, 0.5, rw - 1, waveH - 1);
      if (selected) {
        const handleW = Math.max(3, 3 * dpr);
        ctx.fillStyle = dark ? 'rgba(200,210,255,0.85)' : 'rgba(70,100,220,0.75)';
        ctx.fillRect(x0, 0, handleW, waveH);
        ctx.fillRect(x1 - handleW, 0, handleW, waveH);
      }
    };
    if (regions?.length) {
      for (const reg of regions) paintRegion(reg, !!reg.selected);
    }
    if (selectDraft) paintRegion(selectDraft, true);
    if (loopRegion) paintRegion({ ...loopRegion, selected: true }, true);
    if (showBarLabels && labelBand > 0) {
      const labelEvery = (() => {
        const avgBarW = (barSec / visibleSec) * w;
        if (avgBarW >= 22 * dpr) return 1;
        if (avgBarW >= 12 * dpr) return 2;
        if (avgBarW >= 7 * dpr) return 4;
        return 8;
      })();
      const fontSize = Math.max(8, Math.min(11, Math.round(9 * dpr)));
      ctx.fillStyle = cols.ink3;
      ctx.font = `600 ${fontSize}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const labelY = waveH + labelBand / 2;
      for (let b = firstBar; b < lastBar; b += labelEvery) {
        const cx = (timeToX(barTime(b)) + timeToX(Math.min(fileDur, barTime(b + 1)))) / 2;
        if (cx < 6 * dpr || cx > w - 6 * dpr) continue;
        ctx.fillText(String(b + 1), cx, labelY);
      }
      ctx.strokeStyle = isDark()
        ? 'rgba(255,255,255,0.1)'
        : 'rgba(20,20,40,0.1)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, waveH + 0.5);
      ctx.lineTo(w, waveH + 0.5);
      ctx.stroke();
    } else if (showBarLabels && labelPosition === 'top' && barCount <= 96) {
      const labelEvery = barCount > 48 ? 4 : barCount > 24 ? 2 : 1;
      const barW = w / (fileDur / barSec);
      ctx.fillStyle = cols.ink3;
      ctx.font = `${Math.max(9, Math.round(10 * dpr))}px Inter, system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let b = 0; b < barCount; b += labelEvery) {
        const cx = (b + 0.5) * barW;
        if (cx < 8 * dpr || cx > w - 8 * dpr) continue;
        ctx.fillText(String(b + 1), cx, 4 * dpr);
      }
    }
  }

  const n = peaks.length;
  const step = w / n;
  ctx.fillStyle = cols.accent;
  for (let i = 0; i < n; i++) {
    const { min, max: pMax } = peaks[i];
    const x = i * step;
    const y1 = mid - (pMax / peakMax) * ampH;
    const y2 = mid - (min / peakMax) * ampH;
    const barH = Math.max(1, y2 - y1);
    ctx.fillRect(x, y1, Math.max(1, step + 0.5), barH);
  }

  if (!compact) {
    ctx.strokeStyle = isDark()
      ? 'rgba(255,255,255,0.08)'
      : 'rgba(20,20,40,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid + 0.5);
    ctx.lineTo(w, mid + 0.5);
    ctx.stroke();
  }

  if (playheadSec != null && playheadSec >= viewStartSec && playheadSec <= viewEndSec) {
    const px = Math.round(timeToX(playheadSec)) + 0.5;
    ctx.strokeStyle = isDark() ? 'rgba(255,255,255,0.92)' : 'rgba(20,20,40,0.88)';
    ctx.lineWidth = Math.max(1.5, dpr * 1.1);
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, waveH);
    ctx.stroke();
  }
}

async function readWavFile(file) {
  const filePath = window.api.getFilePath(file);
  let ab;
  if (filePath) ab = await window.api.files.readBuffer(filePath);
  else ab = await file.arrayBuffer();
  const info = await readWavBuffer(ab, file.name);
  return {
    file, path: filePath || null, buffer: filePath ? null : ab,
    name: file.name.replace(/\.wav$/i, ''), ...info,
  };
}

async function importPendingItem(item, folderId, meta) {
  const payload = { ...meta, author: userSettings.username || meta.author };
  if (item.path) return window.api.import.add(item.path, folderId, payload);
  const buffer = item.buffer || await item.file.arrayBuffer();
  return window.api.import.addBuffer(buffer, item.file.name, folderId, payload);
}

async function ensureAudio(s) {
  const key = String(s.id);
  const hit = decodeLru.get(key);
  if (hit) {
    s.peaks = hit.peaks;
    return hit.buffer;
  }
  if (decodeInflight.has(key)) return decodeInflight.get(key);
  const job = (async () => {
    const ab = await window.api.files.readBuffer(s.filePath);
    const info = await readWavBuffer(ab, s.name);
    if (!info.audioBuffer) return null;
    decodeLru.set(key, { buffer: info.audioBuffer, peaks: info.peaks });
    peakLru.set(key, info.peaks);
    s.peaks = info.peaks;
    patchRowPeaks(s.id, info.peaks);
    return info.audioBuffer;
  })();
  decodeInflight.set(key, job);
  try { return await job; } finally { decodeInflight.delete(key); }
}

/* ---- lazy waveform peaks (only decode visible / nearby rows) ---- */
let peakObserver = null;
let peakQueue = [];
let peakQueueBusy = false;
const peakQueued = new Set();

function patchRowPeaks(id, peaks) {
  const row = rowEl(id);
  if (row) {
    const bars = waveBarsHTML(peaks);
    const base = row.querySelector('.wave-base');
    const accent = row.querySelector('.wave-accent-inner');
    if (base) base.innerHTML = bars;
    if (accent) accent.innerHTML = bars;
  }
  document.querySelectorAll(`[data-weave-line][data-sound-id="${id}"]`).forEach((line) => {
    patchWeaveWave(line.dataset.weaveLine, peaks);
  });
}

function queuePeakHydrate(id) {
  const key = String(id);
  if (peakLru.has(key) || peakQueued.has(key)) return;
  peakQueued.add(key);
  peakQueue.push(id);
  drainPeakQueue();
}

async function drainPeakQueue() {
  if (peakQueueBusy) return;
  peakQueueBusy = true;
  while (peakQueue.length) {
    const id = peakQueue.shift();
    peakQueued.delete(String(id));
    const s = sounds.find((x) => x.id === id);
    if (!s || peakLru.has(String(id))) continue;
    try { await ensureAudio(s); } catch (_) {}
  }
  peakQueueBusy = false;
}

function observeVisiblePeaks() {
  const root = document.getElementById('list');
  if (!root) return;
  if (!peakObserver) {
    peakObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        queuePeakHydrate(+e.target.dataset.id);
        peakObserver.unobserve(e.target);
      }
    }, { root, rootMargin: '120px 0px', threshold: 0 });
  }
  peakObserver.disconnect();
  root.querySelectorAll('.row').forEach((row) => {
    const id = +row.dataset.id;
    if (!peakLru.has(String(id))) peakObserver.observe(row);
  });
}

/* ---- sidebar ---- */
const SMART = [
  { id: 'all', label: 'All sounds', icon: 'grid' },
  { id: 'weave', label: 'Weave', icon: 'weave' },
  { id: 'stem-cutter', label: 'Stem Cutter', icon: 'wave' },
  { id: 'user', label: 'User', icon: 'user' },
  { id: 'favorites', label: 'Favorites', icon: 'star' },
];
function icon(n) {
  const m = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.8"/><rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.8"/><rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.8"/>',
    clock: '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8"/><path d="M12 7v5l3 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    play: '<path d="M7 5.5v13l11-6.5-11-6.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" fill="none"/>',
    user: '<circle cx="12" cy="8" r="3.5" stroke="currentColor" stroke-width="1.8"/><path d="M5 19c0-3.3 3.1-6 7-6s7 2.7 7 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    cut: '<path d="M8 4 5.5 6.5M16 4l2.5 2.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="6" cy="18" r="2.5" stroke="currentColor" stroke-width="1.8"/><circle cx="18" cy="18" r="2.5" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 8.5 15.5 15.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    wave: '<path d="M4 12V9M7 12V6M10 12v6M13 12V7M16 12v5M19 12V10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    weave: '<path d="M3 9c2.5-2 5-2 7.5 0s5 2 7.5 0M3 15c2.5-2 5-2 7.5 0s5 2 7.5 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M3 12c2.5 2 5 2 7.5 0s5-2 7.5 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".5"/>',
    star: '<path d="m12 3.5 2.6 5.27 5.82.85-4.21 4.1.99 5.8L12 17.27 6.99 19.5l.99-5.8-4.21-4.1 5.82-.85L12 3.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" fill="none"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none">${m[n] || m.grid}</svg>`;
}
function smartCount(id) {
  if (id === 'all') return sounds.length;
  if (id === 'weave') return weaveSlots.length || '—';
  if (id === 'stem-cutter') return '—';
  if (id === 'user') return userSettings.username ? '✓' : '—';
  return sounds.filter((s) => s.fav).length;
}
function renderSmart() {
  document.getElementById('smart').innerHTML = SMART.map((s) =>
    `<div class="smart-item ${state.folder === s.id ? 'active' : ''}" data-f="${s.id}">${icon(s.icon)}<span>${s.label}</span><span class="ct tnum">${smartCount(s.id)}</span></div>`).join('');
}
function starSvg() { return '<svg class="star" viewBox="0 0 24 24" fill="#FFD43B"><path d="m12 3.5 2.6 5.27 5.82.85-4.21 4.1.99 5.8L12 17.27 6.99 19.5l.99-5.8-4.21-4.1 5.82-.85L12 3.5Z"/></svg>'; }
function expSvg() { return '<svg viewBox="0 0 24 24" fill="none"><path d="M12 16V4m0 0L8 8m4-4 4 4" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>'; }
function photoSvg() { return '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="6" width="18" height="14" rx="2" stroke="#fff" stroke-width="1.8"/><circle cx="12" cy="13" r="3.2" stroke="#fff" stroke-width="1.8"/><path d="M8 6l1.2-2h5.6L16 6" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>'; }
function isSpaceSurface() { return document.documentElement.dataset.surface === 'space'; }
function isNebulaSurface() { return document.documentElement.dataset.surface === 'nebula'; }

function spaceFolderArtDataUri(seed) {
  const r = seeded(String(seed));
  const w = 280, h = 54;
  const bg = '#07070b';
  const ink = 'rgba(255,255,255,';
  const tint = r() > 0.5 ? 'rgba(168,100,255,0.14)' : 'rgba(72,220,205,0.12)';
  const type = Math.floor(r() * 7);
  let body = '';
  if (type === 0) {
    for (let i = 0; i < 56; i++) {
      const x = r() * w, y = r() * h, rad = 0.35 + r() * 1.1, op = 0.07 + r() * 0.24;
      body += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rad.toFixed(2)}" fill="${ink}${op.toFixed(3)})"/>`;
    }
  } else if (type === 1) {
    const cx = w * (0.32 + r() * 0.36), cy = h * 0.5;
    for (let i = 6; i >= 0; i--) {
      const sz = 6 + i * 6;
      body += `<rect x="${(cx - sz).toFixed(1)}" y="${(cy - sz * 0.42).toFixed(1)}" width="${(sz * 2).toFixed(1)}" height="${(sz * 0.84).toFixed(1)}" fill="none" stroke="${ink}${(0.05 + i * 0.028).toFixed(3)})" stroke-width="0.75"/>`;
    }
  } else if (type === 2) {
    for (let l = 0; l < 7; l++) {
      const y0 = 4 + l * 7;
      let d = `M0 ${y0}`;
      for (let x = 0; x <= w; x += 14) d += ` Q${(x + 7).toFixed(0)} ${(y0 + (r() - 0.5) * 5).toFixed(1)} ${(x + 14).toFixed(0)} ${y0}`;
      body += `<path d="${d}" fill="none" stroke="${ink}${(0.07 + l * 0.018).toFixed(3)})" stroke-width="0.65"/>`;
    }
  } else if (type === 3) {
    for (let i = 0; i < 16; i++) {
      const x = 16 + r() * (w - 32), y = 6 + r() * (h - 12), rad = 2.5 + r() * 10;
      body += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rad.toFixed(1)}" fill="${ink}0.035)"/>`;
      body += `<circle cx="${(x - rad * 0.28).toFixed(1)}" cy="${(y - rad * 0.32).toFixed(1)}" r="${(rad * 0.32).toFixed(1)}" fill="${ink}0.13)"/>`;
    }
  } else if (type === 4) {
    const bx = w * (0.28 + r() * 0.44), by = h * (0.35 + r() * 0.3);
    for (let i = 0; i < 28; i++) {
      const ang = (i / 28) * Math.PI * 2;
      const len = 10 + r() * 32;
      body += `<line x1="${bx.toFixed(1)}" y1="${by.toFixed(1)}" x2="${(bx + Math.cos(ang) * len).toFixed(1)}" y2="${(by + Math.sin(ang) * len).toFixed(1)}" stroke="${ink}${(0.05 + r() * 0.14).toFixed(3)})" stroke-width="0.55"/>`;
    }
    body += `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="2.2" fill="${ink}0.2)"/>`;
  } else if (type === 5) {
    for (let i = 0; i < 12; i++) {
      const x1 = r() * w, y1 = r() * h, x2 = r() * w, y2 = r() * h, x3 = r() * w, y3 = r() * h;
      body += `<polygon points="${x1.toFixed(0)},${y1.toFixed(0)} ${x2.toFixed(0)},${y2.toFixed(0)} ${x3.toFixed(0)},${y3.toFixed(0)}" fill="${ink}0.025)" stroke="${ink}0.09)" stroke-width="0.5"/>`;
    }
  } else {
    for (let i = 0; i < 6; i++) {
      const cx = r() * w, cy = r() * h, rx = 18 + r() * 48, ry = 3 + r() * 14, rot = r() * 50 - 25;
      body += `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" fill="${tint}" transform="rotate(${rot.toFixed(1)} ${cx.toFixed(1)} ${cy.toFixed(1)})"/>`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="rgba(255,255,255,0.11)"/><stop offset="38%" stop-color="rgba(255,255,255,0)"/><stop offset="72%" stop-color="rgba(255,255,255,0)"/><stop offset="100%" stop-color="rgba(255,255,255,0.05)"/></linearGradient></defs><rect width="100%" height="100%" fill="${bg}"/>${body}<rect width="100%" height="100%" fill="url(#g)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function folderBg(f, i) {
  if (f.cover_url) return `background-image:url('${f.cover_url}')`;
  if (isSpaceSurface()) return `background-image:url("${spaceFolderArtDataUri(f.id ?? f.name ?? i)}")`;
  return `background:${folderCover(f, i)}`;
}
function foldersInOrder() {
  return [...folders].sort((a, b) => (a.sort_order - b.sort_order) || a.name.localeCompare(b.name));
}
function renderFolders() {
  const sorted = foldersInOrder();
  const portal = isSpaceSurface();
  document.getElementById('folders').innerHTML = sorted.map((f, i) =>
    `<div class="folder ${String(state.folder) === String(f.id) ? 'active' : ''}" data-f="${f.id}" data-folder-id="${f.id}" draggable="true">
      <div class="cover" style="${folderBg(f, i)}"></div><div class="gloss"></div>
      ${f.is_favorite ? starSvg() : ''}
      <div class="cover-btn" title="Set cover photo" data-cover="${f.id}">${photoSvg()}</div>
      <div class="exp" title="Export pack" data-exp="${f.id}">${expSvg()}</div>
      <div class="meta"><div class="fname">${f.name}</div>${portal ? '<div class="fchev" aria-hidden="true">›</div>' : ''}</div>
      <div class="fcount tnum">${folderCount(f.id)} sounds</div>
    </div>`).join('');
}

let folderDragId = null;
let skipFolderClick = false;
function setupFolderDragDrop() {
  const el = document.getElementById('folders');
  if (!el || el._dragBound) return;
  el._dragBound = true;
  el.addEventListener('dragstart', (e) => {
    if (e.target.closest('[data-cover],[data-exp]')) { e.preventDefault(); return; }
    const folder = e.target.closest('.folder');
    if (!folder) return;
    folderDragId = +folder.dataset.f;
    folder.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(folderDragId));
  });
  el.addEventListener('dragover', (e) => {
    const folder = e.target.closest('.folder');
    if (!folder || +folder.dataset.f === folderDragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.querySelectorAll('.folder.drag-over').forEach((n) => n.classList.remove('drag-over'));
    folder.classList.add('drag-over');
  });
  el.addEventListener('dragleave', (e) => {
    const folder = e.target.closest('.folder');
    if (folder && !folder.contains(e.relatedTarget)) folder.classList.remove('drag-over');
  });
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    const folder = e.target.closest('.folder');
    el.querySelectorAll('.folder.drag-over,.folder.dragging').forEach((n) => {
      n.classList.remove('drag-over', 'dragging');
    });
    if (!folder || folderDragId == null) return;
    const dropId = +folder.dataset.f;
    const dragId = folderDragId;
    folderDragId = null;
    if (dragId === dropId) return;
    const ids = foldersInOrder().map((f) => f.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(dropId);
    if (from < 0 || to < 0) return;
    const beforeOrder = [...ids];
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    skipFolderClick = true;
    await window.api.folders.reorder(ids);
    recordFolderReorderHist(beforeOrder, ids);
    folders = await window.api.folders.list();
    renderFolders();
  });
  el.addEventListener('dragend', () => {
    el.querySelectorAll('.folder.dragging,.folder.drag-over').forEach((n) => {
      n.classList.remove('dragging', 'drag-over');
    });
    folderDragId = null;
    setTimeout(() => { skipFolderClick = false; }, 0);
  });
}

let dragExportCache = new Map();
function dragCacheKey(s) {
  return `${s.id}:${processSig(s).sig}`;
}
function invalidateDragExportCache() {
  dragExportCache.clear();
  weaveDragExportCache.clear();
  document.querySelectorAll('.row.drag-ready').forEach((r) => r.classList.remove('drag-ready'));
}
function dragPayloadFor(s) {
  const { tempo, semis } = processSig(s);
  const stretched = bridgeLinked() && s.bpm;
  const exportBpm = stretched ? Math.round(state.bpm) : Math.round(s.bpm || 0);
  const target = keyShiftTarget(s);
  return {
    soundId: s.id,
    filePath: s.filePath,
    baseName: s.name,
    exportBpm,
    keyRoot: target ? target.root : s.root,
    keyQual: target ? target.qual : s.qual,
    bars: s.bars || null,
    timeRatio: tempo,
    pitchScale: Math.pow(2, semis / 12),
  };
}
async function ensureDragExport(s) {
  if (!s?.filePath) return null;
  const key = dragCacheKey(s);
  const hit = dragExportCache.get(key);
  if (hit?.path) return hit.path;
  if (hit?.promise) return hit.promise;
  const promise = window.api.sounds.prepareDrag(dragPayloadFor(s)).then((filePath) => {
    dragExportCache.set(key, { path: filePath, promise: null });
    rowEl(s.id)?.classList.add('drag-ready');
    return filePath;
  }).catch((err) => {
    dragExportCache.delete(key);
    console.error('[drag]', err);
    return null;
  });
  dragExportCache.set(key, { path: null, promise });
  return promise;
}
function prefetchDragExports(list) {
  const src = list || activeSet();
  [...src].sort((a, b) => combined(a).c - combined(b).c).slice(0, 48)
    .forEach((s) => { ensureDragExport(s).catch(() => {}); });
}
function isRowDragBlocked(target) {
  return !!target.closest('[data-play],[data-tag],[data-rowmenu],.rowact,.tag,.wave');
}
function setupSoundRowDrag() {
  const list = document.getElementById('list');
  if (!list || list._soundDragBound) return;
  list._soundDragBound = true;

  list.addEventListener('mousedown', (e) => {
    if (e.target.closest('[data-rowmenu],.rowact')) e.stopPropagation();
  });

  list.addEventListener('mouseenter', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    const s = sounds.find((x) => x.id === +row.dataset.id);
    if (s) ensureDragExport(s).catch(() => {});
  }, true);

  list.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.row');
    if (!row || isRowDragBlocked(e.target)) { e.preventDefault(); return; }
    const id = +row.dataset.id;
    const s = sounds.find((x) => x.id === id);
    if (!s?.filePath) { e.preventDefault(); return; }
    e.preventDefault();
    const key = dragCacheKey(s);
    const cachedPath = dragExportCache.get(key)?.path || null;
    const result = window.api.sounds.beginFileDrag({ ...dragPayloadFor(s), cachedPath });
    if (result?.ok && result.path) {
      dragExportCache.set(key, { path: result.path, promise: null });
      row.classList.add('drag-ready', 'dragging');
      return;
    }
    if (result?.needAsync) {
      ensureDragExport(s);
      toast('Preparing stretched WAV… drag again when the row shows <b>drag-ready</b>');
      return;
    }
    toast(`Drag failed — ${result?.error || 'unknown error'}`);
  });

  list.addEventListener('dragend', () => {
    document.querySelectorAll('.row.dragging').forEach((r) => r.classList.remove('dragging'));
  });
}

/* ---- cover crop ---- */
const COVER_AR = 16 / 3;
const COVER_OUT = { w: 960, h: 180 };
let crop = null;
let coverPickId = null;

function openCoverPicker(folderId) {
  coverPickId = folderId;
  document.getElementById('coverPhotoInput').click();
}

function closeCropModal() {
  document.getElementById('cropScrim').hidden = true;
  if (crop?.url) URL.revokeObjectURL(crop.url);
  crop = null;
  coverPickId = null;
  const sub = document.querySelector('.crop-sub');
  if (sub) sub.textContent = 'Drag the frame to choose your crop · scroll to resize';
}

function cropSourceRect() {
  const { fitScale, dispX, dispY, boxX, boxY, boxW, boxH } = crop;
  return {
    sx: (boxX - dispX) / fitScale,
    sy: (boxY - dispY) / fitScale,
    sw: boxW / fitScale,
    sh: boxH / fitScale,
  };
}

function clampCropBox() {
  if (!crop) return;
  crop.boxX = Math.max(crop.dispX, Math.min(crop.dispX + crop.dispW - crop.boxW, crop.boxX));
  crop.boxY = Math.max(crop.dispY, Math.min(crop.dispY + crop.dispH - crop.boxH, crop.boxY));
}

function resizeCropBox(factor) {
  const c = crop;
  const cx = c.boxX + c.boxW / 2;
  const cy = c.boxY + c.boxH / 2;
  let nw = c.boxW * factor;
  let nh = nw / COVER_AR;
  if (nh > c.dispH) { nh = c.dispH; nw = nh * COVER_AR; }
  if (nw > c.dispW) { nw = c.dispW; nh = nw / COVER_AR; }
  const minW = Math.min(c.dispW, c.dispH * COVER_AR) * 0.2;
  if (nw < minW) { nw = minW; nh = nw / COVER_AR; }
  c.boxW = nw;
  c.boxH = nh;
  c.boxX = cx - nw / 2;
  c.boxY = cy - nh / 2;
  clampCropBox();
}

function updateCropDom() {
  if (!crop) return;
  const imgEl = document.getElementById('cropImg');
  imgEl.src = crop.url;
  imgEl.style.left = `${crop.dispX}px`;
  imgEl.style.top = `${crop.dispY}px`;
  imgEl.style.width = `${crop.dispW}px`;
  imgEl.style.height = `${crop.dispH}px`;
  const box = document.getElementById('cropBox');
  box.style.left = `${crop.boxX}px`;
  box.style.top = `${crop.boxY}px`;
  box.style.width = `${crop.boxW}px`;
  box.style.height = `${crop.boxH}px`;
}

function initCropLayout() {
  const stage = document.getElementById('cropStage');
  const stageW = stage.clientWidth;
  const stageH = stage.clientHeight;
  const { img } = crop;
  const fitScale = Math.min(stageW / img.naturalWidth, stageH / img.naturalHeight);
  const dispW = img.naturalWidth * fitScale;
  const dispH = img.naturalHeight * fitScale;
  const dispX = (stageW - dispW) / 2;
  const dispY = (stageH - dispH) / 2;
  let boxW = dispW;
  let boxH = boxW / COVER_AR;
  if (boxH > dispH) { boxH = dispH; boxW = boxH * COVER_AR; }
  const boxX = dispX + (dispW - boxW) / 2;
  const boxY = dispY + (dispH - boxH) / 2;
  Object.assign(crop, { stageW, stageH, fitScale, dispX, dispY, dispW, dispH, boxX, boxY, boxW, boxH, drag: null });
  updateCropDom();
}

function openCropModal(img, url, meta = {}) {
  crop = { img, url, isGif: !!meta.isGif, file: meta.file || null, filePath: meta.filePath || null };
  const sub = document.querySelector('.crop-sub');
  if (sub) {
    sub.textContent = crop.isGif
      ? 'Drag the frame · scroll to resize · GIF stays animated'
      : 'Drag the frame to choose your crop · scroll to resize';
  }
  document.getElementById('cropScrim').hidden = false;
  requestAnimationFrame(initCropLayout);
}

function isGifFile(f) {
  return /\.gif$/i.test(f.name) || f.type === 'image/gif';
}

async function saveCoverResult(id, coverUrl) {
  const f = folders.find((x) => x.id === id);
  if (f) f.cover_url = coverUrl + (coverUrl.includes('?') ? '&' : '?') + 't=' + Date.now();
  renderFolders();
}

function onCoverFile(file) {
  if (!file || !coverPickId) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  const meta = {
    isGif: isGifFile(file),
    file,
    filePath: window.api.getFilePath(file) || null,
  };
  img.onload = () => openCropModal(img, url, meta);
  img.onerror = () => { URL.revokeObjectURL(url); toast('Could not load that image'); };
  img.src = url;
}

async function saveCropCover() {
  if (!crop || coverPickId == null) return;
  const id = coverPickId;
  const rect = cropSourceRect();
  try {
    let r;
    if (crop.isGif) {
      const payload = { folderId: id, crop: rect };
      if (crop.filePath) payload.srcPath = crop.filePath;
      else if (crop.file) payload.buffer = await crop.file.arrayBuffer();
      else throw new Error('Could not read GIF file');
      r = await window.api.folders.setCoverAnimatedCrop(payload);
      toast('Animated cover saved — <b>plays on the folder bar</b>');
    } else {
      const out = document.createElement('canvas');
      out.width = COVER_OUT.w;
      out.height = COVER_OUT.h;
      out.getContext('2d').drawImage(crop.img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, COVER_OUT.w, COVER_OUT.h);
      const blob = await new Promise((res) => out.toBlob(res, 'image/jpeg', 0.9));
      r = await window.api.folders.setCoverBuffer(id, await blob.arrayBuffer(), '.jpg');
      toast('Cover updated');
    }
    await saveCoverResult(id, r.cover_url);
    closeCropModal();
  } catch (err) { toast('Cover failed — ' + err.message); }
}

(function bindCropUi() {
  const stage = document.getElementById('cropStage');
  const box = document.getElementById('cropBox');
  box.addEventListener('pointerdown', (e) => {
    if (!crop) return;
    crop.drag = { px: e.clientX, py: e.clientY, bx: crop.boxX, by: crop.boxY };
    box.setPointerCapture(e.pointerId);
    box.classList.add('dragging');
    e.preventDefault();
    e.stopPropagation();
  });
  box.addEventListener('pointermove', (e) => {
    if (!crop?.drag) return;
    crop.boxX = crop.drag.bx + (e.clientX - crop.drag.px);
    crop.boxY = crop.drag.by + (e.clientY - crop.drag.py);
    clampCropBox();
    updateCropDom();
  });
  box.addEventListener('pointerup', () => { if (crop) crop.drag = null; box.classList.remove('dragging'); });
  box.addEventListener('lostpointercapture', () => { if (crop) crop.drag = null; box.classList.remove('dragging'); });
  stage.addEventListener('wheel', (e) => {
    if (!crop) return;
    e.preventDefault();
    resizeCropBox(e.deltaY < 0 ? 1.06 : 1 / 1.06);
    updateCropDom();
  }, { passive: false });
  window.addEventListener('resize', () => { if (crop && !document.getElementById('cropScrim').hidden) initCropLayout(); });
  document.getElementById('coverPhotoInput').addEventListener('change', () => {
    const f = document.getElementById('coverPhotoInput').files[0];
    document.getElementById('coverPhotoInput').value = '';
    onCoverFile(f);
  });
  document.getElementById('cropX').addEventListener('click', closeCropModal);
  document.getElementById('cropCancel').addEventListener('click', closeCropModal);
  document.getElementById('cropSave').addEventListener('click', () => saveCropCover());
  document.getElementById('cropScrim').addEventListener('mousedown', (e) => { if (e.target.id === 'cropScrim') closeCropModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.getElementById('cropScrim').hidden) closeCropModal();
  });
})();

/* ---- list ---- */
function activeSet() {
  let arr = sounds.slice();
  const f = state.folder;
  if (f === 'favorites') arr = arr.filter((s) => s.fav);
  else if (f === 'user' || f === 'stem-cutter' || f === 'weave') arr = [];
  else if (f !== 'all' && f !== 'user') arr = arr.filter((s) => (s.folders || []).includes(Number(f)));
  if (state.q !== 'all') arr = arr.filter((s) => s.qual === state.q);
  if (state.tag) arr = arr.filter((s) => s.tags.some((t) => tagEq(t, state.tag)));
  if (state.search) {
    const q = state.search.toLowerCase();
    arr = arr.filter((s) => s.name.toLowerCase().includes(q) || s.tags.some((t) => t.includes(q))
      || (s.author && s.author.toLowerCase().includes(q))
      || (s.root != null && (NOTES[s.root].toLowerCase() + ' ' + s.qual).includes(q)) || String(s.bpm).includes(q));
  }
  const srt = state.sort;
  const mul = state.sortDir === 'asc' ? 1 : -1;
  if (srt === 'add') arr.sort((a, b) => mul * (a.add - b.add));
  else if (srt === 'bpm') arr.sort((a, b) => mul * (a.bpm - b.bpm));
  else if (srt === 'key') arr.sort((a, b) => {
    const ar = a.root == null ? 99 : a.root;
    const br = b.root == null ? 99 : b.root;
    if (ar !== br) return mul * (ar - br);
    return mul * a.qual.localeCompare(b.qual);
  });
  else if (srt === 'name') arr.sort((a, b) => mul * a.name.localeCompare(b.name));
  else if (srt === 'author') arr.sort((a, b) => mul * (a.author || '').localeCompare(b.author || ''));
  else if (srt === 'fit') arr.sort((a, b) => mul * (combined(a).c - combined(b).c));
  else if (srt === 'played') arr.sort((a, b) => mul * ((a.playedAt || 0) - (b.playedAt || 0)));
  return arr;
}
function waveBarsHTML(peaks) {
  return peaks.map((p) => `<div class="bar" style="height:${(p * 100).toFixed(0)}%"></div>`).join('');
}
function waveHTML(s) {
  const bars = waveBarsHTML(s.peaks);
  return `<div class="wave" draggable="false" title="Click to seek"><div class="wave-base">${bars}</div><div class="wave-accent"><div class="wave-accent-inner">${bars}</div></div><div class="ticks"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><span class="ph"></span></div>`;
}
function keyHTML(s) {
  if (s.root == null) return `<div class="keybadge nokey"><span class="pill">No key</span></div>`;
  return `<div class="keybadge"><span class="pill tnum">${NOTES[s.root]}<span style="font-weight:500;color:var(--ink-2);font-size:10px"> ${s.qual}</span></span></div>`;
}
async function toggleFavorite(id) {
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  const before = !!s.fav;
  const after = !before;
  try {
    await window.api.sounds.setFavorite(id, after);
  } catch (err) {
    toast('Could not update favorite — ' + err.message);
    return;
  }
  recordFavoriteHist(id, before, after);
  s.fav = after;
  renderSmart();
  renderList();
  toast(after ? 'Added to <b>Favorites</b>' : 'Removed from <b>Favorites</b>');
}

function actHTML(s) {
  return `<div class="rowact" draggable="false"><button type="button" class="menu-btn" draggable="false" data-rowmenu="${s.id}" title="Sound menu"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/></svg></button></div>`;
}
function renderList() {
  const arr = activeSet();
  const list = document.getElementById('list');
  if (!arr.length) { list.innerHTML = '<div class="empty">Nothing here yet. Drop a WAV above to add your first sound.</div>'; return; }
  list.innerHTML = arr.map((s) => {
    const o = combined(s);
    const ap = rowAppearance(o);
    const playing = state.playing === s.id;
    const loading = playing && playLoadingId === s.id;
    const secs = (s.bars * 4 * 60 / Math.max(s.bpm, 1)) / state.speed;
    return `<div class="row ${ap.cls} ${playing ? 'playing' : ''} ${loading ? 'loading' : ''} ${state.sel === s.id ? 'selected' : ''} ${s._new ? 'justadded' : ''}" data-id="${s.id}" draggable="true" title="Drag to DAW — stretched to project BPM/key" style="${ap.bg}--dur:${secs.toFixed(2)}s">
      <div class="play ${loading ? 'loading' : ''}" draggable="false" data-play="${s.id}" title="${playBtnTitle(s.id)}">${playBtnHTML(s.id)}</div>
      ${waveHTML(s)}<div class="meta-col"><div class="sname">${s.name}</div><div class="tags">${s.tags.map((t) => `<span class="tag ${state.tag && tagEq(state.tag, t) ? 'activef' : ''}" data-tag="${t}">${t}</span>`).join('')}</div></div>
      <div class="author-col"><span class="author-pill" title="Author">${s.author || '—'}</span></div>
      ${keyHTML(s)}<div class="bpmbadge tnum">${s.bpm}<small>BPM</small></div>
      <div class="fit"><div class="dot" style="background:${ap.dot}" title="${ap.tip}"></div></div>${actHTML(s)}</div>`;
  }).join('');
  arr.forEach((s) => { s._new = false; });
  if (state.playing && cur) {
    const ctx = AC();
    const el = (ctx.currentTime - cur.startTime) * effRate();
    requestAnimationFrame(() => setPlayhead(((cur.startOffset + el) % cur.dur) / cur.dur));
  }
  if (state.sel != null) schedulePrefetchWindow(state.sel);
  observeVisiblePeaks();
  prefetchDragExports(arr);
}

/* ---- transport ---- */
const PIANO_WHITE = [0, 2, 4, 5, 7, 9, 11];
const PIANO_BLACK = [1, 3, 6, 8, 10];
const WHITE_NAMES = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];

function renderKeyGrid() {
  const el = document.getElementById('keyGrid');
  el.innerHTML = `
    <div class="piano-blacks">${PIANO_BLACK.map((i) =>
    `<button type="button" class="pk black${state.root === i ? ' on' : ''}" data-note="${i}">${NOTES[i]}</button>`
  ).join('')}</div>
    <div class="piano-whites">${PIANO_WHITE.map((i, idx) =>
    `<button type="button" class="pk white${state.root === i ? ' on' : ''}" data-note="${i}">${WHITE_NAMES[idx]}</button>`
  ).join('')}</div>`;
  document.querySelectorAll('#keyPop [data-pq]').forEach((b) => b.classList.toggle('on', b.dataset.pq === state.qual));
  const clear = document.getElementById('keyClear');
  if (clear) clear.classList.toggle('on', state.root == null);
}
const KNOB_POINTER_ANGLES = { 0.5: -135, 1: 0, 2: 135 };
function updateKnobVisual() {
  const ang = KNOB_POINTER_ANGLES[state.speed];
  const pointer = document.getElementById('knobPointer');
  if (pointer) pointer.style.transform = `rotate(${ang}deg)`;
}
function updateVolKnobVisual() {
  const ang = -135 + state.previewVolume * 270;
  const pointer = document.getElementById('volKnobPointer');
  if (pointer) pointer.style.transform = `rotate(${ang}deg)`;
  const lbl = document.getElementById('volLbl');
  if (lbl) lbl.textContent = `${Math.round(state.previewVolume * 100)}%`;
}
function updateTransport() {
  document.getElementById('keyVal').textContent = state.root == null ? 'No key' : `${NOTES[state.root]} ${state.qual}`;
  document.getElementById('bpmVal').innerHTML = `${state.bpm}<small> BPM</small>`;
  updateKnobVisual();
  updateVolKnobVisual();
  document.getElementById('speedLbl').textContent = state.speed + '×';
  document.getElementById('keyLock').classList.toggle('on', state.keyLock);
  document.getElementById('keyLock')?.setAttribute('aria-pressed', state.keyLock ? 'true' : 'false');
  updateConn();
  updateTransportPlayback();
}
function updateTransportPlayback() {
  const playBtn = document.getElementById('transportPlay');
  const rwBtn = document.getElementById('transportRewind');
  const ffBtn = document.getElementById('transportForward');
  if (!playBtn) return;
  if (isWeaveView()) {
    const canPlay = weaveSlots.some((s) => s.tag?.trim());
    playBtn.disabled = weaveLoading || !canPlay;
    playBtn.classList.toggle('playing', weavePlaying);
    playBtn.innerHTML = weavePlaying ? PAUSE_ICON : PLAY_ICON;
    playBtn.title = weaveLoading ? 'Loading…' : (weavePlaying ? 'Pause weave' : 'Play weave');
    playBtn.setAttribute('aria-label', weavePlaying ? 'Pause' : 'Play');
    playBtn.setAttribute('aria-pressed', weavePlaying ? 'true' : 'false');
    if (rwBtn) {
      rwBtn.disabled = !weavePlaying;
      rwBtn.title = 'Restart weave';
    }
    if (ffBtn) {
      ffBtn.disabled = true;
      ffBtn.title = 'Next sound';
    }
    return;
  }
  const playing = state.playing != null;
  const canPlay = playing || state.sel != null;
  const dawOnly = dawSyncArmedOnly();
  playBtn.disabled = !canPlay || dawOnly;
  playBtn.classList.toggle('playing', playing);
  playBtn.innerHTML = playing ? PAUSE_ICON : PLAY_ICON;
  playBtn.title = dawOnly
    ? 'Playlist sync — press play in your DAW'
    : (playing ? 'Pause' : (state.sel != null ? 'Play selected' : 'Select a sound to play'));
  playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  const arr = activeSet();
  const curId = transportCurrentId();
  const curIdx = curId == null ? -1 : arr.findIndex((s) => s.id === curId);
  if (rwBtn) {
    rwBtn.disabled = curIdx < 0;
    rwBtn.title = curIdx > 0
      ? 'Restart — press again quickly for previous'
      : 'Restart';
  }
  if (ffBtn) {
    ffBtn.disabled = curIdx < 0 ? arr.length === 0 : curIdx >= arr.length - 1;
    ffBtn.title = 'Next sound';
  }
}
function transportCurrentId() {
  return state.playing ?? state.sel;
}
function transportSeekToStart() {
  if (dawTransportPlaying()) return;
  const id = transportCurrentId();
  if (id == null) return;
  if (state.playing === id && cur) seekTo(0);
}
async function transportGoToTrack(delta) {
  const arr = activeSet();
  if (!arr.length) return false;
  const curId = transportCurrentId();
  let i = curId == null ? (delta > 0 ? -1 : arr.length) : arr.findIndex((s) => s.id === curId);
  if (i < 0) i = delta > 0 ? -1 : arr.length;
  const j = i + delta;
  if (j < 0 || j >= arr.length) return false;
  const next = arr[j];
  const wasPlaying = state.playing != null && !dawSyncArmedOnly();
  transportRewindAt = 0;
  selectSample(next.id);
  document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  if (wasPlaying) await beginPlay(next.id, 0);
  return true;
}
function transportRewind() {
  if (isWeaveView()) {
    if (weavePlaying) void weavePlayAt(0);
    return;
  }
  const now = Date.now();
  if (now - transportRewindAt < TRANSPORT_REWIND_PREV_MS) {
    transportRewindAt = 0;
    void transportGoToTrack(-1);
    return;
  }
  transportRewindAt = now;
  transportSeekToStart();
}
async function transportForward() {
  await transportGoToTrack(1);
}
function clearSampleSelection({ stopPlayback = true } = {}) {
  const id = state.sel;
  if (id == null) return;
  state.sel = null;
  updateRowSelection();
  if (stopPlayback && state.playing === id) void beginPlay(id);
  updateTransportPlayback();
}
function selectSample(id) {
  transportRewindAt = 0;
  state.sel = id;
  if (playlistSyncOn()) {
    state.dawArmedId = id;
    schedulePrefetchWindow(id);
    const s = sounds.find((x) => x.id === id);
    if (s) void currentProcessed(s, { background: true });
  }
  updateRowSelection();
  updateTransportPlayback();
}
function transportTogglePlay() {
  if (isWeaveView()) {
    weaveTogglePlay();
    return;
  }
  if (dawSyncArmedOnly()) return;
  if (state.playing != null) {
    void beginPlay(state.playing);
    return;
  }
  if (state.sel != null) void beginPlay(state.sel);
}
function updatePlaylistSyncUi() {
  const el = document.getElementById('playlistSync');
  if (!el) return;
  const linked = bridgeLinked();
  el.classList.toggle('on', linked && state.playlistSync);
  el.classList.toggle('dim', !linked);
  el.disabled = !linked;
  const sub = document.getElementById('playlistSyncSub');
  if (sub) {
    if (!linked) sub.textContent = 'needs Connect';
    else if (state.playlistSync) {
      const armed = state.dawArmedId ?? state.playing;
      if (armed != null && state.bridgePpq != null) {
        const s = sounds.find((x) => x.id === armed);
        const bar = s ? loopBarIndexFromPpq(s, state.bridgePpq, loopSyncCtx(armed)) : null;
        sub.textContent = bar != null ? `on · bar ${bar}` : 'on';
      } else sub.textContent = 'on';
    }
    else sub.textContent = 'off';
  }
}
function updateConn() {
  const conn = document.getElementById('conn');
  const linked = bridgeLinked();
  const waiting = !state.bridgeOverride && !state.pluginConnected;
  conn?.classList.toggle('linked', linked);
  conn?.classList.toggle('standalone', !linked);
  const dawLabel = state.dawName || 'DAW';
  const connTxt = document.getElementById('connTxt');
  const connMeta = document.getElementById('connMeta');
  if (linked) {
    const stale = state.pluginConnected && !state.connected;
    if (connTxt) {
      connTxt.innerHTML = stale
        ? `Connected<b>${escHtml(dawLabel)} · idle</b>`
        : `Connected<b>${escHtml(dawLabel)}</b>`;
    }
    if (connMeta) connMeta.textContent = 'Stretching to project BPM';
  } else if (waiting) {
    if (connTxt) connTxt.innerHTML = 'Connect<b>plugin in DAW</b>';
    if (connMeta) connMeta.textContent = 'Stretch follows session tempo when linked';
  } else {
    if (connTxt) connTxt.innerHTML = 'Standalone<b>local tempo</b>';
    if (connMeta) connMeta.textContent = 'Enable Connect to sync stretch';
  }
  const cb = document.getElementById('connBtn');
  cb?.classList.toggle('on', linked);
  const lbl = document.getElementById('connBtnLbl');
  if (lbl) lbl.textContent = state.bridgeOverride ? 'Reconnect' : 'Standalone';
  updatePlaylistSyncUi();
}
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function applyBridgeState(st) {
  if (!st) return;
  const before = transportSnap();
  const prevBpm = state.bpm;
  const prevBridgePlaying = state.bridgePlaying;
  state.bridgeOverride = !!st.standaloneOverride;
  state.pluginConnected = !!st.pluginConnected;
  state.connected = !!st.connected;
  state.dawName = st.daw || null;
  state.bridgePlaying = !!st.playing;
  state.bridgePpq = st.ppq;
  state.bridgePpqAt = performance.now();
  state.bridgeTimeInSamples = st.timeInSamples;
  if (st.timeSig) state.bridgeTimeSig = st.timeSig;
  if (st.sampleRate) state.bridgeHostSr = st.sampleRate;
  if (state.pluginConnected && st.bpm) {
    state.bridgeBpm = st.bpm;
    state.bpm = Math.round(st.bpm);
  }

  const playStarted = !!st.playing && !prevBridgePlaying;
  const playStopped = !st.playing && prevBridgePlaying;

  if (playlistSyncOn() && playStopped && bridgeLinked() && (bridgePreview || cur?.bridge)) {
    // Keep preview armed in the plugin — it mutes and bar-gates on the next play edge.
    const armed = state.playing ?? state.dawArmedId;
    if (armed != null) state.dawArmedId = armed;
    updatePlayingRows();
  }

  if (playlistSyncOn() && playStarted && bridgeLinked()) {
    const id = state.dawArmedId ?? state.playing;
    if (id == null) return;
    if (bridgePreview && bridgePreview.soundId === id && cur?.bridge) {
      state.playing = id;
      updatePlayingRows();
      runBridgePlayhead(id);
      return;
    }
    if (!(state.playing === id && bridgePreview && cur?.bridge)) {
      void dawSyncStartPlay(id);
    }
  }

  const pluginLinkChanged = (before.pluginConnected ?? false) !== state.pluginConnected;
  const prevBridgeBpm = before.bridgeBpm ?? before.bpm;
  const bridgeBpmNow = state.bridgeBpm ?? state.bpm;
  const bpmChanged = state.pluginConnected
    && bridgeBpmNow != null
    && Math.abs((prevBridgeBpm || 0) - bridgeBpmNow) > 0.02;
  const bpmReprocess = bpmChanged;
  if (pluginLinkChanged || bpmReprocess) {
    invalidateStretchCache();
    reprocessDebounced();
    schedulePrefetchAfterTransport();
    renderList();
    recordTransportHist(before, transportSnap(), pluginLinkChanged ? 'DAW bridge' : 'DAW tempo');
  }
  updateBridgePlayheadFromTransport();
  updateTransport();
}

function updateBridgePlayheadFromTransport() {
  if (!playlistSyncOn() || state.bridgePpq == null) return;
  const id = state.playing ?? state.dawArmedId;
  if (id == null) return;
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  const ppq = state.bridgePlaying ? extrapolatedBridgePpq() : state.bridgePpq;
  const ctx = loopSyncCtx(id);
  const frac = loopFracFromPpq(s, ppq, ctx);
  if (bridgePreview && bridgePreview.soundId === id && bridgePreview.lengthFrames > 0) {
    bridgePreview.framePos = Math.floor(frac * bridgePreview.lengthFrames) % bridgePreview.lengthFrames;
  }
  if (state.playing === id || (dawSyncArmedOnly() && state.dawArmedId === id)) {
    setPlayhead(frac);
  }
}
function setStretchStatus(busy) {
  const el = document.getElementById('engineBadge');
  if (!el) return;
  if (busy) {
    el.className = 'engine busy';
    el.title = 'Rendering with Rubber Band R3 (offline)';
    el.innerHTML = 'Stretch<b>re-rendering…</b>';
    return;
  }
  if (engine.rubberband) {
    el.className = 'engine';
    el.title = 'Rubber Band R3 offline — highest quality stretch';
    el.innerHTML = 'Stretch<b>Rubber Band R3</b>';
  } else {
    el.className = 'engine warn';
    el.title = 'Native stretch not built — run: cd v2 && npm run setup';
    el.innerHTML = 'Stretch<b>not built</b>';
  }
}
function render() {
  const isUser = state.folder === 'user';
  const isStemCutter = state.folder === 'stem-cutter';
  const isWeave = state.folder === 'weave';
  document.getElementById('userPanel').hidden = !isUser;
  document.getElementById('stemCutterPanel').hidden = !isStemCutter;
  document.getElementById('weavePanel').hidden = !isWeave;
  document.getElementById('libraryPanel').hidden = isUser || isStemCutter || isWeave;
  const transport = document.getElementById('transport');
  if (transport) transport.hidden = isUser;
  document.body.classList.toggle('user-view', isUser);
  document.body.classList.toggle('stem-cutter-view', isStemCutter);
  document.body.classList.toggle('weave-view', isWeave);
  const sideLabel = document.querySelector('.side-label');
  const foldersEl = document.getElementById('folders');
  if (sideLabel) sideLabel.hidden = isUser;
  if (foldersEl) foldersEl.hidden = isUser;
  renderSmart();
  renderFolders();
  if (!isUser && !isStemCutter && !isWeave) {
    syncSortUi();
    renderList();
  }
  if (isStemCutter) syncStemCutterView();
  if (isWeave) syncWeaveView();
  if (isUser) refreshExportCacheStats();
  renderKeyGrid();
  updateTransport();
  renderThemes();
  renderSurfaces();
  syncFxPanelVisibility();
}

function applyMood(themeId) {
  const valid = THEMES.some((t) => t.id === themeId);
  document.documentElement.dataset.mood = valid ? themeId : 'default';
  refreshSpaceParticles();
  if (isNebulaSurface() && window.nebulaBg?.isRunning?.()) window.nebulaBg.refreshTheme();
  if (isSpaceSurface() && window.spaceDotGrid?.isRunning?.()) window.spaceDotGrid.refreshTheme();
}
function isGlassSurface() { return document.documentElement.dataset.surface === 'glass'; }

function applySurface(surfaceId) {
  let id = surfaceId;
  if (id === 'glossy' || id === 'soft' || id === 'crisp') id = 'glass';
  const valid = SURFACES.some((s) => s.id === id);
  document.documentElement.dataset.surface = valid ? id : 'matte';
  renderFolders();
  syncFxPanelVisibility();
  applyBackgroundFx();
  applySpaceParticlesFx();
  applySpaceDotGridFx();
  applyNebulaBackground();
  syncNebulaDarkLock();
}

function syncNebulaDarkLock() {
  const btn = document.getElementById('themeBtn');
  const root = document.documentElement;
  const onNebula = isNebulaSurface();
  if (onNebula) {
    root.dataset.theme = 'dark';
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-pressed', 'true');
      btn.title = 'Nebula style is dark mode only';
    }
    if (window.nebulaBg?.isRunning?.()) window.nebulaBg.refreshTheme();
  } else if (btn) {
    btn.disabled = false;
    btn.title = 'Toggle dark mode';
    if (typeof window.applyDarkMode === 'function') window.applyDarkMode(userSettings.darkMode !== false);
  }
}

/* ---- space surface: theme-colored floating particles ---- */
const spaceFx = { particles: [], raf: null, t0: 0, lastTs: 0, ready: false, windT: 0 };

function spaceParticleColors() {
  const s = getComputedStyle(document.documentElement);
  return {
    accent: s.getPropertyValue('--accent').trim() || '#b46ef8',
    connect: s.getPropertyValue('--connect').trim() || '#5eead4',
  };
}

function spaceParticleColor(p) {
  const { accent, connect } = spaceParticleColors();
  return p.color === 'accent' ? accent : connect;
}

function spaceMotionOk() {
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function spaceParticleBounds() {
  const sidebar = document.querySelector('.sidebar');
  const left = sidebar ? sidebar.getBoundingClientRect().width : 292;
  return { left, w: window.innerWidth - left, h: window.innerHeight };
}

function buildSpaceParticles() {
  const layer = document.getElementById('bgSpaceParticles');
  if (!layer) return;
  layer.innerHTML = '';
  spaceFx.particles = [];
  const r = seeded('space-particles');
  const { left, w, h } = spaceParticleBounds();
  const count = 32 + Math.floor(r() * 17);
  for (let i = 0; i < count; i++) {
    const el = document.createElement('div');
    el.className = 'space-particle';
    const size = 2 + r() * 2.2;
    el.style.width = `${size}px`;
    el.style.height = `${size}px`;
    spaceFx.particles.push({
      el,
      x: left + r() * w,
      y: r() * h,
      vx: 6 + r() * 16,
      vy: (r() - 0.5) * 10,
      phase: r() * Math.PI * 2,
      turb: r() * Math.PI * 2,
      pulseSpd: 0.7 + r() * 1.1,
      color: r() > 0.44 ? 'accent' : 'connect',
      size,
    });
    layer.appendChild(el);
  }
  spaceFx.ready = true;
}

function spaceParticleFrame(ts) {
  if (!isSpaceSurface() || userSettings.bgSpaceParticles !== true) {
    stopSpaceParticles();
    return;
  }
  if (!spaceMotionOk()) {
    spaceFx.raf = null;
    return;
  }
  if (!spaceFx.t0) {
    spaceFx.t0 = ts;
    spaceFx.lastTs = ts;
  }
  const dt = Math.min((ts - spaceFx.lastTs) / 1000, 0.032);
  spaceFx.lastTs = ts;
  const t = (ts - spaceFx.t0) / 1000;
  const { left, w, h } = spaceParticleBounds();
  const dark = document.documentElement.dataset.theme === 'dark';

  const gust = Math.sin(t * 0.11) * 0.5 + Math.sin(t * 0.27 + 1.2) * 0.35;
  const windX = 14 + gust * 10 + Math.sin(t * 0.19) * 6;
  const windY = Math.sin(t * 0.23 + 0.8) * 5 + Math.cos(t * 0.31) * 3.5;

  spaceFx.particles.forEach((p) => {
    const swirlX = Math.sin(t * 0.85 + p.turb) * 11 + Math.sin(t * 1.55 + p.phase) * 6;
    const swirlY = Math.cos(t * 0.72 + p.phase) * 9 + Math.sin(t * 1.25 + p.turb) * 5;
    p.x += (windX + p.vx + swirlX) * dt;
    p.y += (windY + p.vy + swirlY) * dt;

    if (p.x < left - 16) p.x = left + w + 12;
    else if (p.x > left + w + 16) p.x = left - 12;
    if (p.y < -16) p.y = h + 12;
    else if (p.y > h + 16) p.y = -12;

    if (Math.random() < 0.0018) {
      p.vx += (Math.random() - 0.35) * 8;
      p.vy += (Math.random() - 0.5) * 6;
    }
    p.vx += (windX * 0.02 - p.vx) * 0.004;
    p.vy += (windY * 0.02 - p.vy) * 0.004;

    const pulse = 0.5 + 0.5 * Math.sin(t * p.pulseSpd + p.phase);
    const col = spaceParticleColor(p);
    const alpha = dark ? 0.28 + pulse * 0.42 : 0.2 + pulse * 0.32;
    const glow = 2 + pulse * (dark ? 7 : 5);
    p.el.style.transform = `translate3d(${p.x}px,${p.y}px,0)`;
    p.el.style.opacity = String(alpha);
    p.el.style.background = col;
    p.el.style.boxShadow = `0 0 ${glow}px ${col}`;
  });
  spaceFx.raf = requestAnimationFrame(spaceParticleFrame);
}

function paintSpaceParticlesStatic() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const dark = document.documentElement.dataset.theme === 'dark';
  spaceFx.particles.forEach((p) => {
    const col = spaceParticleColor(p);
    p.el.style.transform = `translate3d(${p.x}px,${p.y}px,0)`;
    p.el.style.opacity = String(dark ? 0.34 : 0.26);
    p.el.style.background = col;
    p.el.style.boxShadow = `0 0 5px ${col}`;
  });
}

function startSpaceParticles() {
  if (!isSpaceSurface() || userSettings.bgSpaceParticles !== true) return;
  buildSpaceParticles();
  if (!spaceMotionOk()) {
    paintSpaceParticlesStatic();
    return;
  }
  spaceFx.t0 = 0;
  spaceFx.lastTs = 0;
  if (!spaceFx.raf) spaceFx.raf = requestAnimationFrame(spaceParticleFrame);
}

function stopSpaceParticles() {
  if (spaceFx.raf) {
    cancelAnimationFrame(spaceFx.raf);
    spaceFx.raf = null;
  }
  spaceFx.t0 = 0;
  spaceFx.lastTs = 0;
}

function applySpaceParticlesFx() {
  const on = isSpaceSurface() && userSettings.bgSpaceParticles === true;
  document.documentElement.classList.toggle('bg-space-particles-on', on);
  stopSpaceParticles();
  spaceFx.ready = false;
  spaceFx.particles = [];
  const layer = document.getElementById('bgSpaceParticles');
  if (layer) layer.innerHTML = '';
  if (on) startSpaceParticles();
  syncBgToggleUi();
}

function refreshSpaceParticles() {
  applySpaceParticlesFx();
}

window.addEventListener('resize', () => {
  if (isSpaceSurface() && userSettings.bgSpaceParticles === true) refreshSpaceParticles();
});

function applySpaceDotGridFx() {
  const on = isSpaceSurface() && userSettings.bgSpaceDots === true;
  document.documentElement.classList.toggle('bg-space-dots-on', on);
  if (on) {
    window.spaceDotGrid?.start({ dots: true });
  } else {
    window.spaceDotGrid?.stop();
  }
  syncBgToggleUi();
}

function applyNebulaBackground() {
  const on = isNebulaSurface();
  document.documentElement.classList.toggle('surface-nebula-on', on);
  if (on) {
    window.nebulaBg?.start({
      aurora: userSettings.bgNebulaAurora !== false,
      dots: userSettings.bgNebulaDots !== false,
    });
  } else {
    window.nebulaBg?.stop();
  }
  syncBgToggleUi();
}

/* ---- background effects (optional — off by default for CPU/GPU) ---- */
const bgFx = {
  mx: 0.5, my: 0.5, pmx: 0.5, pmy: 0.5, vx: 0, vy: 0, speed: 0,
  raf: null, lastFrame: 0, onMove: null, ready: false,
  glows: [], specks: [], nodes: {},
};

function syncFxPanelVisibility() {
  const glassBlock = document.getElementById('glassFxBlock');
  const portalBlock = document.getElementById('spaceFxBlock');
  const stitchBlock = document.getElementById('nebulaFxBlock');
  const glass = isGlassSurface();
  const portal = isSpaceSurface();
  const stitch = isNebulaSurface();
  if (glassBlock) glassBlock.hidden = !glass;
  if (portalBlock) portalBlock.hidden = !portal;
  if (stitchBlock) stitchBlock.hidden = !stitch;
}

function syncBgToggleUi() {
  const motionBtn = document.getElementById('bgMotionBtn');
  const liquidBtn = document.getElementById('bgLiquidBtn');
  const portalBtn = document.getElementById('bgSpaceParticlesBtn');
  const portalDotsBtn = document.getElementById('bgSpaceDotsBtn');
  const stitchAuroraBtn = document.getElementById('bgNebulaAuroraBtn');
  const stitchDotsBtn = document.getElementById('bgNebulaDotsBtn');
  const motion = userSettings.bgMotion === true;
  const liquid = userSettings.bgLiquid === true;
  const portalParticles = userSettings.bgSpaceParticles === true;
  const portalDots = userSettings.bgSpaceDots === true;
  const stitchAurora = userSettings.bgNebulaAurora !== false;
  const stitchDots = userSettings.bgNebulaDots !== false;
  if (motionBtn) {
    motionBtn.classList.toggle('on', motion);
    motionBtn.setAttribute('aria-pressed', motion ? 'true' : 'false');
  }
  if (liquidBtn) {
    liquidBtn.classList.toggle('on', liquid);
    liquidBtn.setAttribute('aria-pressed', liquid ? 'true' : 'false');
  }
  if (portalBtn) {
    portalBtn.classList.toggle('on', portalParticles);
    portalBtn.setAttribute('aria-pressed', portalParticles ? 'true' : 'false');
  }
  if (portalDotsBtn) {
    portalDotsBtn.classList.toggle('on', portalDots);
    portalDotsBtn.setAttribute('aria-pressed', portalDots ? 'true' : 'false');
  }
  if (stitchAuroraBtn) {
    stitchAuroraBtn.classList.toggle('on', stitchAurora);
    stitchAuroraBtn.setAttribute('aria-pressed', stitchAurora ? 'true' : 'false');
  }
  if (stitchDotsBtn) {
    stitchDotsBtn.classList.toggle('on', stitchDots);
    stitchDotsBtn.setAttribute('aria-pressed', stitchDots ? 'true' : 'false');
  }
}

function applyBackgroundFx() {
  const root = document.documentElement;
  const glass = isGlassSurface();
  const motion = glass && userSettings.bgMotion === true;
  const liquid = glass && userSettings.bgLiquid === true;
  root.classList.toggle('bg-motion', motion);
  root.classList.toggle('bg-liquid-on', liquid);
  if (liquid) startLiquidFx();
  else stopLiquidFx();
  syncBgToggleUi();
}

function buildLiquidLayer() {
  if (bgFx.ready) return;
  const layer = document.getElementById('bgLiquid');
  if (!layer) return;
  layer.innerHTML = `
    <div class="liquid-orb lb-main" data-i="0"></div>
    <div class="liquid-orb lb-tail" data-i="1"></div>
    <div class="liquid-orb lb-wing" data-i="2"></div>
    <div class="liquid-streak"></div>
    <div class="liquid-ring"></div>
    <div class="liquid-shine"></div>
    <div class="liquid-dust"></div>`;
  bgFx.nodes = {
    main: layer.querySelector('.lb-main'),
    tail: layer.querySelector('.lb-tail'),
    wing: layer.querySelector('.lb-wing'),
    streak: layer.querySelector('.liquid-streak'),
    ring: layer.querySelector('.liquid-ring'),
    shine: layer.querySelector('.liquid-shine'),
    dust: layer.querySelector('.liquid-dust'),
  };
  bgFx.glows = [
    { el: bgFx.nodes.main, x: 0.5, y: 0.5, lag: 0.055, scale: 1.02 },
    { el: bgFx.nodes.tail, x: 0.48, y: 0.52, lag: 0.032, scale: 0.86 },
    { el: bgFx.nodes.wing, x: 0.52, y: 0.48, lag: 0.042, scale: 0.7 },
  ];
  bgFx.specks = [];
  const dust = bgFx.nodes.dust;
  for (let i = 0; i < 5; i++) {
    const el = document.createElement('div');
    el.className = 'liquid-speck';
    dust.appendChild(el);
    bgFx.specks.push({
      el,
      x: 0.5, y: 0.5,
      lag: 0.014 + (i % 4) * 0.008,
      orbit: 0.022 + (i % 3) * 0.01,
      phase: (i / 5) * Math.PI * 2,
      spin: (i % 2 ? 1 : -1) * (0.45 + (i % 3) * 0.15),
      size: 0.28 + (i % 3) * 0.1,
    });
  }
  bgFx.ring = { scale: 0.6, alpha: 0 };
  bgFx.ready = true;
}

function startLiquidFx() {
  buildLiquidLayer();
  if (bgFx.onMove) return;
  bgFx.onMove = (e) => {
    const nx = e.clientX / window.innerWidth;
    const ny = e.clientY / window.innerHeight;
    bgFx.vx = nx - bgFx.mx;
    bgFx.vy = ny - bgFx.my;
    bgFx.speed = Math.min(1, Math.hypot(bgFx.vx, bgFx.vy) * 10);
    bgFx.pmx = bgFx.mx;
    bgFx.pmy = bgFx.my;
    bgFx.mx = nx;
    bgFx.my = ny;
    if (bgFx.speed > 0.05) bgFx.ring = { scale: 0.35, alpha: 0.14 + bgFx.speed * 0.16 };
  };
  window.addEventListener('mousemove', bgFx.onMove, { passive: true });
  if (!bgFx.raf) bgFx.raf = requestAnimationFrame(liquidFrame);
}

function stopLiquidFx() {
  if (bgFx.onMove) {
    window.removeEventListener('mousemove', bgFx.onMove);
    bgFx.onMove = null;
  }
  if (bgFx.raf) {
    cancelAnimationFrame(bgFx.raf);
    bgFx.raf = null;
    bgFx.lastFrame = 0;
  }
}

function liquidFrame(ts) {
  if (userSettings.bgLiquid !== true || !document.documentElement.classList.contains('bg-liquid-on')) {
    bgFx.raf = null;
    return;
  }
  if (document.hidden) {
    bgFx.raf = requestAnimationFrame(liquidFrame);
    return;
  }
  if (ts - bgFx.lastFrame < 32) {
    bgFx.raf = requestAnimationFrame(liquidFrame);
    return;
  }
  bgFx.lastFrame = ts;
  buildLiquidLayer();
  const w = window.innerWidth;
  const h = window.innerHeight;
  const t = ts * 0.001;
  const morph = Math.sin(t * 0.7) * 3;
  const wobble = Math.cos(t * 1.0) * 2;

  bgFx.glows.forEach((b, i) => {
    b.x += (bgFx.mx - b.x) * b.lag;
    b.y += (bgFx.my - b.y) * b.lag;
    const rot = morph * (i + 1) * 0.28 + wobble * 0.3;
    b.el.style.transform = `translate3d(${b.x * w}px,${b.y * h}px,0) translate(-50%,-50%) scale(${b.scale + Math.sin(t * 0.9 + i) * 0.02}) rotate(${rot * 0.4}deg)`;
    b.el.style.opacity = String(0.36 + i * 0.065);
  });

  const sx = bgFx.mx + bgFx.vx * 1.1;
  const sy = bgFx.my + bgFx.vy * 1.1;
  let streakRot = Math.atan2(bgFx.vy, bgFx.vx) * (180 / Math.PI);
  if (!Number.isFinite(streakRot)) streakRot = 0;
  const streakLen = 0.5 + bgFx.speed * 0.22;
  if (bgFx.nodes.streak) {
    bgFx.nodes.streak.style.transform = `translate3d(${sx * w}px,${sy * h}px,0) translate(-50%,-50%) rotate(${streakRot}deg) scaleX(${streakLen}) scaleY(${0.18 + bgFx.speed * 0.08})`;
    bgFx.nodes.streak.style.opacity = String(0.09 + bgFx.speed * 0.2);
  }

  if (bgFx.nodes.shine) {
    const shX = bgFx.mx + Math.sin(t * 1.8) * 0.006;
    const shY = bgFx.my + Math.cos(t * 1.6) * 0.006;
    bgFx.nodes.shine.style.transform = `translate3d(${shX * w}px,${shY * h}px,0) translate(-50%,-50%) scale(${0.8 + Math.sin(t * 2.4) * 0.04})`;
    bgFx.nodes.shine.style.opacity = String(0.16 + bgFx.speed * 0.18);
  }

  bgFx.specks.forEach((s) => {
    const tx = bgFx.mx + Math.cos(t * s.spin + s.phase) * s.orbit;
    const ty = bgFx.my + Math.sin(t * s.spin * 1.1 + s.phase) * s.orbit * 0.82;
    s.x += (tx - s.x) * s.lag;
    s.y += (ty - s.y) * s.lag;
    const pulse = 0.5 + Math.sin(t * 2.8 + s.phase) * 0.14;
    s.el.style.transform = `translate3d(${s.x * w}px,${s.y * h}px,0) translate(-50%,-50%) scale(${s.size * pulse})`;
    s.el.style.opacity = String(0.11 + pulse * 0.2 + bgFx.speed * 0.1);
  });

  if (bgFx.ring) {
    bgFx.ring.scale += (1.15 - bgFx.ring.scale) * 0.06;
    bgFx.ring.alpha *= 0.92;
    if (bgFx.nodes.ring) {
      bgFx.nodes.ring.style.transform = `translate3d(${bgFx.mx * w}px,${bgFx.my * h}px,0) translate(-50%,-50%) scale(${bgFx.ring.scale + bgFx.speed * 0.2})`;
      bgFx.nodes.ring.style.opacity = String(bgFx.ring.alpha);
    }
  }

  bgFx.vx *= 0.82;
  bgFx.vy *= 0.82;
  bgFx.speed *= 0.88;
  bgFx.raf = requestAnimationFrame(liquidFrame);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (userSettings.bgLiquid === true && isGlassSurface() && !bgFx.raf) bgFx.raf = requestAnimationFrame(liquidFrame);
});

function renderThemes() {
  const grid = document.getElementById('themeGrid');
  if (!grid) return;
  grid.innerHTML = THEMES.map((t) =>
    `<button type="button" class="theme-card ${userSettings.theme === t.id ? 'on' : ''}" data-theme="${t.id}" title="${t.desc}">
      <div class="swatch" style="background:${t.swatch}"></div>
      <div class="tname">${t.name}</div>
    </button>`).join('');
}
function renderSurfaces() {
  const grid = document.getElementById('surfaceGrid');
  if (!grid) return;
  grid.innerHTML = SURFACES.map((s) =>
    `<button type="button" class="surface-card ${userSettings.surface === s.id ? 'on' : ''}" data-surface="${s.id}" title="${s.desc}">
      <div class="tname">${s.name}</div><div class="tdesc">${s.desc}</div>
    </button>`).join('');
  syncFxPanelVisibility();
}

/* ---- toast ---- */
let toastT;
function toast(html) {
  const t = document.getElementById('toast');
  t.innerHTML = html;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), 2800);
}

/* ---- audio engine ---- */
let cur = null, rafId = null, reprocT = null, playGen = 0;
const stretchInflight = new Map();
let prefetchSchedT = null, prefetchGen = 0, prefetchStretchQueue = [], prefetchStretchBusy = false;
let reprocSerial = Promise.resolve();

function processSig(s) {
  const p = procParams(s);
  return { sig: p.tempo.toFixed(4) + '_' + p.semis, ...p };
}
function isStretchCached(s) {
  const { sig } = processSig(s);
  return stretchLru.has(stretchCacheKey(s, sig));
}
function neighborsInOrder(anchorId) {
  const arr = activeSet();
  const i = arr.findIndex((s) => s.id === anchorId);
  if (i < 0) return [];
  const ahead = AUDIO_CACHE.prefetchAhead;
  const behind = AUDIO_CACHE.prefetchBehind;
  const offsets = [];
  for (let d = 0; d <= ahead; d++) offsets.push(d);
  for (let d = 1; d <= behind; d++) offsets.push(-d);
  const seen = new Set();
  const out = [];
  for (const d of offsets) {
    const j = i + d;
    if (j < 0 || j >= arr.length) continue;
    const s = arr[j];
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out;
}
function schedulePrefetchWindow(anchorId) {
  if (anchorId == null) return;
  clearTimeout(prefetchSchedT);
  prefetchSchedT = setTimeout(() => runPrefetchWindow(anchorId), 80);
}
function runPrefetchWindow(anchorId) {
  const gen = ++prefetchGen;
  const neighbors = neighborsInOrder(anchorId);
  pinAudioIds(neighbors.map((s) => s.id));
  neighbors.forEach((s) => {
    queuePeakHydrate(s.id);
    ensureAudio(s).catch(() => {});
  });
  prefetchStretchQueue = neighbors.filter((s) => !isStretchCached(s));
  drainStretchPrefetch(gen);
}
async function drainStretchPrefetch(gen) {
  if (prefetchStretchBusy) return;
  prefetchStretchBusy = true;
  while (prefetchStretchQueue.length && gen === prefetchGen) {
    const s = prefetchStretchQueue.shift();
    if (!s || isStretchCached(s)) continue;
    try { await currentProcessed(s, { background: true }); ensureDragExport(s).catch(() => {}); } catch (_) {}
  }
  prefetchStretchBusy = false;
  if (prefetchStretchQueue.length) drainStretchPrefetch(prefetchGen);
}
function schedulePrefetchAfterTransport() {
  schedulePrefetchWindow(state.playing ?? state.sel);
  prefetchDragExports(activeSet());
}
const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
const TRANSPORT_REWIND_PREV_MS = 750;
let transportRewindAt = 0;
const LOADING_ICON = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="14 42"/></svg>';
let playLoadingId = null;
let bridgePreview = null;
let bridgePlayheadRaf = null;

const PLUGIN_MAX_LOOP_SEC = 120;

function exactLoopFramesAtBpm(bars, beatsPerBar, bpm, sampleRate) {
  if (!bars || !bpm || !sampleRate) return null;
  return Math.round(bars * beatsPerBar * (60 / bpm) * sampleRate);
}

function trimBufferFrames(buffer, frames) {
  if (!buffer || frames <= 0 || buffer.length === frames) return buffer;
  if (buffer.length < frames) return buffer;
  const out = AC().createBuffer(buffer.numberOfChannels, frames, buffer.sampleRate);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    out.copyToChannel(buffer.getChannelData(c).subarray(0, frames), c);
  }
  return out;
}

function transportActiveSoundId() {
  return state.playing ?? state.dawArmedId ?? cur?.id ?? null;
}

function isSoundActive(id) {
  return id != null && (state.playing === id || state.dawArmedId === id);
}

function resampleBuffer(buffer, targetSr) {
  if (!buffer || Math.abs(buffer.sampleRate - targetSr) < 1) return buffer;
  const chans = buffer.numberOfChannels;
  const srcLen = buffer.length;
  const newLen = Math.max(1, Math.round(srcLen * (targetSr / buffer.sampleRate)));
  const out = AC().createBuffer(chans, newLen, targetSr);
  const ratio = buffer.sampleRate / targetSr;
  for (let ch = 0; ch < chans; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = out.getChannelData(ch);
    for (let i = 0; i < newLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, srcLen - 1);
      const t = pos - i0;
      dst[i] = src[i0] * (1 - t) + src[i1] * t;
    }
  }
  return out;
}

function bufferToInterleavedPcm(buffer) {
  const frames = buffer.length;
  const pcm = new Float32Array(frames * 2);
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  for (let i = 0; i < frames; i++) {
    pcm[i * 2] = left[i];
    pcm[i * 2 + 1] = right[i];
  }
  return pcm.buffer;
}

function stopBridgePreview({ release = true } = {}) {
  if (!bridgePreview) return;
  if (bridgePreview.uiTimer) clearInterval(bridgePreview.uiTimer);
  if (bridgePlayheadRaf) { cancelAnimationFrame(bridgePlayheadRaf); bridgePlayheadRaf = null; }
  const { id } = bridgePreview;
  bridgePreview = null;
  if (release) window.api.bridge.previewStop(id).catch(() => {});
}

function runBridgePlayhead(soundId) {
  if (bridgePlayheadRaf) cancelAnimationFrame(bridgePlayheadRaf);
  const tick = () => {
    if (!bridgePreview || state.playing !== soundId) {
      bridgePlayheadRaf = null;
      return;
    }
    if (bridgePreview.lengthFrames > 0) {
      const frac = bridgePlayheadFrac(soundId);
      bridgePreview.framePos = Math.floor(frac * bridgePreview.lengthFrames) % bridgePreview.lengthFrames;
      setPlayhead(frac);
    }
    bridgePlayheadRaf = requestAnimationFrame(tick);
  };
  bridgePlayheadRaf = requestAnimationFrame(tick);
}

function bridgePlayheadFrac(soundId) {
  if (!bridgePreview || bridgePreview.lengthFrames <= 0) return 0;
  if (playlistSyncOn() && state.bridgePpq != null && state.bridgePlaying) {
    const s = sounds.find((x) => x.id === soundId);
    if (s) return loopFracFromPpq(s, extrapolatedBridgePpq(), loopSyncCtx(soundId));
  }
  return bridgePreview.framePos / bridgePreview.lengthFrames;
}

function loopSyncCtx(soundId = bridgePreview?.soundId) {
  const lengthFrames = bridgePreview?.lengthFrames ?? 0;
  const sampleRate = state.bridgeHostSr || 44100;
  const bpm = state.bridgeBpm || state.bpm;
  const beatsPerBar = 4;
  const s = soundId != null ? sounds.find((x) => x.id === soundId) : null;
  const loopBars = s ? loopBarsForSound(s) : 0;
  const loopQuarters = loopBars > 0
    ? loopBars * beatsPerBar
    : (lengthFrames > 0 ? lengthFrames * bpm / (sampleRate * 60) : 0);
  return {
    lengthFrames,
    sampleRate,
    bpm,
    loopQuarters,
  };
}

function loopFracForSound(s, ppq) {
  return loopFracFromPpq(s, ppq, loopSyncCtx());
}

function bridgePlayFrac() {
  if (!bridgePreview || bridgePreview.lengthFrames <= 0) return 0;
  if (bridgePreview.soundId != null) return bridgePlayheadFrac(bridgePreview.soundId);
  return bridgePreview.framePos / bridgePreview.lengthFrames;
}

function transportBtnHTML({ playing, loading }) {
  if (loading) return LOADING_ICON;
  if (playing) return STOP_ICON;
  return PLAY_ICON;
}
function transportBtnTitle({ playing, loading }) {
  if (loading) return 'Loading…';
  if (playing) return 'Stop';
  return 'Preview';
}
function playBtnHTML(id) {
  const playing = state.playing === id;
  return transportBtnHTML({ playing, loading: playing && playLoadingId === id });
}

function playBtnTitle(id) {
  const playing = state.playing === id;
  const loading = playing && playLoadingId === id;
  if (loading) return 'Loading…';
  if (playing) return 'Stop';
  if (dawSyncArmedOnly() && state.dawArmedId === id) return 'Armed — press play in your DAW';
  if (dawSyncArmedOnly()) return 'Arm for DAW playback';
  return 'Preview';
}
function transposeSemis(from, to) { let d = (to - from) % 12; if (d > 6) d -= 12; if (d < -6) d += 12; return d; }
function isMinorKey(qual) { return qual === 'min'; }
/** Relative major of a minor tonic (+3 semitones). C minor → Eb/D# major. */
function relativeMajorRoot(minorRoot) { return ((minorRoot % 12) + 3) % 12; }
/** Relative minor of a major tonic (+9 semitones). C major → A minor. */
function relativeMinorRoot(majorRoot) { return ((majorRoot % 12) + 9) % 12; }
/**
 * Key-lock pitch target. Same quality → project key; cross quality → relative pair
 * (minor project + major sample → relative major; major project + minor sample → relative minor).
 */
function keyShiftTarget(s) {
  if (!state.keyLock || state.root == null || s?.root == null) return null;
  const projectMinor = isMinorKey(state.qual);
  const sampleMinor = isMinorKey(s.qual);
  if (projectMinor && !sampleMinor) {
    return { root: relativeMajorRoot(state.root), qual: 'maj' };
  }
  if (!projectMinor && sampleMinor) {
    return { root: relativeMinorRoot(state.root), qual: 'min' };
  }
  return { root: state.root, qual: state.qual };
}
function procParams(s) {
  const projectBpm = (bridgeLinked() && state.bridgeBpm) ? state.bridgeBpm : state.bpm;
  const bpmRatio = (bridgeLinked() && s.bpm) ? (s.bpm / projectBpm) : 1;
  const tempo = bpmRatio / state.speed;
  const target = keyShiftTarget(s);
  const semis = target ? transposeSemis(s.root, target.root) : 0;
  return { tempo, semis, keyTarget: target };
}
function bufferFromChannels(chans, sr) {
  const len = chans[0].length;
  const out = AC().createBuffer(chans.length, len, sr);
  for (let c = 0; c < chans.length; c++) out.copyToChannel(chans[c], c);
  return out;
}
async function currentProcessed(s, opts = {}) {
  const epochAtStart = AUDIO_CACHE.transportEpoch;
  const p = opts.weave ? weaveProcParams(s) : procParams(s);
  const tempo = opts.tempo ?? p.tempo;
  const semis = opts.semis ?? p.semis;
  const sig = opts.sig ?? (tempo.toFixed(4) + '_' + semis);
  const cacheKey = stretchCacheKey(s, sig);
  const cached = stretchLru.get(cacheKey);
  if (cached) return cached;
  const inflightKey = cacheKey;
  if (opts.background && stretchInflight.has(inflightKey)) return stretchInflight.get(inflightKey);

  const job = (async () => {
    if (epochAtStart !== AUDIO_CACHE.transportEpoch) return null;
    const base = await ensureAudio(s);
    if (!base || epochAtStart !== AUDIO_CACHE.transportEpoch) return null;
    if (Math.abs(tempo - 1) < 1e-3 && semis === 0) {
      stretchLru.set(cacheKey, base);
      return base;
    }
    if (!engine.rubberband) {
      warnRubberBandMissing();
      stretchLru.set(cacheKey, base);
      return base;
    }
    if (!opts.background) setStretchStatus(true);
    const needsStretch = Math.abs(tempo - 1) >= 1e-3 || semis !== 0;
    let buf;
    let stretchOk = true;
    try {
      const chans = [];
      for (let c = 0; c < base.numberOfChannels; c++) chans.push(new Float32Array(base.getChannelData(c)));
      const res = await window.api.stretch({
        channels: chans.map((c) => c.buffer.slice(0)),
        sampleRate: base.sampleRate, timeRatio: tempo, pitchScale: Math.pow(2, semis / 12), formant: false,
        // Single-pass stretch for preview — Connect crossfades the loop seam in the plugin.
        seamless: opts.seamless === true,
        // Weave renders several stems — never cancel an in-flight stretch for the next stem.
        priority: !opts.background && !opts.weave,
      });
      if (epochAtStart !== AUDIO_CACHE.transportEpoch) return null;
      const out = res.channels.map((ab) => new Float32Array(ab));
      buf = bufferFromChannels(out, base.sampleRate);
    } catch (err) {
      console.error('[stretch]', err);
      stretchOk = false;
      if (!opts.background && !opts.weave && !rbWarned) {
        rbWarned = true;
        toast(`Stretch failed — playing <b>dry</b> audio. ${err.message || ''}`);
      }
      if (!needsStretch) buf = base;
      else return null;
    } finally { if (!opts.background) setStretchStatus(false); }
    if (!stretchOk && !buf) return null;
    if (epochAtStart !== AUDIO_CACHE.transportEpoch) return null;
    stretchLru.set(cacheKey, buf);
    return buf;
  })();

  stretchInflight.set(inflightKey, job);
  try { return await job; } finally { stretchInflight.delete(inflightKey); }
}
function rowEl(id) { return document.querySelector(`#list .row[data-id="${id}"]`); }
function setRowLoading(id, on) {
  if (on) playLoadingId = id;
  else if (playLoadingId === id) playLoadingId = null;
  const row = rowEl(id);
  if (!row) return;
  row.classList.toggle('loading', on);
  updateRowPlayButton(id);
}

function updateRowPlayButton(id) {
  const row = rowEl(id);
  if (!row) return;
  const btn = row.querySelector('.play');
  if (!btn) return;
  const loading = state.playing === id && playLoadingId === id;
  btn.classList.toggle('loading', loading);
  btn.title = playBtnTitle(id);
  btn.innerHTML = playBtnHTML(id);
}

function updatePlayingRows() {
  document.querySelectorAll('#list .row').forEach((row) => {
    const id = +row.dataset.id;
    const playing = state.playing === id;
    const armed = playlistSyncOn() && state.dawArmedId === id && !playing;
    row.classList.toggle('playing', playing);
    row.classList.toggle('armed', armed);
    row.classList.toggle('loading', playing && playLoadingId === id);
    row.classList.toggle('selected', state.sel === id);
    updateRowPlayButton(id);
  });
  updateTransportPlayback();
}
function updateRowSelection() {
  document.querySelectorAll('#list .row').forEach((row) => {
    row.classList.toggle('selected', +row.dataset.id === state.sel);
  });
  if (state.sel != null) schedulePrefetchWindow(state.sel);
  prefetchDragExports(activeSet());
  updateTransportPlayback();
}
async function armDawPreview(id) {
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  playGen++;
  const prev = state.playing;
  if (prev != null) setRowLoading(prev, false);
  state.playing = null;
  state.sel = id;
  state.dawArmedId = id;
  stopAudio({ fast: true });
  setRowLoading(id, true);
  updatePlayingRows();
  schedulePrefetchWindow(id);
  try { await currentProcessed(s); } catch (_) {}
  setRowLoading(id, false);
  updatePlayingRows();
}
async function dawSyncStartPlay(id) {
  if (id == null || !playlistSyncOn() || !state.bridgePlaying) return;
  playGen++;
  const gen = playGen;
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  state.playing = id;
  state.sel = id;
  state.dawArmedId = id;
  stopAudio({ fast: true });
  setRowLoading(id, true);
  updatePlayingRows();
  const startFrac = loopFracForSound(s, state.bridgePpq);
  if (state.sort !== 'played') await markPlayed(s);
  schedulePrefetchWindow(id);
  try { await playSound(s, startFrac, gen, { lightPrefill: true }); } catch (err) { console.error('[play]', err); }
}
async function beginPlay(id, frac = 0) {
  weaveStopIfPlaying();
  if (dawSyncArmedOnly()) {
    if (state.dawArmedId === id && state.playing == null) {
      state.dawArmedId = null;
      updatePlayingRows();
      updateTransportPlayback();
      return;
    }
    await armDawPreview(id);
    return;
  }
  if (state.playing === id) {
    if (frac > 0) {
      seekTo(frac);
      return;
    }
    playGen++;
    setRowLoading(id, false);
    state.playing = null;
    state.dawArmedId = null;
    stopAudio({ fast: true });
    if (state.sort === 'played') await commitPlayed(id);
    else {
      const s = sounds.find((x) => x.id === id);
      if (s) await markPlayed(s);
    }
    updatePlayingRows();
    return;
  }
  playGen++;
  const gen = playGen;
  prefetchGen++;
  prefetchStretchQueue = [];
  const prev = state.playing;
  if (prev != null) setRowLoading(prev, false);
  if (state.sort === 'played') {
    if (prev != null && prev !== id) await commitPlayed(prev);
  } else if (prev != null) {
    const prevSound = sounds.find((x) => x.id === prev);
    if (prevSound) await markPlayed(prevSound);
  }
  state.playing = id;
  state.sel = id;
  state.dawArmedId = id;
  stopAudio({ fast: true });
  setRowLoading(id, true);
  updatePlayingRows();
  const s = sounds.find((x) => x.id === id);
  if (!s) {
    setRowLoading(id, false);
    state.playing = null;
    updatePlayingRows();
    return;
  }
  let startFrac = frac;
  if (dawTransportPlaying()) {
    startFrac = loopFracForSound(s, state.bridgePpq);
  }
  if (state.sort !== 'played') await markPlayed(s);
  schedulePrefetchWindow(id);
  try { await playSound(s, startFrac, gen); } catch (err) { console.error('[play]', err); }
}
function curRowEls() {
  if (!cur) return null;
  const r = rowEl(cur.id);
  if (!r || !r.classList.contains('playing')) return null;
  return { ph: r.querySelector('.ph'), accent: r.querySelector('.wave-accent') };
}
function setPlayhead(pos) {
  const e = curRowEls();
  if (!e) return;
  const pct = (pos * 100).toFixed(2) + '%';
  if (e.accent) e.accent.style.width = pct;
  if (e.ph) { e.ph.style.display = 'block'; e.ph.style.left = pct; }
}
function effRate() { return cur ? cur.src.playbackRate.value : 1; }
function runPlayhead() {
  if (rafId) cancelAnimationFrame(rafId);
  const tick = () => {
    if (!cur) { rafId = null; return; }
    const ctx = AC();
    const el = (ctx.currentTime - cur.startTime) * effRate();
    setPlayhead(((cur.startOffset + el) % cur.dur) / cur.dur);
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}
function stopAudio(opts = {}) {
  stopBridgePreview();
  const fast = opts.fast === true;
  if (cur && cur.src) {
    const ctx = AC();
    const g = cur.gain, src = cur.src;
    try {
      if (fast) {
        g.gain.cancelScheduledValues(ctx.currentTime);
        g.gain.setValueAtTime(0, ctx.currentTime);
        src.stop(ctx.currentTime);
      } else {
        g.gain.cancelScheduledValues(ctx.currentTime);
        g.gain.setValueAtTime(g.gain.value, ctx.currentTime);
        g.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.013);
        src.stop(ctx.currentTime + 0.025);
      }
    } catch (_) {}
  }
  cur = null;
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
}
function dryLoopPlayWithBuffer(s, buffer, frac = 0) {
  const ctx = AC();
  if (ctx.state === 'suspended') ctx.resume();
  stopAudio();
  if (!buffer) return;
  const src = ctx.createBufferSource();
  src.buffer = buffer; src.loop = true; src.playbackRate.value = 1;
  const gain = ctx.createGain();
  src.connect(gain).connect(masterOut());
  const dur = buffer.duration, off = (frac * dur) % dur, now = ctx.currentTime;
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(0.92, now + 0.012);
  src.start(0, off);
  cur = { src, gain, dur, startTime: now, startOffset: off, id: s.id };
  setRowLoading(s.id, false);
  runPlayhead();
}
async function bridgePlayWithBuffer(s, buffer, frac = 0, gen = playGen, { lightPrefill = false } = {}) {
  stopBridgePreview();
  if (!buffer) {
    setRowLoading(s.id, false);
    return;
  }

  const hostSr = state.bridgeHostSr || buffer.sampleRate;
  const projectBpm = state.bridgeBpm || state.bpm;
  const beatsPerBar = (state.bridgeTimeSig && state.bridgeTimeSig[0]) || 4;
  const loopBars = loopBarsForSound(s) || 0;
  let resampled = resampleBuffer(buffer, hostSr);
  const exactFrames = loopBars > 0 ? exactLoopFramesAtBpm(loopBars, beatsPerBar, projectBpm, hostSr) : null;
  if (exactFrames != null && exactFrames > 0 && resampled.length > exactFrames + 1) {
    resampled = trimBufferFrames(resampled, exactFrames);
  }
  const lengthFrames = resampled.length;
  if (resampled.duration > PLUGIN_MAX_LOOP_SEC) {
    toast(`Loop is <b>${resampled.duration.toFixed(1)}s</b> — plugin max is ${PLUGIN_MAX_LOOP_SEC}s; playback will cut early.`);
  }
  const previewId = `s${s.id}-${Date.now()}`;
  const dur = resampled.duration;
  const pcm = bufferToInterleavedPcm(resampled);
  const chunkFrames = 2048;
  const chunkMs = (chunkFrames / hostSr) * 1000;
  const loopQuarters = loopBars > 0
    ? loopBars * beatsPerBar
    : lengthFrames * projectBpm / (hostSr * 60);
  const syncCtx = {
    lengthFrames,
    sampleRate: hostSr,
    bpm: projectBpm,
    loopQuarters,
  };
  const dawSynced = playlistSyncOn() && state.bridgePlaying;
  // startFrac: phase within loop when upload happens (usually 0 when armed before DAW play).
  // Plugin free-runs the buffer; sync only bar-gates audibility — no ongoing PPQ re-timing.
  if (dawSynced && state.bridgePpq != null && state.bridgePlaying) {
    frac = loopFracFromPpq(s, state.bridgePpq, syncCtx);
  }

  try {
    const res = await window.api.bridge.previewStart({
      id: previewId,
      sampleRate: hostSr,
      lengthFrames,
      startFrac: frac,
      syncToTransport: playlistSyncOn(),
      loopBars,
      beatsPerBar,
      loopQuarters,
      bpm: projectBpm,
      pcm,
    });
    if (!res?.ok || gen !== playGen || !isSoundActive(s.id) || !bridgeLinked()) {
      setRowLoading(s.id, false);
      return;
    }
  } catch {
    setRowLoading(s.id, false);
    return;
  }

  const usePpqClock = playlistSyncOn();
  let framePos = Math.floor(frac * lengthFrames) % lengthFrames;
  bridgePreview = {
    id: previewId,
    soundId: s.id,
    gen,
    loopQuarters,
    framePos,
    lengthFrames,
    chunkFrames,
    dur,
    uiTimer: usePpqClock ? null : setInterval(() => {
      if (gen !== playGen || !isSoundActive(s.id) || !bridgePreview) {
        stopBridgePreview();
        return;
      }
      if (bridgePreview.lengthFrames > 0) {
        framePos = (framePos + chunkFrames) % lengthFrames;
        bridgePreview.framePos = framePos;
      }
    }, chunkMs),
  };
  runBridgePlayhead(s.id);
  const initialFrac = usePpqClock && state.bridgePpq != null
    ? loopFracFromPpq(s, state.bridgePlaying ? extrapolatedBridgePpq() : state.bridgePpq, syncCtx)
    : framePos / lengthFrames;
  setPlayhead(initialFrac);
  cur = { bridge: true, dur, id: s.id };
  setRowLoading(s.id, false);
}
async function playSound(s, frac = 0, gen = playGen, opts = {}) {
  setRowLoading(s.id, true);
  try {
    const buffer = await currentProcessed(s);
    if (!buffer || gen !== playGen || !isSoundActive(s.id)) {
      setRowLoading(s.id, false);
      return;
    }
    if (bridgeLinked()) {
      await bridgePlayWithBuffer(s, buffer, frac, gen, opts);
    } else {
      dryLoopPlayWithBuffer(s, buffer, frac);
    }
  } catch (err) {
    setRowLoading(s.id, false);
    throw err;
  }
}
function seekTo(frac) {
  if (dawSyncArmedOnly() || dawTransportPlaying()) return;
  if (!cur) return;
  const s = sounds.find((x) => x.id === cur.id);
  if (s) playSound(s, frac, playGen);
}
function setSpeedLive() {
  const id = transportActiveSoundId();
  if (id == null) return;
  const s = sounds.find((x) => x.id === id);
  if (s) dropStretchForSound(s.id);
  reprocessLive();
}
async function reprocessLiveInner() {
  if (weavePlaying) {
    await reprocessWeave();
    return;
  }
  const id = transportActiveSoundId();
  if (id == null) return;
  const s = sounds.find((x) => x.id === id);
  if (!s) return;

  playGen++;
  const gen = playGen;

  let frac = 0;
  if (cur?.id === id) {
    if (cur.bridge && bridgePreview) {
      frac = bridgePlayFrac();
    } else if (!cur.bridge && cur.src) {
      const ctx = AC();
      frac = ((cur.startOffset + (ctx.currentTime - cur.startTime) * effRate()) % cur.dur) / cur.dur;
    }
  } else if (playlistSyncOn() && state.bridgePpq != null) {
    frac = loopFracForSound(s, state.bridgePlaying ? extrapolatedBridgePpq() : state.bridgePpq);
  }

  dropStretchForSound(s.id);
  stopBridgePreview();
  await playSound(s, frac, gen);
}
function reprocessLive() {
  reprocSerial = reprocSerial.then(reprocessLiveInner, reprocessLiveInner);
}
function reprocessDebounced() {
  if (weavePlaying) {
    clearTimeout(reprocT);
    reprocT = setTimeout(reprocessWeave, 150);
    return;
  }
  if (transportActiveSoundId() == null) return;
  clearTimeout(reprocT);
  reprocT = setTimeout(reprocessLive, 150);
}
async function markPlayed(s) {
  s.playedAt = Date.now();
  await window.api.sounds.markPlayed(s.id);
}
async function commitPlayed(id) {
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  await markPlayed(s);
  if (state.sort === 'played') renderList();
}

/* ---- upload popup ---- */
let pending = [];
let tagsSel = [];
let addAnyway = false;
let popupMode = 'add';
let editingId = null;
let soundMenuId = null;
let barsWarnDismissed = false;
let barsWarnTimer = null;

function hideBarsWarn() {
  document.getElementById('barsWarn')?.classList.remove('show');
}
function showBarsWarn(info) {
  const exact = info.exact.toFixed(2);
  document.getElementById('barsWarnTxt').innerHTML =
    `Length and BPM don't line up on a clean bar grid (≈<b>${exact}</b> bars at this tempo). `
    + 'Check for <b>tails/silence</b> at the end or a <b>wrong BPM</b>. You can fix bar count below or continue anyway.';
  document.getElementById('barsWarn').classList.add('show');
}
function scheduleBarsWarnCheck() {
  clearTimeout(barsWarnTimer);
  barsWarnTimer = setTimeout(() => {
    barsWarnTimer = null;
    if (pending.length !== 1 || document.getElementById('fBars').readOnly) {
      hideBarsWarn();
      return;
    }
    const bpm = parseInt(document.getElementById('fBpm').value, 10);
    const bars = parseInt(document.getElementById('fBars').value, 10);
    if (isNaN(bpm) || bpm <= 0 || isNaN(bars) || bars <= 0) {
      hideBarsWarn();
      return;
    }
    const info = barsTimingMismatch(pending[0].dur, bpm, bars);
    if (info?.mismatch && !barsWarnDismissed) showBarsWarn(info);
    else hideBarsWarn();
  }, 500);
}
function resetBarsWarn() {
  barsWarnDismissed = false;
  hideBarsWarn();
  clearTimeout(barsWarnTimer);
  barsWarnTimer = null;
}

function openPopup(items) {
  popupMode = 'add';
  editingId = null;
  pending = items;
  const bulk = items.length > 1;
  document.getElementById('popCountWrap').style.display = bulk ? 'inline' : 'none';
  document.getElementById('nameField').style.display = bulk ? 'none' : 'block';
  document.getElementById('popTitle').textContent = bulk ? 'Add sounds to library' : 'Add to library';
  document.getElementById('popCount').textContent = items.length;
  if (bulk) {
    document.getElementById('popFn').textContent = items.length + ' WAV files';
    document.getElementById('popLen').textContent = 'varies';
  } else {
    document.getElementById('popFn').textContent = items[0].file.name;
    document.getElementById('popLen').textContent = fmtLen(items[0].dur);
    document.getElementById('fName').value = items[0].name;
  }
  const pk = items[0].peaks || randPeaks(items[0].name);
  document.getElementById('popWave').innerHTML = pk.map((p) => `<div class="b" style="height:${(p * 100).toFixed(0)}%"></div>`).join('');
  refreshFolderSelect();
  const isLoop = !bulk && isLoopItem(items[0]);
  applyMeta(isLoop ? freshImportMeta() : lastMeta);
  setBarsFieldMode(bulk, isLoop);
  if (!['all', 'added', 'played', 'favorites'].includes(String(state.folder))) document.getElementById('fFolder').value = state.folder;
  document.getElementById('dupe').classList.remove('show');
  resetBarsWarn();
  document.getElementById('clearBtn').style.display = '';
  document.getElementById('addBtn').textContent = 'Add to library';
  addAnyway = false;
  document.getElementById('scrim').classList.add('show');
  if (!bulk) detectKeyForPendingItem(items[0]);
  else setKeyDetectHint('', '');
  if (!bulk) setTimeout(() => document.getElementById('fName').select(), 60);
}
function applyMeta(m) {
  tagsSel = [...new Set((m.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  renderTagPills();
  document.getElementById('fNoKey').classList.toggle('on', m.noKey);
  document.getElementById('keyRow').classList.toggle('nokey', m.noKey);
  document.getElementById('fRoot').value = m.root;
  document.querySelectorAll('#fQual [data-q]').forEach((b) => b.classList.toggle('on', b.dataset.q === m.qual));
  document.getElementById('fBpm').value = m.bpm;
  document.getElementById('fBars').value = m.bars;
  if (m.folder !== '' && m.folder != null) document.getElementById('fFolder').value = m.folder;
  toggleNewFolder();
}
function closePopup() {
  document.getElementById('scrim').classList.remove('show');
  keyDetectSeq += 1;
  setKeyDetectHint('', '');
  pending = [];
  popupMode = 'add';
  editingId = null;
  document.getElementById('clearBtn').style.display = '';
  resetBarsWarn();
}

async function openEditPopup(s) {
  popupMode = 'edit';
  editingId = s.id;
  closeSoundMenu();
  await ensureAudio(s);
  const peaks = peakLru.get(String(s.id)) || s.peaks || randPeaks(s.name);
  pending = [{ dur: s.lengthSeconds || 0, name: s.name, peaks }];
  document.getElementById('popCountWrap').style.display = 'none';
  document.getElementById('nameField').style.display = 'block';
  document.getElementById('popTitle').textContent = 'Edit metadata';
  document.getElementById('popFn').textContent = s.name;
  document.getElementById('popLen').textContent = fmtLen(s.lengthSeconds);
  document.getElementById('fName').value = s.name;
  document.getElementById('popWave').innerHTML = peaks.map((p) => `<div class="b" style="height:${(p * 100).toFixed(0)}%"></div>`).join('');
  refreshFolderSelect();
  tagsSel = [...new Set((s.tags || []).map((t) => String(t).trim().toLowerCase()))];
  renderTagPills();
  const noKey = s.root == null;
  document.getElementById('fNoKey').classList.toggle('on', noKey);
  document.getElementById('keyRow').classList.toggle('nokey', noKey);
  document.getElementById('fRoot').value = noKey ? 0 : s.root;
  document.querySelectorAll('#fQual [data-q]').forEach((b) => b.classList.toggle('on', b.dataset.q === (s.qual || 'maj')));
  document.getElementById('fBpm').value = s.bpm ?? '';
  document.getElementById('fBars').value = s.bars ?? '';
  if (s.folder != null) document.getElementById('fFolder').value = String(s.folder);
  toggleNewFolder();
  setBarsFieldMode(false);
  document.getElementById('dupe').classList.remove('show');
  resetBarsWarn();
  document.getElementById('clearBtn').style.display = 'none';
  document.getElementById('addBtn').textContent = 'Save changes';
  addAnyway = false;
  document.getElementById('scrim').classList.add('show');
  if (s.filePath) detectKeyForPendingItem({ path: s.filePath, dur: s.lengthSeconds || 0 });
  else setKeyDetectHint('', '');
  setTimeout(() => document.getElementById('fName').select(), 60);
}

function closeSoundMenu() {
  soundMenuId = null;
  document.querySelectorAll('.row.menu-open').forEach((r) => r.classList.remove('menu-open'));
  const menu = document.getElementById('soundMenu');
  menu?.classList.remove('open');
  menu?.setAttribute('aria-hidden', 'true');
}
function escMenu(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}
function buildSoundMenu(s) {
  const menu = document.getElementById('soundMenu');
  const inSet = new Set(s.folders || []);
  const addItems = folders.length
    ? foldersInOrder().map((f) => {
      const inF = inSet.has(f.id);
      return `<button type="button" class="${inF ? 'in-folder' : ''}" data-folder-add="${f.id}" data-folder-name="${escMenu(f.name)}"${inF ? ' disabled' : ''}>${escMenu(f.name)}${inF ? '<span class="ck">✓</span>' : ''}</button>`;
    }).join('')
    : '<div class="menu-empty">Create a folder first</div>';
  const removeItems = [...inSet].map((fid) => {
    const f = folders.find((x) => x.id === fid);
    return f ? `<button type="button" data-folder-rem="${fid}">${escMenu(f.name)}</button>` : '';
  }).join('');
  const removeSub = inSet.size
    ? `<div class="menu-submenu submenu-left"><button type="button" class="submenu-trigger" tabindex="-1"><span class="arr">‹</span>Remove from folder</button><div class="submenu-panel"><div class="submenu-scroll">${removeItems}<button type="button" data-folder-clear>All folders</button></div></div></div>`
    : '';
  const addSub = `<div class="menu-submenu submenu-left"><button type="button" class="submenu-trigger" tabindex="-1"><span class="arr">‹</span>Add to folder</button><div class="submenu-panel"><input type="text" class="submenu-search" placeholder="Search folders…" data-folder-search><div class="submenu-scroll" data-folder-add-list>${addItems}</div></div></div>`;
  menu.innerHTML = `
    <button type="button" data-fav-toggle>${s.fav ? 'Remove from favorites' : 'Add to favorites'}</button>
    <button type="button" data-edit>Edit metadata</button>
    ${addSub}
    ${removeSub}
    <div class="menu-divider"></div>
    <button type="button" data-del class="danger">Delete sound</button>`;
}
function wireFolderSubmenuSearch() {
  const inp = document.querySelector('#soundMenu [data-folder-search]');
  const list = document.querySelector('#soundMenu [data-folder-add-list]');
  if (!inp || !list) return;
  inp.value = '';
  inp.oninput = () => {
    const q = inp.value.trim().toLowerCase();
    list.querySelectorAll('[data-folder-add]').forEach((btn) => {
      const name = (btn.dataset.folderName || btn.textContent).toLowerCase();
      btn.hidden = !!(q && !name.includes(q));
    });
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.onkeydown = (e) => e.stopPropagation();
}
function openSoundMenu(id, btn) {
  const s = sounds.find((x) => x.id === id);
  if (!s) return;
  soundMenuId = id;
  buildSoundMenu(s);
  wireFolderSubmenuSearch();
  document.querySelectorAll('.row.menu-open').forEach((r) => r.classList.remove('menu-open'));
  btn.closest('.row')?.classList.add('menu-open');
  const menu = document.getElementById('soundMenu');
  menu.classList.remove('open');
  menu.style.visibility = 'hidden';
  menu.classList.add('open');
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let top = r.bottom + 6;
  let left = r.right - mw;
  if (top + mh > window.innerHeight - 10) top = Math.max(8, r.top - mh - 6);
  if (left < 10) left = 10;
  if (left + mw > window.innerWidth - 10) left = window.innerWidth - mw - 10;
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.visibility = '';
  menu.setAttribute('aria-hidden', 'false');
}

let folderMenuId = null;
function closeFolderMenu() {
  folderMenuId = null;
  document.getElementById('folderMenu')?.classList.remove('open');
}
function openFolderMenu(folderId, x, y) {
  const f = folders.find((fld) => fld.id === folderId);
  if (!f) return;
  closeSoundMenu();
  folderMenuId = folderId;
  const menu = document.getElementById('folderMenu');
  menu.innerHTML = `
    <button type="button" data-folder-rename>Rename<small>Change folder name</small></button>
    <button type="button" data-folder-del-keep>Delete folder<small>Keep sounds</small></button>
    <button type="button" data-folder-del-all class="danger">Delete &amp; remove sounds<small>Removes samples in folder</small></button>`;
  menu.classList.remove('open');
  menu.style.visibility = 'hidden';
  menu.classList.add('open');
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let top = y;
  let left = x;
  if (top + mh > window.innerHeight - 10) top = Math.max(8, window.innerHeight - mh - 10);
  if (left + mw > window.innerWidth - 10) left = Math.max(8, window.innerWidth - mw - 10);
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.visibility = '';
}
async function deleteFolderAction(folderId, removeSounds) {
  const f = folders.find((x) => x.id === folderId);
  if (!f) return;
  const snap = await window.api.folders.delete(folderId, removeSounds);
  recordFolderDeleteHist(snap, removeSounds);
  if (String(state.folder) === String(folderId)) state.folder = 'all';
  closeFolderMenu();
  await reloadLibrary();
  render();
  toast(removeSounds
    ? `Deleted <b>${f.name}</b> and its sounds`
    : `Deleted <b>${f.name}</b> — sounds kept in library`);
}

let folderNameDialog = { mode: null, folderId: null };
function closeFolderNameDialog() {
  folderNameDialog = { mode: null, folderId: null };
  const scrim = document.getElementById('folderNameScrim');
  if (scrim) {
    scrim.classList.remove('show');
    scrim.setAttribute('aria-hidden', 'true');
  }
}
function openFolderNameDialog(mode, { folderId, defaultName } = {}) {
  closeFolderMenu();
  folderNameDialog = { mode, folderId: folderId ?? null };
  const scrim = document.getElementById('folderNameScrim');
  const title = document.getElementById('folderNameTitle');
  const ok = document.getElementById('folderNameOk');
  const inp = document.getElementById('folderNameInp');
  if (!scrim || !title || !ok || !inp) return;
  title.textContent = mode === 'rename' ? 'Rename folder' : 'New folder';
  ok.textContent = mode === 'rename' ? 'Save' : 'Create';
  inp.value = defaultName || '';
  scrim.classList.add('show');
  scrim.setAttribute('aria-hidden', 'false');
  inp.focus();
  if (defaultName) inp.select();
}
async function submitFolderNameDialog() {
  const inp = document.getElementById('folderNameInp');
  const name = inp?.value.trim();
  if (!name) {
    toast('Enter a folder name');
    inp?.focus();
    return;
  }
  const { mode, folderId } = folderNameDialog;
  try {
    if (mode === 'rename' && folderId != null) {
      const before = folders.find((f) => f.id === folderId)?.name || name;
      if (before === name) { closeFolderNameDialog(); return; }
      await window.api.folders.rename(folderId, name);
      recordFolderRenameHist(folderId, before, name);
      closeFolderNameDialog();
      folders = await window.api.folders.list();
      refreshFolderSelect();
      renderFolders();
      renderList();
      toast(`Renamed to <b>${name}</b>`);
    } else if (mode === 'create') {
      await window.api.folders.create(name);
      closeFolderNameDialog();
      await reloadLibrary();
      render();
      toast(`Created folder <b>${name}</b>`);
    }
  } catch (err) {
    toast(err.message || 'Could not save folder');
    inp?.focus();
  }
}

function renderTagPillsIn(box, tags, inputEl, { btnType } = {}) {
  if (!box) return;
  box.querySelectorAll('.ptag').forEach((n) => n.remove());
  for (const t of tags) {
    const el = document.createElement('span');
    el.className = 'ptag';
    const typeAttr = btnType ? ` type="${btnType}"` : '';
    el.innerHTML = `${t}<button${typeAttr} data-rm="${t}">×</button>`;
    box.insertBefore(el, inputEl);
  }
}
function tagIsSelected(selected, t) {
  return selected.some((s) => tagEq(s, t));
}
function showTagSugIn(listEl, q, selectedTags, { max = 8, highlight = false, addBtnAttrs = '' } = {}) {
  if (!listEl) return;
  q = (q || '').trim().toLowerCase();
  let matches = sortTagsByRank([...tagLib].filter((t) => !tagIsSelected(selectedTags, t)));
  if (q) matches = matches.filter((t) => t.includes(q));
  matches = matches.slice(0, max);
  const canCreate = q && ![...tagLib].some((t) => tagEq(t, q)) && !tagIsSelected(selectedTags, q);
  if (highlight) {
    let html = '';
    if (canCreate) {
      html += `<button data-add="${q}" class="create"><span class="ic">+</span><span>Create "<b>${q}</b>"</span></button>`;
    }
    html += matches.map((t) => `<button data-add="${t}"><span class="ic dot"></span><span>${q ? hl(t, q) : t}</span></button>`).join('');
    if (!html) html = '<div class="sug-empty">Start typing to create a tag</div>';
    listEl.innerHTML = html;
    listEl.classList.add('open');
    return;
  }
  if (!matches.length && !canCreate) {
    listEl.classList.remove('open');
    listEl.innerHTML = '';
    return;
  }
  listEl.classList.add('open');
  listEl.innerHTML = matches.map((t) => `<button type="button" ${addBtnAttrs}data-add="${t}"><span class="ic dot"></span>${t}</button>`).join('')
    + (canCreate ? `<button type="button" ${addBtnAttrs}data-add="${q}">Create “${q}”</button>` : '');
}
function renderTagPills() {
  renderTagPillsIn(document.getElementById('tagBox'), tagsSel, document.getElementById('tagInput'));
}
function addTag(t) {
  t = t.trim().toLowerCase();
  if (!t || tagsSel.some((x) => x.toLowerCase() === t)) return;
  tagsSel.push(t);
  rememberTag(t);
  renderTagPills();
  document.getElementById('tagInput').value = '';
  showSug('');
}
function tagEq(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }
function hl(t, q) { const i = t.indexOf(q); return i < 0 ? t : t.slice(0, i) + '<b>' + t.slice(i, i + q.length) + '</b>' + t.slice(i + q.length); }
function showSug(q) {
  showTagSugIn(document.getElementById('tagSug'), q, tagsSel, { max: 6, highlight: true });
}
function uniqueName(base) {
  if (!sounds.some((s) => s.name.toLowerCase() === base.toLowerCase())) return base;
  let i = 1;
  while (sounds.some((s) => s.name.toLowerCase() === `${base} (${i})`.toLowerCase())) i++;
  return `${base} (${i})`;
}
async function readFormFolder() {
  let folderVal = document.getElementById('fFolder').value;
  if (folderVal === '__new') {
    const nm = document.getElementById('fNewFolder').value.trim();
    if (nm) {
      const id = await window.api.folders.create(nm);
      folders = await window.api.folders.list();
      refreshFolderSelect();
      return id;
    }
    return null;
  }
  return folderVal ? Number(folderVal) : null;
}
function readFormMeta() {
  const noKey = document.getElementById('fNoKey').classList.contains('on');
  const root = noKey ? null : parseInt(document.getElementById('fRoot').value, 10);
  const qual = noKey ? null : document.querySelector('#fQual .on').dataset.q;
  const bpm = parseInt(document.getElementById('fBpm').value, 10);
  const bars = parseInt(document.getElementById('fBars').value, 10);
  return { root, qual, noKey, bpm: isNaN(bpm) ? 120 : bpm, bars: isNaN(bars) ? null : bars, tags: [...tagsSel] };
}
async function doAdd() {
  const f = readFormMeta();
  const folderId = await readFormFolder();
  if (popupMode === 'edit' && editingId != null) {
    let nm = document.getElementById('fName').value.trim() || pending[0]?.name || 'Untitled';
    if (!addAnyway && await window.api.sounds.nameExists(nm, editingId)) {
      document.getElementById('dupeTxt').innerHTML = `Another sound is already named <b>${nm}</b>.`;
      document.getElementById('dupe').classList.add('show');
      document.getElementById('addBtn').textContent = 'Save anyway';
      addAnyway = true;
      return;
    }
    const before = soundMetaFromApp(sounds.find((x) => x.id === editingId));
    const bars = barsForItem(pending[0], f.bpm);
    await window.api.sounds.update(editingId, {
      name: nm, keyRoot: f.root, keyQuality: f.qual, bpm: f.bpm, bars, tags: f.tags, folderId,
    });
    const after = {
      id: editingId, name: nm, keyRoot: f.root, keyQuality: f.qual, bpm: f.bpm, bars,
      tags: [...f.tags], folderId, folders: before?.folders || [],
    };
    if (folderId != null && after.folders && !after.folders.includes(folderId)) {
      await window.api.sounds.addToFolder(editingId, folderId);
      after.folders = [...after.folders, folderId];
    }
    recordSoundMetaHist(before, after, 'Edit metadata');
    const wasPlaying = state.playing === editingId;
    if (wasPlaying) { state.playing = null; setRowLoading(editingId, false); stopAudio({ fast: true }); }
    closePopup();
    await reloadLibrary();
    if (wasPlaying) {
      const s = sounds.find((x) => x.id === editingId);
      if (s) await beginPlay(editingId);
    }
    render();
    toast(`Updated <b>${nm}</b>`);
    return;
  }
  const bulk = pending.length > 1;
  if (!bulk) {
    let nm = document.getElementById('fName').value.trim() || pending[0].name;
    if (!addAnyway && await window.api.sounds.nameExists(nm)) {
      document.getElementById('dupeTxt').innerHTML = `A sound named <b>${nm}</b> already exists.`;
      document.getElementById('dupe').classList.add('show');
      document.getElementById('addBtn').textContent = 'Add anyway';
      addAnyway = true;
      return;
    }
    nm = uniqueName(nm);
    const bars = barsForItem(pending[0], f.bpm);
    await importPendingItem(pending[0], folderId, {
      name: nm, keyRoot: f.root, keyQuality: f.qual, bpm: f.bpm, bars, tags: f.tags,
    });
    toast(`Added <b>${nm}</b> to ${folderName(folderId)}`);
  } else {
    for (const p of pending) {
      const nm = uniqueName(p.name);
      const bars = barsForItem(p, f.bpm);
      await importPendingItem(p, folderId, {
        name: nm, keyRoot: f.root, keyQuality: f.qual, bpm: f.bpm, bars, tags: f.tags,
      });
    }
    toast(`Added <b>${pending.length}</b> sounds to ${folderName(folderId)}`);
  }
  lastMeta.tags = [...f.tags];
  lastMeta.root = f.noKey ? lastMeta.root : f.root;
  lastMeta.qual = f.noKey ? lastMeta.qual : f.qual;
  lastMeta.noKey = f.noKey;
  lastMeta.bpm = document.getElementById('fBpm').value;
  lastMeta.bars = pending.length === 1
    ? String(barsForItem(pending[0], f.bpm) ?? '')
    : '';
  lastMeta.folder = folderId != null ? String(folderId) : '';
  closePopup();
  if (['favorites', 'user'].includes(state.folder)) state.folder = 'all';
  const t0 = Date.now();
  await reloadLibrary();
  sounds.filter((s) => s.add >= t0 - 200).forEach((s) => { s._new = true; });
  render();
  const el = document.querySelector('.row.justadded');
  if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function toggleNewFolder() { document.getElementById('newFolderWrap').classList.toggle('show', document.getElementById('fFolder').value === '__new'); }
function refreshFolderSelect() {
  const sel = document.getElementById('fFolder');
  const cur = sel.value;
  sel.innerHTML = folders.map((f) => `<option value="${f.id}">${f.name}</option>`).join('') + '<option value="__new">＋ New folder…</option>';
  if (cur && (folders.some((f) => String(f.id) === cur) || cur === '__new')) sel.value = cur;
}

async function filterDropFiles(fileList) {
  const allowed = [];
  let skippedInternal = 0;
  for (const file of fileList) {
    const p = window.api.getFilePath(file);
    if (p) {
      try {
        const r = await window.api.import.rejectDrop(p);
        if (r?.blocked) { skippedInternal++; continue; }
      } catch (_) {}
    }
    allowed.push(file);
  }
  if (skippedInternal) {
    toast(`Skipped <b>${skippedInternal}</b> file${skippedInternal > 1 ? 's' : ''} — already in your library`);
  }
  return allowed;
}

async function intake(fileList) {
  const files = [...fileList].filter((f) => /\.wav$/i.test(f.name) || /wav|wave/i.test(f.type));
  const rejected = [...fileList].length - files.length;
  if (rejected > 0) toast(`Skipped <b>${rejected}</b> non-WAV file${rejected > 1 ? 's' : ''} — WAV only`);
  if (!files.length) return;
  const allowed = await filterDropFiles(files);
  if (!allowed.length) return;
  const items = await Promise.all(allowed.map(readWavFile));
  openPopup(items);
}

/* ---- events ---- */
document.addEventListener('click', async (e) => {
  const cov = e.target.closest('[data-cover]');
  if (cov) {
    e.stopPropagation();
    openCoverPicker(+cov.dataset.cover);
    return;
  }
  const exp = e.target.closest('[data-exp]');
  if (exp) {
    e.stopPropagation();
    const id = +exp.dataset.exp;
    try {
      const r = await window.api.folders.export(id);
      if (r) toast(`Exported <b>${r.soundCount}</b> sounds → pack saved`);
    } catch (err) { toast('Export failed — ' + err.message); }
    return;
  }
  const f = e.target.closest('[data-f]');
  if (f) {
    if (f.classList.contains('folder') && skipFolderClick) return;
    const next = f.dataset.f;
    if (state.folder === 'stem-cutter' && next !== 'stem-cutter') await discardStemSession(false);
    if (state.folder === 'weave' && next !== 'weave') weaveStopIfPlaying();
    const wasLibrary = !['user', 'stem-cutter', 'weave'].includes(state.folder);
    if (['user', 'stem-cutter', 'weave'].includes(next)) {
      if (wasLibrary) resetListSort();
      clearSampleSelection();
    }
    if (String(state.folder) === String(next) && !['all', 'user', 'stem-cutter', 'weave'].includes(next)) state.folder = 'all';
    else state.folder = next;
    if (!['user', 'stem-cutter', 'weave'].includes(next)) weavePoolFolder = next;
    state.tag = null;
    render();
    return;
  }
  const rowMenuBtn = e.target.closest('[data-rowmenu]');
  if (rowMenuBtn) {
    e.stopPropagation();
    e.preventDefault();
    const id = +rowMenuBtn.dataset.rowmenu;
    const menu = document.getElementById('soundMenu');
    if (menu.classList.contains('open') && soundMenuId === id) closeSoundMenu();
    else openSoundMenu(id, rowMenuBtn);
    return;
  }
  const p = e.target.closest('[data-play]');
  if (p) {
    e.stopPropagation();
    const id = +p.dataset.play;
    await beginPlay(id);
    return;
  }
  const waveHit = e.target.closest('.wave');
  if (waveHit) {
    e.stopPropagation();
    const row = waveHit.closest('.row');
    if (!row) return;
    const id = +row.dataset.id;
    const s = sounds.find((x) => x.id === id);
    if (!s) return;
    if (dawSyncArmedOnly()) {
      await armDawPreview(id);
      return;
    }
    const rect = waveHit.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    if (state.playing === id) seekTo(frac);
    else await beginPlay(id, frac);
    return;
  }
  const tag = e.target.closest('[data-tag]');
  if (tag) { e.stopPropagation(); const id = tag.dataset.tag; state.tag = state.tag && tagEq(state.tag, id) ? null : id; render(); return; }
  const row = e.target.closest('.row');
  if (row && !e.target.closest('.rowact')) {
    const id = +row.dataset.id;
    if (state.sel === id) clearSampleSelection();
    else selectSample(id);
    return;
  }
});

document.getElementById('qualFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.q = b.dataset.q;
  document.querySelectorAll('#qualFilter button').forEach((x) => x.classList.toggle('on', x === b));
  renderList();
});

const SORTS = [
  ['add', 'Date added'], ['bpm', 'BPM'], ['key', 'Key'], ['name', 'Name'],
  ['author', 'Author'], ['fit', 'Fit'], ['played', 'Recently played'],
];
const SORT_LABELS = Object.fromEntries(SORTS);

function defaultSortDir(sort) {
  return (sort === 'add' || sort === 'played') ? 'desc' : 'asc';
}

function resetListSort() {
  state.sort = 'add';
  state.sortDir = 'desc';
  syncSortUi();
}

function syncSortUi() {
  const label = SORT_LABELS[state.sort] || 'Date added';
  const sortLabel = document.getElementById('sortLabel');
  if (sortLabel) sortLabel.textContent = label;
  document.querySelectorAll('#sortMenu button').forEach((x) => {
    x.classList.toggle('sel', x.dataset.sort === state.sort);
  });
  document.querySelectorAll('.listhead .h-sort').forEach((btn) => {
    const col = btn.dataset.sortCol;
    const active = state.sort === col;
    btn.classList.toggle('active', active);
    const arrow = btn.querySelector('.sort-arrow');
    if (arrow) arrow.textContent = active ? (state.sortDir === 'asc' ? '↑' : '↓') : '';
    btn.setAttribute('aria-sort', active ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
  });
}

async function toggleColumnSort(col) {
  const prevSort = state.sort;
  if (state.sort === col) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
  else {
    state.sort = col;
    state.sortDir = defaultSortDir(col);
  }
  if (prevSort === 'played' && state.sort !== 'played' && state.playing != null) await commitPlayed(state.playing);
  syncSortUi();
  renderList();
}

document.getElementById('sortMenu').innerHTML = SORTS.map(([v, l]) =>
  `<button data-sort="${v}" class="${state.sort === v ? 'sel' : ''}">${l}<span class="ck">✓</span></button>`).join('');
document.getElementById('sortBtn').addEventListener('click', (e) => { e.stopPropagation(); document.getElementById('sortMenu').classList.toggle('open'); });
document.getElementById('sortMenu').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-sort]'); if (!b) return;
  const prevSort = state.sort;
  state.sort = b.dataset.sort;
  state.sortDir = defaultSortDir(state.sort);
  if (prevSort === 'played' && state.sort !== 'played' && state.playing != null) await commitPlayed(state.playing);
  syncSortUi();
  document.getElementById('sortMenu').classList.remove('open');
  renderList();
});
document.querySelector('.listhead')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-sort-col]');
  if (!btn) return;
  e.stopPropagation();
  toggleColumnSort(btn.dataset.sortCol);
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.sortwrap')) document.getElementById('sortMenu').classList.remove('open');
  if (!e.target.closest('.keysel')) document.getElementById('keyPop').classList.remove('open');
  if (!e.target.closest('.tagsug')) {
    document.getElementById('tagSug')?.classList.remove('open');
    document.getElementById('stemTagSug')?.classList.remove('open');
  }
  if (!e.target.closest('[data-rowmenu]') && !e.target.closest('#soundMenu')) closeSoundMenu();
  if (!e.target.closest('#folderMenu') && !e.target.closest('.folder')) closeFolderMenu();
});

document.getElementById('folders').addEventListener('contextmenu', (e) => {
  const folder = e.target.closest('.folder');
  if (!folder) return;
  e.preventDefault();
  openFolderMenu(+folder.dataset.f, e.clientX, e.clientY);
});
document.getElementById('folderMenu').addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!folderMenuId) return;
  const renameBtn = e.target.closest('[data-folder-rename]');
  const keepBtn = e.target.closest('[data-folder-del-keep]');
  const allBtn = e.target.closest('[data-folder-del-all]');
  if (renameBtn) {
    const f = folders.find((x) => x.id === folderMenuId);
    if (f) openFolderNameDialog('rename', { folderId: folderMenuId, defaultName: f.name });
    return;
  }
  if (keepBtn) await deleteFolderAction(folderMenuId, false);
  else if (allBtn) await deleteFolderAction(folderMenuId, true);
});
document.getElementById('undoBtn').addEventListener('click', () => doUndo());
document.getElementById('redoBtn').addEventListener('click', () => doRedo());

document.getElementById('soundMenu').addEventListener('click', async (e) => {
  e.stopPropagation();
  const editBtn = e.target.closest('[data-edit]');
  const favToggleBtn = e.target.closest('[data-fav-toggle]');
  const delBtn = e.target.closest('[data-del]');
  const addBtn = e.target.closest('[data-folder-add]');
  const remBtn = e.target.closest('[data-folder-rem]');
  const clearBtn = e.target.closest('[data-folder-clear]');
  if (!soundMenuId) return;
  const sid = soundMenuId;
  if (editBtn) {
    const s = sounds.find((x) => x.id === sid);
    if (s) openEditPopup(s);
    return;
  }
  if (favToggleBtn) {
    await toggleFavorite(sid);
    const updated = sounds.find((x) => x.id === sid);
    if (updated) buildSoundMenu(updated);
    return;
  }
  if (addBtn && !addBtn.disabled) {
    const folderId = +addBtn.dataset.folderAdd;
    try {
      const folderIds = await window.api.sounds.addToFolder(sid, folderId);
      recordFolderMembershipHist(sid, folderId, true, folderName(folderId));
      const s = sounds.find((x) => x.id === sid);
      if (s) { s.folders = folderIds; if (s.folder == null) s.folder = folderId; }
      renderFolders();
      renderList();
      buildSoundMenu(sounds.find((x) => x.id === sid));
      toast(`Added to <b>${folderName(folderId)}</b>`);
    } catch (err) { toast('Could not add to folder — ' + err.message); }
    return;
  }
  if (remBtn) {
    const folderId = +remBtn.dataset.folderRem;
    try {
      const folderIds = await window.api.sounds.removeFromFolder(sid, folderId);
      recordFolderMembershipHist(sid, folderId, false, folderName(folderId));
      const s = sounds.find((x) => x.id === sid);
      if (s) { s.folders = folderIds; s.folder = folderIds[0] ?? null; }
      renderFolders();
      renderList();
      const updated = sounds.find((x) => x.id === sid);
      if (updated && updated.folders.length) buildSoundMenu(updated);
      else closeSoundMenu();
      toast(`Removed from <b>${folderName(folderId)}</b>`);
    } catch (err) { toast('Could not remove from folder — ' + err.message); }
    return;
  }
  if (clearBtn) {
    const s0 = sounds.find((x) => x.id === sid);
    const beforeFolders = [...(s0?.folders || [])];
    try {
      await window.api.sounds.clearFolders(sid);
      if (beforeFolders.length) recordClearFoldersHist(sid, beforeFolders);
      const s = sounds.find((x) => x.id === sid);
      if (s) { s.folders = []; s.folder = null; }
      renderFolders();
      renderList();
      closeSoundMenu();
      toast('Removed from <b>all folders</b>');
    } catch (err) { toast('Could not update folders — ' + err.message); }
    return;
  }
  if (delBtn) {
    const s = sounds.find((x) => x.id === sid);
    if (s) {
      const snap = await window.api.sounds.snapshot(s.id);
      if (state.playing === s.id) { state.playing = null; setRowLoading(s.id, false); stopAudio({ fast: true }); }
      await window.api.sounds.delete(s.id);
      if (snap) recordSoundDeleteHist(snap);
      purgeAudioForSound(s.id);
      closeSoundMenu();
      await reloadLibrary();
      render();
      toast(`Removed <b>${s.name}</b>`);
    }
  }
});

const si = document.getElementById('searchInput');
si.addEventListener('focus', () => { state.searchFocus = true; document.getElementById('search').classList.add('focused'); });
si.addEventListener('blur', () => { state.searchFocus = false; document.getElementById('search').classList.remove('focused'); });
si.addEventListener('input', () => { state.search = si.value; renderList(); });
si.addEventListener('keydown', (e) => { if (e.key === 'Escape') si.blur(); });

const knob = document.getElementById('knob');
const SPEEDS = [0.5, 1, 2];
let knobDrag = null;
function setSpeed(sp) {
  if (sp === state.speed) return;
  state.speed = sp;
  updateTransport();
  invalidateStretchCache();
  setSpeedLive();
  schedulePrefetchAfterTransport();
  renderList();
}
knob.addEventListener('pointerdown', (e) => { knobDrag = { y: e.clientY, idx: SPEEDS.indexOf(state.speed) }; knob.setPointerCapture(e.pointerId); e.preventDefault(); });
knob.addEventListener('pointermove', (e) => { if (!knobDrag) return; const dy = knobDrag.y - e.clientY; const idx = Math.max(0, Math.min(2, knobDrag.idx + Math.round(dy / 28))); setSpeed(SPEEDS[idx]); });
knob.addEventListener('pointerup', () => { knobDrag = null; });
knob.addEventListener('lostpointercapture', () => { knobDrag = null; });
knob.addEventListener('wheel', (e) => { e.preventDefault(); setSpeed(SPEEDS[Math.max(0, Math.min(2, SPEEDS.indexOf(state.speed) + (e.deltaY < 0 ? 1 : -1)))]); }, { passive: false });

const volKnob = document.getElementById('volKnob');
let volKnobDrag = null;
function setPreviewVolume(v, { persist = true } = {}) {
  const next = clampPreviewVolume(v);
  if (Math.abs(next - state.previewVolume) < 0.001) return;
  applyMasterVolume(next);
  updateVolKnobVisual();
  if (persist) {
    userSettings.previewVolume = next;
    window.api.settings.set({ previewVolume: next });
  }
}
volKnob?.addEventListener('pointerdown', (e) => {
  volKnobDrag = { y: e.clientY, vol: state.previewVolume };
  volKnob.setPointerCapture(e.pointerId);
  e.preventDefault();
});
volKnob?.addEventListener('pointermove', (e) => {
  if (!volKnobDrag) return;
  const dy = volKnobDrag.y - e.clientY;
  setPreviewVolume(volKnobDrag.vol + dy / 120);
});
volKnob?.addEventListener('pointerup', () => { volKnobDrag = null; });
volKnob?.addEventListener('lostpointercapture', () => { volKnobDrag = null; });
volKnob?.addEventListener('wheel', (e) => {
  e.preventDefault();
  setPreviewVolume(state.previewVolume + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });
volKnob?.addEventListener('dblclick', () => setPreviewVolume(1));

document.getElementById('transportRewind')?.addEventListener('click', () => transportRewind());
document.getElementById('transportPlay')?.addEventListener('click', () => transportTogglePlay());
document.getElementById('transportForward')?.addEventListener('click', () => { void transportForward(); });

document.getElementById('playlistSync')?.addEventListener('click', () => {
  if (!bridgeLinked()) {
    toast('Load <b>Stem Rack Connect</b> in your DAW first');
    return;
  }
  state.playlistSync = !state.playlistSync;
  userSettings.playlistSync = state.playlistSync;
  window.api.settings.set({ playlistSync: state.playlistSync });
  updatePlaylistSyncUi();
  updateTransportPlayback();
  if (state.playlistSync && state.playing != null && !dawTransportPlaying()) {
    stopAudio({ fast: true });
    state.playing = null;
    if (state.sel != null) state.dawArmedId = state.sel;
    updatePlayingRows();
  }
  toast(state.playlistSync
    ? 'Playlist sync <b>on</b> — preview follows transport'
    : 'Playlist sync <b>off</b> — preview ignores transport');
});
document.getElementById('keyLock')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const before = transportSnap();
  state.keyLock = !state.keyLock;
  invalidateStretchCache();
  updateTransport();
  reprocessLive();
  schedulePrefetchAfterTransport();
  renderList();
  recordTransportHist(before, transportSnap(), 'Toggle key lock');
  toast(state.keyLock ? 'Key lock <b>on</b> — preview and drag match project key' : 'Key lock <b>off</b> — original pitch');
});
document.getElementById('keyBtn')?.addEventListener('click', (e) => {
  if (e.target.closest('#keyLock')) return;
  e.stopPropagation();
  document.getElementById('keyPop').classList.toggle('open');
});
document.getElementById('connBtn')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const next = !state.bridgeOverride;
  try {
    const st = await window.api.bridge.setStandaloneOverride(next);
    applyBridgeState(st);
    toast(next
      ? 'Connect <b>paused</b> — using standalone tempo'
      : 'Listening for <b>Stem Rack Connect</b> plugin in your DAW');
  } catch {
    toast('Connect control failed');
  }
});
document.getElementById('keyClear')?.addEventListener('click', () => {
  const before = transportSnap();
  state.root = null;
  invalidateStretchCache();
  renderKeyGrid(); updateTransport(); renderList(); reprocessLive();
  schedulePrefetchAfterTransport();
  recordTransportHist(before, transportSnap(), 'Clear project key');
  toast('Project key cleared — sounds play at their <b>original pitch</b>');
});
document.getElementById('keyGrid').addEventListener('click', (e) => {
  const b = e.target.closest('.pk'); if (!b) return;
  const before = transportSnap();
  state.root = +b.dataset.note;
  invalidateStretchCache();
  renderKeyGrid(); updateTransport(); renderList(); reprocessLive();
  schedulePrefetchAfterTransport();
  recordTransportHist(before, transportSnap(), 'Change project key');
  toast(`Project key → <b>${NOTES[state.root]} ${state.qual}</b> · keyed sounds will shift`);
});
document.querySelectorAll('#keyPop [data-pq]').forEach((b) => b.addEventListener('click', () => {
  const before = transportSnap();
  state.qual = b.dataset.pq; renderKeyGrid(); updateTransport(); renderList();
  if (state.root != null) {
    invalidateStretchCache();
    reprocessLive();
    schedulePrefetchAfterTransport();
  }
  recordTransportHist(before, transportSnap(), 'Change key quality');
}));

function setBpm(v, opts = {}) {
  const next = Math.max(40, Math.min(220, Math.round(v)));
  if (next === state.bpm) return;
  state.bpm = next;
  invalidateStretchCache();
  updateTransport();
  renderList();
  if (!opts.skipReprocess) reprocessDebounced();
  schedulePrefetchAfterTransport();
}
const bpmValEl = document.getElementById('bpmVal');
const bpmInputEl = document.getElementById('bpmInput');
let bpmDrag = null;
let bpmWheelBefore = null;
let bpmWheelT = null;

function startBpmEdit() {
  bpmInputEl.value = String(state.bpm);
  bpmValEl.hidden = true;
  bpmInputEl.hidden = false;
  bpmInputEl.focus();
  bpmInputEl.select();
}
function finishBpmEdit(commit) {
  if (bpmInputEl.hidden) return;
  const before = transportSnap();
  if (commit) {
    const v = parseInt(bpmInputEl.value, 10);
    if (!isNaN(v)) setBpm(v, { skipReprocess: false });
    else updateTransport();
    recordTransportHist(before, transportSnap(), 'Change BPM');
  }
  bpmInputEl.hidden = true;
  bpmValEl.hidden = false;
}
function endBpmDrag(e) {
  if (!bpmDrag) return;
  if (e?.pointerId != null && e.pointerId !== bpmDrag.pointerId) return;
  const drag = bpmDrag;
  bpmDrag = null;
  document.removeEventListener('pointermove', onBpmDragMove);
  document.removeEventListener('pointerup', onBpmDragUp);
  document.removeEventListener('pointercancel', onBpmDragUp);
  document.body.classList.remove('bpm-dragging');
  if (document.pointerLockElement) document.exitPointerLock();
  if (drag.moved && drag.startBpm !== state.bpm) {
    recordTransportHist(
      { ...transportSnap(), bpm: drag.startBpm },
      transportSnap(),
      'Change BPM',
    );
    reprocessDebounced();
  }
}
function onBpmDragMove(e) {
  if (!bpmDrag || e.pointerId !== bpmDrag.pointerId) return;
  if (e.movementY) bpmDrag.moved = true;
  bpmDrag.acc -= e.movementY * 0.14;
  setBpm(bpmDrag.startBpm + bpmDrag.acc, { skipReprocess: true });
}
function onBpmDragUp(e) {
  endBpmDrag(e);
}
document.getElementById('bpmUp').addEventListener('click', () => {
  const before = transportSnap();
  setBpm(state.bpm + 1);
  recordTransportHist(before, transportSnap(), 'Change BPM');
});
document.getElementById('bpmDown').addEventListener('click', () => {
  const before = transportSnap();
  setBpm(state.bpm - 1);
  recordTransportHist(before, transportSnap(), 'Change BPM');
});
bpmValEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!bpmWheelBefore) bpmWheelBefore = transportSnap();
  setBpm(state.bpm + (e.deltaY < 0 ? 1 : -1), { skipReprocess: true });
  clearTimeout(bpmWheelT);
  bpmWheelT = setTimeout(() => {
    if (bpmWheelBefore) recordTransportHist(bpmWheelBefore, transportSnap(), 'Change BPM');
    bpmWheelBefore = null;
    reprocessDebounced();
  }, 350);
}, { passive: false });
bpmValEl.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (bpmDrag?.moved) return;
  startBpmEdit();
});
bpmValEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !bpmInputEl.hidden) return;
  e.preventDefault();
  bpmDrag = { startBpm: state.bpm, acc: 0, moved: false, pointerId: e.pointerId };
  document.body.classList.add('bpm-dragging');
  bpmValEl.setPointerCapture(e.pointerId);
  document.addEventListener('pointermove', onBpmDragMove);
  document.addEventListener('pointerup', onBpmDragUp);
  document.addEventListener('pointercancel', onBpmDragUp);
  document.body.requestPointerLock({ unadjustedMovement: true }).catch(() => {});
});
document.addEventListener('pointerlockchange', () => {
  if (!document.pointerLockElement && bpmDrag) endBpmDrag();
});
bpmInputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); finishBpmEdit(true); }
  else if (e.key === 'Escape') { e.preventDefault(); finishBpmEdit(false); }
});
bpmInputEl.addEventListener('blur', () => finishBpmEdit(true));

function isTextEntryFocused() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable) return true;
  return false;
}

document.addEventListener('keydown', async (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey) {
    if (stemVerifyActive() && undoStemRemove()) {
      e.preventDefault();
      return;
    }
    if (document.activeElement?.closest('#popup, #tagInput, #bpmInput, #searchInput')) return;
    e.preventDefault();
    await doUndo();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && (e.key === 'Z' || (e.key === 'z' && e.shiftKey))) {
    if (document.activeElement?.closest('#popup, #tagInput, #bpmInput, #searchInput')) return;
    e.preventDefault();
    await doRedo();
    return;
  }
  if (state.searchFocus || document.getElementById('scrim').classList.contains('show')) return;
  if (isTextEntryFocused()) return;
  const arr = activeSet();
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    let i = arr.findIndex((s) => s.id === state.sel);
    i = e.key === 'ArrowDown' ? Math.min(arr.length - 1, i + 1) : Math.max(0, i - 1);
    if (arr[i]) {
      selectSample(arr[i].id);
      document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
    }
  } else if (e.code === 'Space') {
    e.preventDefault();
    if (isWeaveView()) weaveTogglePlay();
    else if (state.sel != null) await beginPlay(state.sel);
    else if (state.playing != null) await beginPlay(state.playing);
  } else if (/^[1-8]$/.test(e.key) && state.playing != null) {
    seekTo((parseInt(e.key, 10) - 1) / 8);
    toast(`Jump → segment <b>${e.key}/8</b>`);
  }
});

const dz = document.getElementById('dropzone');
const overlay = document.getElementById('overlay');
const fileInput = document.getElementById('fileInput');
dz.addEventListener('click', () => fileInput.click());
document.getElementById('newFolderSide').addEventListener('click', (e) => {
  e.stopPropagation();
  openFolderNameDialog('create');
});
document.getElementById('folderNameOk')?.addEventListener('click', () => submitFolderNameDialog());
document.getElementById('folderNameCancel')?.addEventListener('click', () => closeFolderNameDialog());
document.getElementById('folderNameCancel2')?.addEventListener('click', () => closeFolderNameDialog());
document.getElementById('folderNameScrim')?.addEventListener('click', (e) => {
  if (e.target.id === 'folderNameScrim') closeFolderNameDialog();
});
document.getElementById('folderNameInp')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); submitFolderNameDialog(); }
  if (e.key === 'Escape') { e.preventDefault(); closeFolderNameDialog(); }
});
fileInput.addEventListener('change', () => { if (fileInput.files.length) intake(fileInput.files); fileInput.value = ''; });
function isStemCutterView() { return state.folder === 'stem-cutter'; }
function stemCutterSessionActive() { return !!stemSession; }
function stemVerifyActive() {
  return stemCuts.length > 0 && !document.getElementById('stemVerify')?.hidden;
}

let dragDepth = 0;
function hasFiles(e) { return e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'); }
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (isStemCutterView()) {
    if (!stemCutterSessionActive()) document.getElementById('stemDropzone')?.classList.add('drag');
    return;
  }
  dragDepth++;
  overlay.classList.add('show');
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = stemCutterSessionActive() && isStemCutterView() ? 'none' : 'copy';
  if (isStemCutterView() && !stemCutterSessionActive()) document.getElementById('stemDropzone')?.classList.add('drag');
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (isStemCutterView()) {
    document.getElementById('stemDropzone')?.classList.remove('drag');
    return;
  }
  dragDepth--;
  if (dragDepth <= 0) { dragDepth = 0; overlay.classList.remove('show'); }
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  overlay.classList.remove('show');
  dz.classList.remove('hot');
  document.getElementById('stemDropzone')?.classList.remove('drag');
  if (!e.dataTransfer.files.length) return;
  if (isStemCutterView()) {
    if (stemCutterSessionActive()) {
      toast('Finish or discard the current loop before starting a new one');
      return;
    }
    intakeStemFile(e.dataTransfer.files);
  } else intake(e.dataTransfer.files);
});
dz.addEventListener('dragenter', () => dz.classList.add('hot'));
dz.addEventListener('dragleave', () => dz.classList.remove('hot'));

document.getElementById('fRoot').innerHTML = NOTES.map((n, i) => `<option value="${i}">${n}</option>`).join('');
document.getElementById('fFolder').addEventListener('change', toggleNewFolder);
document.getElementById('fBpm').addEventListener('input', () => {
  barsWarnDismissed = false;
  syncAutoBars();
  hideBarsWarn();
});
document.getElementById('fBpm').addEventListener('blur', scheduleBarsWarnCheck);
document.getElementById('fBars').addEventListener('input', () => {
  barsWarnDismissed = false;
  hideBarsWarn();
});
document.getElementById('fBars').addEventListener('blur', scheduleBarsWarnCheck);
document.getElementById('barsWarnOk').addEventListener('click', () => {
  barsWarnDismissed = true;
  hideBarsWarn();
});
document.getElementById('fNoKey').addEventListener('click', () => {
  const on = !document.getElementById('fNoKey').classList.contains('on');
  document.getElementById('fNoKey').classList.toggle('on', on);
  document.getElementById('keyRow').classList.toggle('nokey', on);
});
document.querySelectorAll('#fQual [data-q]').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#fQual [data-q]').forEach((x) => x.classList.toggle('on', x === b));
}));
document.getElementById('popX').addEventListener('click', closePopup);
document.getElementById('cancelBtn').addEventListener('click', closePopup);
document.getElementById('scrim').addEventListener('mousedown', (e) => { if (e.target.id === 'scrim') closePopup(); });
document.getElementById('addBtn').addEventListener('click', () => doAdd());
document.getElementById('clearBtn').addEventListener('click', () => {
  tagsSel = []; renderTagPills();
  document.getElementById('fBpm').value = ''; document.getElementById('fBars').value = '';
  resetBarsWarn();
  document.getElementById('fNoKey').classList.remove('on'); document.getElementById('keyRow').classList.remove('nokey');
  document.getElementById('fRoot').value = 0;
  document.querySelectorAll('#fQual [data-q]').forEach((x) => x.classList.toggle('on', x.dataset.q === 'maj'));
  setKeyDetectHint('', '');
  toast('Cleared carried-over fields');
});

const tagInput = document.getElementById('tagInput');
document.getElementById('tagBox').addEventListener('click', () => tagInput.focus());
tagInput.addEventListener('focus', () => { document.getElementById('tagBox').classList.add('focus'); showSug(tagInput.value); });
tagInput.addEventListener('blur', () => document.getElementById('tagBox').classList.remove('focus'));
tagInput.addEventListener('input', () => showSug(tagInput.value));
tagInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (tagInput.value.trim()) addTag(tagInput.value); }
  else if (e.key === 'Backspace' && !tagInput.value && tagsSel.length) { tagsSel.pop(); renderTagPills(); showSug(''); }
});
document.getElementById('tagSug').addEventListener('mousedown', (e) => { const b = e.target.closest('[data-add]'); if (b) { e.preventDefault(); addTag(b.dataset.add); } });
document.getElementById('tagBox').addEventListener('click', (e) => { const rm = e.target.closest('[data-rm]'); if (rm) { tagsSel = tagsSel.filter((t) => t !== rm.dataset.rm); renderTagPills(); } });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('scrim').classList.contains('show')) closePopup();
  if (e.key === 'Escape' && document.getElementById('stemBpmScrim')?.classList.contains('show')) {
    closeStemBpmPreview();
    discardStemSession();
  }
  if (e.key === 'Escape' && document.getElementById('stemCutScrim')?.classList.contains('show')) {
    closeStemCutPopup();
    discardStemSession();
  }
  if (e.key === 'Escape' && document.getElementById('weavePickScrim')?.classList.contains('show')) closeWeavePick();
  if (e.code === 'Space' && document.getElementById('stemBpmScrim')?.classList.contains('show')) {
    const active = document.activeElement;
    const tag = active?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || active?.isContentEditable) return;
    e.preventDefault();
    void toggleStemBpmPlayback();
  }
});

(function () {
  const btn = document.getElementById('themeBtn'), root = document.documentElement;
  function setDark(on, persist) {
    if (isNebulaSurface() && !on) return;
    root.dataset.theme = on ? 'dark' : '';
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    userSettings.darkMode = on;
    if (persist) window.api.settings.set({ darkMode: on });
    try { render(); } catch (_) {}
    refreshSpaceParticles();
    if (isNebulaSurface() && window.nebulaBg?.isRunning?.()) window.nebulaBg.refreshTheme();
  }
  if (btn) btn.addEventListener('click', () => {
    if (isNebulaSurface()) return;
    setDark(root.dataset.theme !== 'dark', true);
  });
  window.applyDarkMode = (on) => setDark(!!on, false);
})();

document.getElementById('userName').addEventListener('change', async (e) => {
  userSettings.username = e.target.value.trim();
  await window.api.settings.set({ username: userSettings.username });
  renderSmart();
});
document.getElementById('userName').addEventListener('input', () => renderSmart());

async function refreshExportCacheStats() {
  const el = document.getElementById('exportCacheStats');
  if (!el) return;
  try {
    const s = await window.api.exports.stats();
    const used = s.bytesLabel || `${(s.bytes / (1024 * 1024)).toFixed(1)} MB`;
    el.textContent = `${s.count} file${s.count === 1 ? '' : 's'} · ${used} of ${s.maxBytesMb} MB`;
  } catch (_) {
    el.textContent = 'Unavailable';
  }
}
document.getElementById('exportCacheReveal')?.addEventListener('click', async () => {
  try { await window.api.exports.reveal(); } catch (_) {}
});
document.getElementById('exportCacheClear')?.addEventListener('click', async () => {
  try {
    await window.api.exports.clear();
    invalidateDragExportCache();
    await refreshExportCacheStats();
    toast('Export cache <b>cleared</b>');
  } catch (err) {
    toast('Could not clear cache — ' + err.message);
  }
});

let pendingUpdate = null;

async function refreshAppUpdateUi() {
  const verEl = document.getElementById('appVersionLine');
  const dlBtn = document.getElementById('updateDownloadBtn');
  const notesEl = document.getElementById('updateNotes');
  if (!verEl || !window.api.updater) return;
  try {
    const info = await window.api.updater.info();
    verEl.textContent = `Version ${info.currentVersion}`;
    if (!info.channelConfigured) {
      verEl.textContent += ' · updates via new installer zip';
    }
  } catch (_) {
    verEl.textContent = 'Version unknown';
  }
  if (dlBtn) dlBtn.hidden = !pendingUpdate;
  if (notesEl) {
    if (pendingUpdate?.notes) {
      notesEl.hidden = false;
      notesEl.textContent = pendingUpdate.notes;
    } else {
      notesEl.hidden = true;
      notesEl.textContent = '';
    }
  }
}

function applyUpdateCheckResult(r) {
  const dlBtn = document.getElementById('updateDownloadBtn');
  const notesEl = document.getElementById('updateNotes');
  if (!r?.ok && r?.status === 'unconfigured') {
    pendingUpdate = null;
    toast(r.message || 'Updates not configured');
    refreshAppUpdateUi();
    return;
  }
  if (!r?.ok) {
    pendingUpdate = null;
    toast('Update check failed — ' + (r?.message || 'unknown error'));
    refreshAppUpdateUi();
    return;
  }
  if (r.status === 'current') {
    pendingUpdate = null;
    toast(`You're on the latest beta (<b>${r.latestVersion || r.currentVersion}</b>)`);
  } else if (r.status === 'available') {
    pendingUpdate = r;
    if (dlBtn) dlBtn.hidden = false;
    if (notesEl && r.notes) {
      notesEl.hidden = false;
      notesEl.textContent = r.notes;
    }
    toast(`Update available: <b>${r.latestVersion}</b> — open User settings to download`);
  }
  refreshAppUpdateUi();
}

document.getElementById('updateCheckBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('updateCheckBtn');
  if (btn) btn.disabled = true;
  try {
    applyUpdateCheckResult(await window.api.updater.check());
  } catch (err) {
    toast('Update check failed — ' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('updateDownloadBtn')?.addEventListener('click', async () => {
  const url = pendingUpdate?.installerUrl || pendingUpdate?.pkgUrl;
  if (!url) return;
  const btn = document.getElementById('updateDownloadBtn');
  if (btn) btn.disabled = true;
  toast('Downloading update…');
  try {
    const r = await window.api.updater.download(url);
    if (!r?.ok) throw new Error(r?.error || 'Download failed');
    toast('Installer downloaded — follow the prompts, then reopen Stem Rack');
    pendingUpdate = null;
    refreshAppUpdateUi();
  } catch (err) {
    toast('Could not download update — ' + err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

if (window.api.updater?.onAvailable) {
  window.api.updater.onAvailable((r) => {
    pendingUpdate = r;
    refreshAppUpdateUi();
    toast(`Update available: <b>${r.latestVersion}</b> — User → Download update`);
  });
}

document.getElementById('themeGrid').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-theme]');
  if (!card) return;
  userSettings.theme = card.dataset.theme;
  applyMood(userSettings.theme);
  await window.api.settings.set({ theme: userSettings.theme });
  renderThemes();
});
document.getElementById('surfaceGrid').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-surface]');
  if (!card) return;
  userSettings.surface = card.dataset.surface;
  applySurface(userSettings.surface);
  await window.api.settings.set({ surface: userSettings.surface });
  renderSurfaces();
});

document.getElementById('bgMotionBtn')?.addEventListener('click', async () => {
  userSettings.bgMotion = !userSettings.bgMotion;
  applyBackgroundFx();
  await window.api.settings.set({ bgMotion: userSettings.bgMotion });
});

document.getElementById('bgLiquidBtn')?.addEventListener('click', async () => {
  userSettings.bgLiquid = !userSettings.bgLiquid;
  applyBackgroundFx();
  await window.api.settings.set({ bgLiquid: userSettings.bgLiquid });
});

document.getElementById('bgSpaceParticlesBtn')?.addEventListener('click', async () => {
  userSettings.bgSpaceParticles = !userSettings.bgSpaceParticles;
  applySpaceParticlesFx();
  await window.api.settings.set({ bgSpaceParticles: userSettings.bgSpaceParticles });
});

document.getElementById('bgSpaceDotsBtn')?.addEventListener('click', async () => {
  userSettings.bgSpaceDots = !userSettings.bgSpaceDots;
  applySpaceDotGridFx();
  await window.api.settings.set({ bgSpaceDots: userSettings.bgSpaceDots });
});

document.getElementById('bgNebulaAuroraBtn')?.addEventListener('click', async () => {
  userSettings.bgNebulaAurora = !userSettings.bgNebulaAurora;
  if (isNebulaSurface()) {
    window.nebulaBg?.setOptions({ aurora: userSettings.bgNebulaAurora });
  }
  syncBgToggleUi();
  await window.api.settings.set({ bgNebulaAurora: userSettings.bgNebulaAurora });
});

document.getElementById('bgNebulaDotsBtn')?.addEventListener('click', async () => {
  userSettings.bgNebulaDots = !userSettings.bgNebulaDots;
  if (isNebulaSurface()) {
    window.nebulaBg?.setOptions({ dots: userSettings.bgNebulaDots });
  }
  syncBgToggleUi();
  await window.api.settings.set({ bgNebulaDots: userSettings.bgNebulaDots });
});

document.getElementById('importPackBtn').addEventListener('click', async () => {
  try {
    const r = await window.api.import.pack();
    if (!r) return;
    await reloadLibrary();
    refreshFolderSelect();
    state.folder = String(r.folderId);
    render();
    toast(`Imported <b>${r.folderName}</b> — ${r.imported} sound${r.imported === 1 ? '' : 's'}`);
  } catch (err) { toast('Import failed — ' + err.message); }
});

/* ---- Stem Cutter ---- */
let stemSession = null;
let stemCuts = [];
let stemCutPlan = null;
let stemPlaying = null;
let stemStemSrc = null;
let stemTags = [];
let stemBpmResizeObs = null;
let stemBpmView = { zoom: 1, pan: 0 };
let stemBpmDrag = null;
let stemBpmPlay = null;
let stemBpmPlayRaf = 0;
let stemBpmPlayPos = 0;
let stemBpmPlaying = false;
let stemBpmLoopRegion = null;
let stemBpmSelectDraft = null;
let stemBpmAlignNudge = 0;
let stemBpmPointer = null;
const STEM_BPM_NUDGE_SEC = 0.008;
const STEM_BPM_MAX_NUDGE_SEC = 0.2;
let stemRemoveHist = [];
let stemPlayRaf = null;
let stemPlayLoading = null;
let stemCutMode = 'auto';
let stemManualSegs = [];
let stemManualDraft = {};
let stemManualSel = -1;
let stemCutResizeObs = null;
let stemManualUid = 0;
let stemCutView = { zoom: 1, pan: 0 };
let stemCutDrag = null;

function stemCutVisibleRange() {
  const vis = 1 / stemCutView.zoom;
  const start = Math.max(0, Math.min(1 - vis, stemCutView.pan));
  return { start, end: start + vis };
}

function stemCutClampView() {
  const vis = 1 / stemCutView.zoom;
  stemCutView.pan = Math.max(0, Math.min(1 - vis, stemCutView.pan));
}

function stemCutZoomAt(factor, anchorFrac = 0.5) {
  const { start, end } = stemCutVisibleRange();
  const cursorTime = start + anchorFrac * (end - start);
  stemCutView.zoom = Math.max(1, Math.min(80, stemCutView.zoom * factor));
  const vis = 1 / stemCutView.zoom;
  stemCutView.pan = cursorTime - anchorFrac * vis;
  stemCutClampView();
}

function resetStemCutView() {
  stemCutView = { zoom: 1, pan: 0 };
  stemCutDrag = null;
  const canvas = document.getElementById('stemCutCanvas');
  canvas?.classList.remove('is-panning');
}

function resetStemVerifyMeta() {
  stemTags = [];
  document.getElementById('stemNoKey')?.classList.remove('on');
  document.getElementById('stemKeyRow')?.classList.remove('nokey');
  const root = document.getElementById('stemRoot');
  if (root) root.value = '0';
  document.querySelectorAll('#stemQual [data-q]').forEach((b) => b.classList.toggle('on', b.dataset.q === 'maj'));
}

function stemBpmVisibleRange() {
  const vis = 1 / stemBpmView.zoom;
  const start = Math.max(0, Math.min(1 - vis, stemBpmView.pan));
  return { start, end: start + vis };
}

function stemBpmClampView() {
  const vis = 1 / stemBpmView.zoom;
  stemBpmView.pan = Math.max(0, Math.min(1 - vis, stemBpmView.pan));
}

function stemBpmZoomAt(factor, anchorFrac = 0.5) {
  const { start, end } = stemBpmVisibleRange();
  const cursorTime = start + anchorFrac * (end - start);
  stemBpmView.zoom = Math.max(1, Math.min(80, stemBpmView.zoom * factor));
  const vis = 1 / stemBpmView.zoom;
  stemBpmView.pan = cursorTime - anchorFrac * vis;
  stemBpmClampView();
}

function resetStemBpmView() {
  stopStemBpmPlayback();
  stemBpmView = { zoom: 1, pan: 0 };
  stemBpmDrag = null;
  stemBpmPointer = null;
  stemBpmLoopRegion = null;
  stemBpmSelectDraft = null;
  stemBpmAlignNudge = 0;
  stemBpmPlayPos = 0;
}

function stemBpmBarSec() {
  const bpm = stemBpmValue();
  return bpm > 0 ? 240 / bpm : 0;
}

function stemBpmBarStartSec(bar) {
  return bar * stemBpmBarSec() + stemBpmAlignNudge;
}

function stemBpmBarFromSec(sec) {
  const barSec = stemBpmBarSec();
  if (!barSec) return 0;
  return Math.max(0, Math.floor((sec - stemBpmAlignNudge) / barSec));
}

function stemBpmSnapSecToBar(sec) {
  const barSec = stemBpmBarSec();
  const dur = stemSession?.audioBuffer?.duration ?? 0;
  if (!barSec || !dur) return sec;
  const rel = sec - stemBpmAlignNudge;
  const bar = Math.max(0, Math.round(rel / barSec));
  return Math.max(0, Math.min(dur, bar * barSec + stemBpmAlignNudge));
}

function stemBpmTotalBars() {
  const dur = stemSession?.audioBuffer?.duration ?? stemSession?.lengthSeconds ?? 0;
  const barSec = stemBpmBarSec();
  if (!dur || !barSec) return 0;
  return Math.max(1, Math.round((dur - stemBpmAlignNudge) / barSec));
}

function stemBpmClientToSec(clientX) {
  const canvas = document.getElementById('stemBpmCanvas');
  if (!canvas || !stemSession?.audioBuffer) return 0;
  const rect = canvas.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const { start, end } = stemBpmVisibleRange();
  const dur = stemSession.audioBuffer.duration;
  return dur * (start + frac * (end - start));
}

function stemBpmSecToClientX(sec) {
  const canvas = document.getElementById('stemBpmCanvas');
  if (!canvas || !stemSession?.audioBuffer) return 0;
  const rect = canvas.getBoundingClientRect();
  const dur = stemSession.audioBuffer.duration;
  const { start, end } = stemBpmVisibleRange();
  const viewStartSec = dur * start;
  const viewEndSec = dur * end;
  const frac = (sec - viewStartSec) / Math.max(0.0001, viewEndSec - viewStartSec);
  return rect.left + frac * rect.width;
}

function stemBpmLoopBounds() {
  if (!stemBpmLoopRegion) return null;
  const barSec = stemBpmBarSec();
  const start = stemBpmBarStartSec(stemBpmLoopRegion.startBar);
  const end = stemBpmBarStartSec(stemBpmLoopRegion.startBar + stemBpmLoopRegion.bars);
  return { start, end };
}

function stemBpmHitTest(clientX) {
  if (!stemBpmLoopRegion) return null;
  const bounds = stemBpmLoopBounds();
  if (!bounds) return null;
  const x0 = stemBpmSecToClientX(bounds.start);
  const x1 = stemBpmSecToClientX(bounds.end);
  const edgePx = 8;
  if (Math.abs(clientX - x0) <= edgePx) return { edge: 'left' };
  if (Math.abs(clientX - x1) <= edgePx) return { edge: 'right' };
  if (clientX > x0 + edgePx && clientX < x1 - edgePx) return { edge: 'body' };
  return null;
}

function stemBpmClampLoopRegion(reg) {
  const total = stemBpmTotalBars();
  if (!reg || total < 1) return null;
  let startBar = Math.max(0, Math.min(total - 1, Math.round(reg.startBar)));
  let bars = Math.max(1, Math.round(reg.bars));
  if (startBar + bars > total) bars = Math.max(1, total - startBar);
  return { startBar, bars };
}

function updateStemBpmPlayBtn() {
  const btn = document.getElementById('stemBpmPlayBtn');
  if (!btn) return;
  const ready = stemBpmPreparedFor(stemBpmValue()) && !!stemSession?.audioBuffer;
  btn.hidden = !ready;
  btn.classList.toggle('playing', stemBpmPlaying);
  btn.setAttribute('aria-pressed', stemBpmPlaying ? 'true' : 'false');
  btn.title = stemBpmPlaying ? 'Pause (Space)' : 'Play (Space)';
}

function updateStemBpmFooter() {
  const footer = document.getElementById('stemBpmVizFooter');
  const tools = document.getElementById('stemBpmTools');
  const prepared = stemBpmPreparedFor(stemBpmValue());
  if (footer) footer.hidden = false;
  if (tools) tools.hidden = !prepared;
  updateStemBpmPlayBtn();
}

function stopStemBpmPlayback() {
  if (stemBpmPlayRaf) {
    cancelAnimationFrame(stemBpmPlayRaf);
    stemBpmPlayRaf = 0;
  }
  if (stemBpmPlay) {
    const ctx = AC();
    stemBpmPlayPos = stemBpmPlay.offset + (ctx.currentTime - stemBpmPlay.startedAt);
    const bounds = stemBpmLoopBounds();
    if (bounds) {
      const len = bounds.end - bounds.start;
      if (len > 0) {
        let rel = stemBpmPlayPos - bounds.start;
        rel = ((rel % len) + len) % len;
        stemBpmPlayPos = bounds.start + rel;
      }
    }
    try { stemBpmPlay.src.stop(); } catch (_) { /* ignore */ }
    stemBpmPlay.src.disconnect();
    stemBpmPlay = null;
  }
  stemBpmPlaying = false;
  updateStemBpmPlayBtn();
  scheduleStemBpmRedraw();
}

function tickStemBpmPlayhead() {
  if (!stemBpmPlay) {
    stemBpmPlayRaf = 0;
    return;
  }
  const ctx = AC();
  const p = stemBpmPlay;
  const elapsed = ctx.currentTime - p.startedAt;
  stemBpmPlayPos = p.offset + elapsed;
  const bounds = stemBpmLoopBounds();
  if (bounds) {
    const len = bounds.end - bounds.start;
    if (len > 0) {
      let rel = stemBpmPlayPos - bounds.start;
      rel = ((rel % len) + len) % len;
      stemBpmPlayPos = bounds.start + rel;
    }
  } else {
    const dur = stemSession?.audioBuffer?.duration || 0;
    if (dur > 0) stemBpmPlayPos = ((stemBpmPlayPos % dur) + dur) % dur;
  }
  scheduleStemBpmRedraw();
  stemBpmPlayRaf = requestAnimationFrame(tickStemBpmPlayhead);
}

async function toggleStemBpmPlayback() {
  if (!stemSession?.audioBuffer || !stemBpmPreparedFor(stemBpmValue())) return;
  if (stemBpmPlaying) {
    stopStemBpmPlayback();
    return;
  }
  const buf = stemSession.audioBuffer;
  const bounds = stemBpmLoopBounds();
  let loopStart = 0;
  let loopEnd = buf.duration;
  if (bounds) {
    loopStart = Math.max(0, bounds.start);
    loopEnd = Math.min(buf.duration, bounds.end);
  }
  if (loopEnd - loopStart < 0.01) return;
  stemBpmPlayPos = stemBpmSnapSecToBar(
    stemBpmPlayPos < loopStart || stemBpmPlayPos >= loopEnd ? loopStart : stemBpmPlayPos,
  );
  if (stemBpmPlayPos < loopStart || stemBpmPlayPos >= loopEnd) stemBpmPlayPos = loopStart;

  const ctx = AC();
  if (ctx.state === 'suspended') await ctx.resume();
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.loopStart = loopStart;
  src.loopEnd = loopEnd;
  src.connect(masterOut());
  src.start(0, stemBpmPlayPos);
  stemBpmPlay = { src, startedAt: ctx.currentTime, offset: stemBpmPlayPos, loopStart, loopEnd };
  stemBpmPlaying = true;
  updateStemBpmPlayBtn();
  if (!stemBpmPlayRaf) tickStemBpmPlayhead();
}

function stemBpmSeekToSec(sec) {
  const dur = stemSession?.audioBuffer?.duration || 0;
  stemBpmPlayPos = stemBpmSnapSecToBar(Math.max(0, Math.min(dur, sec)));
  if (stemBpmPlaying) {
    stopStemBpmPlayback();
    void toggleStemBpmPlayback();
  } else {
    scheduleStemBpmRedraw();
  }
}

function nudgeStemBpmAlign(dir) {
  const next = stemBpmAlignNudge + dir * STEM_BPM_NUDGE_SEC;
  stemBpmAlignNudge = Math.max(-STEM_BPM_MAX_NUDGE_SEC, Math.min(STEM_BPM_MAX_NUDGE_SEC, next));
  if (stemBpmLoopRegion) stemBpmLoopRegion = stemBpmClampLoopRegion(stemBpmLoopRegion);
  scheduleStemBpmRedraw();
}

function updateStemBpmZoomUi() {
  const lbl = document.getElementById('stemBpmZoomLbl');
  const fit = document.getElementById('stemBpmZoomFit');
  if (lbl) lbl.textContent = `${Math.round(stemBpmView.zoom * 100)}%`;
  if (fit) fit.disabled = stemBpmView.zoom <= 1.01;
}

function clearStemBpmCanvas() {
  const canvas = document.getElementById('stemBpmCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 1) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.floor(rect.width * dpr));
  const h = Math.max(1, Math.floor(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.getContext('2d').clearRect(0, 0, w, h);
}

let stemBpmRedrawRaf = 0;
let stemBpmResizeRaf = 0;

function scheduleStemBpmRedraw() {
  if (stemBpmRedrawRaf) return;
  stemBpmRedrawRaf = requestAnimationFrame(() => {
    stemBpmRedrawRaf = 0;
    redrawStemBpmCanvas();
  });
}

/** Wait for modal layout + scrim fade before first paint. */
function scheduleStemBpmRedrawAfterLayout() {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => scheduleStemBpmRedraw());
  });
}

function onStemBpmVizResize() {
  if (stemBpmResizeRaf) cancelAnimationFrame(stemBpmResizeRaf);
  stemBpmResizeRaf = requestAnimationFrame(() => {
    stemBpmResizeRaf = 0;
    scheduleStemBpmRedraw();
  });
}

function setStemBpmVizPrepared(on) {
  const wrap = document.getElementById('stemBpmVizWrap');
  const prompt = document.getElementById('stemBpmPrompt');
  if (prompt) prompt.hidden = !!on;
  if (wrap) wrap.hidden = !on;
  wrap?.classList.toggle('ready', !!on);
}

function redrawStemBpmCanvas() {
  const canvas = document.getElementById('stemBpmCanvas');
  if (!canvas || !stemSession?.audioBuffer) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) {
    scheduleStemBpmRedrawAfterLayout();
    return;
  }
  const { start, end } = stemBpmVisibleRange();
  const dpr = window.devicePixelRatio || 1;
  const buckets = Math.min(4096, Math.max(400, Math.floor(rect.width * dpr * stemBpmView.zoom * 2)));
  const waveData = extractWavePeaks(stemSession.audioBuffer, buckets, start, end);
  const bpm = stemBpmValue();
  drawBarWaveform(canvas, waveData, {
    bpm: bpm || 0,
    showBarLabels: true,
    labelPosition: 'bottom',
    viewStart: start,
    viewEnd: end,
    fullDur: stemSession.audioBuffer.duration,
    loopRegion: stemBpmLoopRegion,
    selectDraft: stemBpmSelectDraft,
    alignNudgeSec: stemBpmAlignNudge,
    playheadSec: stemBpmPreparedFor(bpm) ? stemBpmPlayPos : null,
  });
  document.getElementById('stemBpmVizWrap')?.classList.add('ready');
  updateStemBpmZoomUi();
}

function stemBpmValue() {
  const fromSession = stemSession?.bpm;
  if (fromSession) return fromSession;
  const inp = document.getElementById('stemBpmInput');
  const v = inp ? parseInt(inp.value, 10) : NaN;
  return v > 0 ? v : null;
}

let stemBpmPrepareBusy = false;

function stemBpmPreparedFor(bpm) {
  return !!(stemSession?.prepared && stemSession.preparedBpm === bpm);
}

async function processStemLoopAtBpm(bpm) {
  if (!stemSession?.rawPath || stemBpmPrepareBusy) return false;
  stemBpmPrepareBusy = true;
  const cont = document.getElementById('stemBpmContinue');
  if (cont) {
    cont.disabled = true;
    cont.textContent = 'Preparing…';
  }
  try {
    const r = await window.api.stemCutter.processAtBpm({
      rawPath: stemSession.rawPath,
      tempDir: stemSession.tempDir,
      baseName: stemSession.baseName,
      fileName: stemSession.fileName,
      sourceExt: stemSession.sourceExt,
      bpm,
    });
    Object.assign(stemSession, r, { preparedBpm: bpm, barSnapped: !!r.trim?.barSnapped });
    stemBpmAlignNudge = 0;
    stemBpmLoopRegion = null;
    stemBpmPlayPos = 0;
    stopStemBpmPlayback();
    document.getElementById('stemBpmLen').textContent = fmtLen(r.lengthSeconds);
    const parts = [];
    if (r.convertedFromMp3) parts.push('MP3 → WAV');
    if (r.trim?.removedStartSec > 0.001) parts.push(`${r.trim.removedStartSec.toFixed(2)}s silence trimmed from start`);
    if (r.trim?.removedEndSec > 0.001 && !r.trim?.endTrimDeferredToBars) {
      parts.push(`${r.trim.removedEndSec.toFixed(2)}s trimmed from end`);
    } else if (r.trim?.endTrimDeferredToBars) {
      parts.push('partial tail kept — align bars, then continue');
    }
    if (parts.length) toast(parts.join(' · '));
    await loadStemSessionWave();
    renderStemBpmUi(bpm);
    void detectKeyForStemSession();
    setStemBpmVizPrepared(true);
    scheduleStemBpmRedrawAfterLayout();
    return true;
  } catch (err) {
    toast('Could not prepare loop — ' + err.message);
    return false;
  } finally {
    stemBpmPrepareBusy = false;
    renderStemBpmUi(bpm);
  }
}

function renderStemBpmUi(bpm) {
  const readout = document.getElementById('stemBpmReadout');
  const cont = document.getElementById('stemBpmContinue');
  const countWrap = document.getElementById('stemBpmCountWrap');
  const barCount = document.getElementById('stemBpmBarCount');
  const bpmWarn = document.getElementById('stemBpmWarn');
  updateStemBpmFooter();
  if (!bpm || bpm <= 0) {
    if (readout) readout.textContent = 'Enter BPM, then hit Prepare loop.';
    if (cont) { cont.disabled = true; cont.textContent = 'Prepare loop'; }
    if (countWrap) countWrap.hidden = true;
    bpmWarn?.classList.remove('show');
    setStemBpmVizPrepared(false);
    return;
  }
  const prepared = stemBpmPreparedFor(bpm);
  const lenSec = stemSession.lengthSeconds;
  const totalBars = Math.max(1, Math.round((lenSec * bpm) / 240));
  const exactBars = (lenSec * bpm) / 240;
  if (countWrap) countWrap.hidden = !bpm || bpm <= 0;
  if (barCount) barCount.textContent = String(totalBars);
  if (!prepared) {
    if (readout) {
      readout.innerHTML = `About <b>${exactBars.toFixed(1)}</b> bars at <b>${bpm}</b> BPM — hit <b>Prepare loop</b>, nudge bar alignment if needed, then continue.`;
    }
    if (cont) { cont.disabled = stemBpmPrepareBusy; cont.textContent = 'Prepare loop'; }
    bpmWarn?.classList.remove('show');
    setStemBpmVizPrepared(false);
    return;
  }
  const mismatch = barsTimingMismatch(stemSession.lengthSeconds, bpm, totalBars);
  if (readout) {
    const snapped = stemSession.barSnapped ? ', bar-aligned' : '';
    const loopHint = stemBpmLoopRegion
      ? ` · looping bars <b>${stemBpmLoopRegion.startBar + 1}–${stemBpmLoopRegion.startBar + stemBpmLoopRegion.bars}</b>`
      : '';
    readout.innerHTML = `<b>${totalBars}</b> bars at <b>${bpm}</b> BPM${snapped}${loopHint}. `
      + '<span class="stem-bpm-readout-sub">Left-drag pan · right-drag loop section · Space play</span>';
  }
  if (mismatch?.mismatch && bpmWarn) {
    document.getElementById('stemBpmWarnTxt').innerHTML =
      `Length and BPM still don't line up (≈<b>${exactBars.toFixed(2)}</b> bars). `
      + 'Check <b>wrong BPM</b> or prepare again.';
    bpmWarn.classList.add('show');
  } else {
    bpmWarn?.classList.remove('show');
  }
  if (cont) { cont.disabled = stemBpmPrepareBusy; cont.textContent = 'Continue to cut layout'; }
  setStemBpmVizPrepared(true);
}

function stemBpmInputChanged() {
  const bpm = parseInt(document.getElementById('stemBpmInput')?.value, 10);
  renderStemBpmUi(bpm);
  if (stemBpmPreparedFor(bpm) && stemSession?.audioBuffer) scheduleStemBpmRedraw();
  else clearStemBpmCanvas();
}

async function loadStemSessionWave() {
  if (!stemSession?.tempPath) return;
  try {
    const ab = await window.api.files.readBuffer(stemSession.tempPath);
    const info = await readWavBuffer(ab, stemSession.fileName);
    stemSession.audioBuffer = info.audioBuffer;
  } catch (_) {
    stemSession.audioBuffer = null;
  }
}

function openStemBpmPreview() {
  resetStemBpmView();
  stemBpmAlignNudge = stemSession?.alignNudgeSec || 0;
  stemBpmLoopRegion = stemSession?.loopRegion ? { ...stemSession.loopRegion } : null;
  document.getElementById('stemBpmFn').textContent = stemSession.fileName;
  document.getElementById('stemBpmLen').textContent = fmtLen(stemSession.lengthSeconds);
  document.getElementById('stemBpmInput').value = stemSession.preparedBpm || '';
  document.getElementById('stemBpmCountWrap').hidden = true;
  document.getElementById('stemBpmWarn')?.classList.remove('show');
  const bpm = parseInt(document.getElementById('stemBpmInput')?.value, 10);
  setStemBpmVizPrepared(stemBpmPreparedFor(bpm));
  if (!stemBpmPreparedFor(bpm)) stemSession.audioBuffer = null;
  document.getElementById('stemBpmScrim').classList.add('show');
  const wrap = document.getElementById('stemBpmVizWrap');
  if (wrap && !stemBpmResizeObs) {
    stemBpmResizeObs = new ResizeObserver(() => onStemBpmVizResize());
    stemBpmResizeObs.observe(wrap);
  }
  renderStemBpmUi(bpm);
  if (stemBpmPreparedFor(bpm)) {
    const draw = () => scheduleStemBpmRedrawAfterLayout();
    if (!stemSession.audioBuffer) loadStemSessionWave().then(draw);
    else draw();
  } else {
    clearStemBpmCanvas();
  }
  void detectKeyForStemSession();
  setTimeout(() => document.getElementById('stemBpmInput')?.focus(), 60);
}

function closeStemBpmPreview() {
  stopStemBpmPlayback();
  document.getElementById('stemBpmScrim').classList.remove('show');
}

function refreshStemFolderSelect() {
  const sel = document.getElementById('stemFolder');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = folders.map((f) => `<option value="${f.id}">${f.name}</option>`).join('');
  if (cur && folders.some((f) => String(f.id) === cur)) sel.value = cur;
  else if (folders[0]) sel.value = String(folders[0].id);
}

function renderStemTagPills() {
  renderTagPillsIn(document.getElementById('stemTagBox'), stemTags, document.getElementById('stemTagInput'), { btnType: 'button' });
}

function renderStemRowTags(i) {
  const box = document.querySelector(`[data-stem-tags="${i}"]`);
  if (!box) return;
  const inp = box.querySelector(`[data-stem-tag-inp="${i}"]`);
  box.querySelectorAll('.ptag').forEach((n) => n.remove());
  for (const t of (stemCuts[i]?.tags || [])) {
    const el = document.createElement('span');
    el.className = 'ptag';
    el.innerHTML = `${t}<button type="button" data-stem-tag-rm="${i}" data-rm="${t}">×</button>`;
    box.insertBefore(el, inp);
  }
}

function renderAllStemRowTags() {
  stemCuts.forEach((_, i) => renderStemRowTags(i));
}

function showStemTagSug(q) {
  showTagSugIn(document.getElementById('stemTagSug'), q, stemTags, { max: 8 });
}

function showStemRowTagSug(i, q) {
  const list = document.querySelector(`[data-stem-tag-sug="${i}"]`);
  showTagSugIn(list, q, stemCuts[i]?.tags || [], { max: 6, addBtnAttrs: `data-stem-tag-add="${i}" ` });
}

function addStemTag(raw) {
  const t = String(raw).trim().toLowerCase();
  if (!t || stemTags.includes(t)) return;
  rememberTag(t);
  stemTags.push(t);
  stemCuts.forEach((s) => {
    if (s.removed) return;
    if (!s.tags) s.tags = [];
    if (!s.tags.includes(t)) s.tags.push(t);
  });
  renderStemTagPills();
  renderAllStemRowTags();
  document.getElementById('stemTagInput').value = '';
  showStemTagSug('');
}

function removeSharedStemTag(t) {
  stemTags = stemTags.filter((x) => x !== t);
  stemCuts.forEach((s) => {
    s.tags = (s.tags || []).filter((x) => x !== t);
  });
  renderStemTagPills();
  renderAllStemRowTags();
}

function addStemRowTag(i, raw) {
  const t = String(raw).trim().toLowerCase();
  if (!t) return;
  const s = stemCuts[i];
  if (!s || s.removed) return;
  if (!s.tags) s.tags = [];
  if (s.tags.includes(t)) return;
  rememberTag(t);
  s.tags.push(t);
  const inp = document.querySelector(`[data-stem-tag-inp="${i}"]`);
  if (inp) inp.value = '';
  renderStemRowTags(i);
  showStemRowTagSug(i, '');
}

function removeStemRowTag(i, t) {
  const s = stemCuts[i];
  if (!s) return;
  s.tags = (s.tags || []).filter((x) => x !== t);
  if (stemTags.includes(t) && !stemCuts.some((s2) => !s2.removed && (s2.tags || []).includes(t))) {
    stemTags = stemTags.filter((x) => x !== t);
    renderStemTagPills();
  }
  renderStemRowTags(i);
}

function stemCutTotalBars() {
  const bpm = stemSession?.bpm;
  if (!bpm || !stemSession?.lengthSeconds) return 0;
  return Math.max(1, Math.ceil((stemSession.lengthSeconds * bpm) / 240 - 1e-9));
}

function stemCutRemainingBars(startBar) {
  const bpm = stemSession?.bpm;
  if (!bpm || !stemSession?.lengthSeconds) return 0;
  const exact = (stemSession.lengthSeconds * bpm) / 240;
  return Math.max(0, exact - startBar);
}

function stemCutMaxBarsFrom(startBar) {
  const remaining = stemCutRemainingBars(startBar);
  const stem = Math.max(1, parseInt(document.getElementById('stemCutStem')?.value, 10) || 4);
  if (remaining <= 0.015) return 0;
  return Math.max(1, Math.ceil(remaining / stem) * stem);
}

function nextManualStartBar() {
  if (!stemManualSegs.length) return 0;
  let end = 0;
  for (const seg of stemManualSegs) {
    end = Math.max(end, seg.startBar + seg.bars);
  }
  return Math.min(end, Math.max(0, stemCutTotalBars() - 1));
}

function addManualCut(startBar = null, bars = 8) {
  const total = stemCutTotalBars();
  const start = startBar != null ? startBar : nextManualStartBar();
  const remaining = stemCutRemainingBars(start);
  const maxBars = stemCutMaxBarsFrom(start);
  const len = Math.max(1, Math.min(bars, maxBars || Math.max(1, Math.ceil(remaining - 1e-9))));
  if (start >= total) {
    toast('No room left in the loop for another cut');
    return;
  }
  stemManualSegs.push({ id: ++stemManualUid, startBar: start, bars: len });
  stemManualSel = stemManualSegs.length - 1;
  updateStemCutUi();
}

function removeManualCut(i) {
  stemManualSegs.splice(i, 1);
  delete stemManualDraft[i];
  const next = {};
  Object.keys(stemManualDraft).forEach((k) => {
    const idx = +k;
    if (idx > i) next[idx - 1] = stemManualDraft[k];
    else if (idx < i) next[idx] = stemManualDraft[k];
  });
  stemManualDraft = next;
  if (stemManualSel >= stemManualSegs.length) stemManualSel = stemManualSegs.length - 1;
  updateStemCutUi();
}

function manualFieldDisplay(i, field, seg) {
  const draft = stemManualDraft[i]?.[field];
  if (draft != null) return draft;
  return field === 'start' ? String(seg.startBar + 1) : String(seg.bars);
}

function commitManualCutField(i, field) {
  const seg = stemManualSegs[i];
  if (!seg) return;
  const total = stemCutTotalBars();
  const draft = stemManualDraft[i]?.[field];
  if (field === 'start') {
    const raw = String(draft ?? seg.startBar + 1).trim();
    const parsed = parseInt(raw, 10);
    if (raw !== '' && !isNaN(parsed)) {
      seg.startBar = Math.max(0, Math.min(parsed - 1, total - 1));
      const maxBars = stemCutMaxBarsFrom(seg.startBar);
      if (seg.bars > maxBars) seg.bars = Math.max(1, maxBars);
    }
  } else if (field === 'bars') {
    const raw = String(draft ?? seg.bars).trim();
    const parsed = parseInt(raw, 10);
    const maxBars = stemCutMaxBarsFrom(seg.startBar);
    if (raw !== '' && !isNaN(parsed)) {
      seg.bars = Math.max(1, Math.min(parsed, maxBars));
    }
  }
  if (stemManualDraft[i]) {
    delete stemManualDraft[i][field];
    if (!Object.keys(stemManualDraft[i]).length) delete stemManualDraft[i];
  }
}

function refreshManualCutRowEnds() {
  const total = stemCutTotalBars();
  stemManualSegs.forEach((seg, i) => {
    const row = document.querySelector(`#stemManualList [data-manual-row="${i}"]`);
    if (!row) return;
    const end = row.querySelector('.end');
    if (end) end.textContent = `→ ${Math.min(total, seg.startBar + seg.bars)}`;
  });
}

function updateManualCutStats() {
  const go = document.getElementById('stemCutGo');
  const stats = document.getElementById('stemManualStats');
  const v = validateManualCuts();
  if (!stemManualSegs.length) {
    if (stats) stats.textContent = 'Add cuts — each row can be a different bar length (8, 16, etc.).';
    if (go) go.disabled = true;
    return;
  }
  if (!v.ok) {
    if (stats) stats.textContent = v.issues[0];
    if (go) go.disabled = true;
    return;
  }
  if (stats) {
    stats.innerHTML = `<b>${stemManualSegs.length}</b> cut${stemManualSegs.length === 1 ? '' : 's'} ready — `
      + stemManualSegs.map((s) => `${s.bars}b`).join(', ');
  }
  if (go) go.disabled = false;
}

function validateManualCuts() {
  const total = stemCutTotalBars();
  const issues = [];
  const parsed = stemManualSegs.map((seg, i) => {
    const startDraft = stemManualDraft[i]?.start;
    const barsDraft = stemManualDraft[i]?.bars;
    const startRaw = startDraft != null ? String(startDraft).trim() : String(seg.startBar + 1);
    const barsRaw = barsDraft != null ? String(barsDraft).trim() : String(seg.bars);
    const startParsed = parseInt(startRaw, 10);
    const barsParsed = parseInt(barsRaw, 10);
    return {
      i,
      startBar: Math.max(0, Math.round(Number(!startRaw || isNaN(startParsed) ? seg.startBar : startParsed - 1))),
      bars: Math.max(1, Math.round(Number(!barsRaw || isNaN(barsParsed) ? seg.bars : barsParsed))),
    };
  });
  for (const seg of parsed) {
    const maxBars = stemCutMaxBarsFrom(seg.startBar);
    if (maxBars && seg.bars > maxBars) {
      issues.push(`Cut ${seg.i + 1} is longer than the remaining loop (${maxBars} bars max)`);
    }
  }
  for (let a = 0; a < parsed.length; a++) {
    for (let b = a + 1; b < parsed.length; b++) {
      const A = parsed[a];
      const B = parsed[b];
      if (A.startBar < B.startBar + B.bars && B.startBar < A.startBar + A.bars) {
        issues.push(`Cuts ${A.i + 1} and ${B.i + 1} overlap`);
      }
    }
  }
  return { ok: !issues.length, issues, parsed };
}

function redrawStemCutCanvas() {
  const canvas = document.getElementById('stemCutCanvas');
  if (!canvas || !stemSession?.audioBuffer) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4) return;
  const dpr = window.devicePixelRatio || 1;
  const { start, end } = stemCutVisibleRange();
  const buckets = Math.min(4096, Math.max(400, Math.floor(rect.width * dpr * stemCutView.zoom * 2)));
  const waveData = extractWavePeaks(stemSession.audioBuffer, buckets, start, end);
  const bpm = stemSession.bpm;
  const regions = stemManualSegs.map((seg, i) => ({
    startBar: seg.startBar,
    bars: seg.bars,
    selected: i === stemManualSel,
  }));
  drawBarWaveform(canvas, waveData, {
    bpm: bpm || 0,
    showBarLabels: true,
    labelPosition: 'bottom',
    fullDur: stemSession.audioBuffer.duration,
    viewStart: start,
    viewEnd: end,
    regions,
  });
  const hint = document.getElementById('stemCutVizHint');
  if (hint) {
    hint.textContent = stemCutView.zoom > 1.01
      ? `Click a bar to set start · scroll to zoom (${Math.round(stemCutView.zoom * 100)}%) · right-drag to pan`
      : 'Click a bar to set start · scroll to zoom · each row can be a different length';
  }
}

function barAtCanvasX(clientX) {
  const canvas = document.getElementById('stemCutCanvas');
  const total = stemCutTotalBars();
  if (!canvas || !total) return 0;
  const rect = canvas.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const { start, end } = stemCutVisibleRange();
  const viewFrac = start + frac * (end - start);
  return Math.max(0, Math.min(total - 1, Math.floor(viewFrac * total)));
}

function renderManualCutList() {
  const list = document.getElementById('stemManualList');
  if (!list) return;
  const total = stemCutTotalBars();
  list.innerHTML = stemManualSegs.map((seg, i) => {
    const end = seg.startBar + seg.bars;
    return `<div class="stem-manual-row ${i === stemManualSel ? 'on' : ''}" data-manual-row="${i}">
      <span class="num tnum">${i + 1}</span>
      <input class="inp tnum" data-manual-start="${i}" inputmode="numeric" value="${manualFieldDisplay(i, 'start', seg)}" aria-label="Start bar" placeholder="Start">
      <input class="inp tnum" data-manual-bars="${i}" inputmode="numeric" value="${manualFieldDisplay(i, 'bars', seg)}" aria-label="Length in bars" placeholder="Bars">
      <span class="end tnum">→ ${Math.min(total, end)}</span>
      <button type="button" class="stem-manual-rm" data-manual-rm="${i}" title="Remove cut">×</button>
    </div>`;
  }).join('');
}

function setStemCutMode(mode) {
  stemCutMode = mode === 'manual' ? 'manual' : 'auto';
  document.querySelectorAll('#stemCutMode [data-cut-mode]').forEach((b) => {
    b.classList.toggle('on', b.dataset.cutMode === stemCutMode);
  });
  document.getElementById('stemCutAutoPanel').hidden = stemCutMode !== 'auto';
  document.getElementById('stemCutManualPanel').hidden = stemCutMode !== 'manual';
  document.getElementById('stemCutPopup')?.classList.toggle('manual-mode', stemCutMode === 'manual');
  if (stemCutMode === 'manual') {
    resetStemCutView();
    loadStemSessionWave().then(() => updateStemCutUi());
  } else {
    updateStemCutUi();
  }
}

function updateStemCutUi({ relist = true } = {}) {
  const go = document.getElementById('stemCutGo');
  const bpm = stemSession?.bpm;
  const total = stemCutTotalBars();
  if (document.getElementById('stemCutBars')) document.getElementById('stemCutBars').textContent = total || '—';

  if (stemCutMode === 'manual') {
    if (relist) renderManualCutList();
    else refreshManualCutRowEnds();
    redrawStemCutCanvas();
    updateManualCutStats();
    return;
  }

  updateStemCutPreview();
}

async function updateStemCutPreview() {
  const bpm = stemSession?.bpm || stemBpmValue();
  const preview = parseInt(document.getElementById('stemCutPreview').value, 10);
  const gap = parseInt(document.getElementById('stemCutGap').value, 10);
  const stem = parseInt(document.getElementById('stemCutStem').value, 10);
  const trim = document.getElementById('stemTrimTail').checked;
  const stats = document.getElementById('stemCutStats');
  const go = document.getElementById('stemCutGo');
  const tailWarn = document.getElementById('stemTailWarn');
  if (!stemSession) return;
  if (!bpm || bpm <= 0 || isNaN(preview) || isNaN(gap) || isNaN(stem) || stem <= 0) {
    stats.textContent = 'Enter bar layout to calculate stems.';
    go.disabled = true;
    tailWarn.classList.remove('show');
    return;
  }
  let plan;
  try {
    plan = await window.api.stemCutter.plan({
      lengthSec: stemSession.lengthSeconds,
      bpm,
      previewBars: preview,
      gapBars: gap,
      stemBars: stem,
      trimTail: trim,
    });
  } catch (_) {
    stats.textContent = 'Could not calculate stem layout.';
    go.disabled = true;
    tailWarn.classList.remove('show');
    return;
  }
  document.getElementById('stemCutBars').textContent = plan.totalBars;
  document.getElementById('stemTrimBars').textContent = plan.fitBars;
  if (plan.stemCount === 0) {
    stats.innerHTML = `File is <b>${plan.totalBars}</b> bars — <b>no stems fit</b> with this layout. Check preview/gap/stem lengths or BPM.`;
    go.disabled = true;
  } else {
    stats.innerHTML = `File is <b>${plan.totalBars}</b> bars → <b>${plan.stemCount}</b> stem${plan.stemCount === 1 ? '' : 's'} detected`
      + (trim && plan.misalignedTail ? ` (trimmed to <b>${plan.fitBars}</b> bars)` : '') + '.';
    go.disabled = false;
  }
  if (plan.misalignedTail) {
    document.getElementById('stemTailWarnTxt').textContent =
      `Tail looks misaligned (~${Math.abs(plan.tailBars).toFixed(2)} bars past the nearest bar). WAV exports should be clean — this often means an MP3 conversion or bad export.`;
    tailWarn.classList.add('show');
    document.getElementById('stemTrimTail').checked = trim || plan.unusedTailBars > 0.05;
  } else {
    tailWarn.classList.remove('show');
    document.getElementById('stemTrimTail').checked = false;
  }
}

function openStemCutPopup() {
  const bpm = stemSession.bpm;
  stemCutMode = 'auto';
  stemManualSegs = [];
  stemManualDraft = {};
  stemManualSel = -1;
  document.getElementById('stemCutFn').textContent = stemSession.fileName;
  document.getElementById('stemCutBpmLbl').textContent = bpm;
  document.getElementById('stemCutPreview').value = stemSession.loopRegion
    ? String(stemSession.loopRegion.bars)
    : '';
  document.getElementById('stemCutGap').value = '4';
  document.getElementById('stemCutStem').value = '8';
  document.getElementById('stemTrimTail').checked = false;
  setStemCutMode('auto');
  document.getElementById('stemCutScrim').classList.add('show');
  const wrap = document.querySelector('.stem-cut-viz-wrap');
  if (wrap && !stemCutResizeObs) {
    stemCutResizeObs = new ResizeObserver(() => {
      if (stemCutMode === 'manual') redrawStemCutCanvas();
    });
    stemCutResizeObs.observe(wrap);
  }
  setTimeout(() => document.getElementById('stemCutPreview')?.focus(), 60);
}

function openStemCutPopupForEdit() {
  if (!stemSession?.bpm) return;
  stopStemPreview();
  const kept = stemCuts.filter((s) => !s.removed);
  stemCutMode = 'manual';
  stemManualSegs = kept.map((s) => ({
    id: ++stemManualUid,
    startBar: s.startBar,
    bars: s.bars,
  }));
  stemManualDraft = {};
  stemManualSel = stemManualSegs.length ? 0 : -1;
  document.getElementById('stemCutFn').textContent = stemSession.fileName;
  document.getElementById('stemCutBpmLbl').textContent = stemSession.bpm;
  setStemCutMode('manual');
  document.getElementById('stemCutScrim').classList.add('show');
  const wrap = document.querySelector('.stem-cut-viz-wrap');
  if (wrap && !stemCutResizeObs) {
    stemCutResizeObs = new ResizeObserver(() => {
      if (stemCutMode === 'manual') redrawStemCutCanvas();
    });
    stemCutResizeObs.observe(wrap);
  }
  updateStemCutUi();
  setTimeout(() => document.getElementById('stemManualAdd')?.focus(), 60);
}

function closeStemCutPopup() {
  document.getElementById('stemCutScrim').classList.remove('show');
}

async function discardStemSession(clearUi = true) {
  stopStemPreview();
  stopStemBpmPlayback();
  stemKeyDetectSeq += 1;
  setStemKeyDetectHint('', '');
  if (stemSession) {
    try {
      await window.api.stemCutter.discard({
        tempPath: stemSession.tempPath,
        rawPath: stemSession.rawPath,
        tempDir: stemSession.tempDir,
        stemsDir: stemSession.stemsDir,
      });
    } catch (_) { /* ignore */ }
  }
  stemSession = null;
  stemCuts = [];
  stemCutPlan = null;
  stemRemoveHist = [];
  resetStemCutView();
  if (clearUi) syncStemCutterView();
}

function syncStemCutterView() {
  const drop = document.getElementById('stemDropzone');
  const verify = document.getElementById('stemVerify');
  const hasCuts = stemCuts.length > 0;
  const sessionActive = stemCutterSessionActive();
  if (drop) {
    drop.hidden = sessionActive;
    drop.classList.remove('drag');
  }
  if (verify) verify.hidden = !hasCuts;
  if (hasCuts) renderStemVerifyList();
}

function toggleStemRemoved(i, { record = true } = {}) {
  const stem = stemCuts[i];
  if (!stem) return;
  const prev = stem.removed;
  stem.removed = !prev;
  if (record) {
    stemRemoveHist.push({ i, removed: prev });
    if (stemRemoveHist.length > 50) stemRemoveHist.shift();
  }
  if (stemPlaying === i) stopStemPreview();
  updateStemImportBtn();
  renderStemVerifyList();
}

function undoStemRemove() {
  const act = stemRemoveHist.pop();
  if (!act) return false;
  const stem = stemCuts[act.i];
  if (!stem) return false;
  stem.removed = act.removed;
  if (stemPlaying === act.i) stopStemPreview();
  updateStemImportBtn();
  renderStemVerifyList();
  toast(`Restored <b>${stem.name}</b>`);
  return true;
}

async function loadStemCutPeaks(stem) {
  try {
    const ab = await window.api.files.readBuffer(stem.path);
    const info = await readWavBuffer(ab, stem.name);
    stem.audioBuffer = info.audioBuffer;
    stem.lengthSeconds = info.dur || stem.lengthSeconds;
  } catch (_) {
    stem.audioBuffer = null;
  }
}

async function runStemCut() {
  const bpm = stemSession?.bpm;
  if (!stemSession?.tempPath || !bpm) return;
  const autoStemBars = parseInt(document.getElementById('stemCutStem')?.value, 10);
  const cutMode = stemCutMode;
  stopStemPreview();
  closeStemCutPopup();
  const importBtn = document.getElementById('stemImportBtn');
  if (importBtn) importBtn.disabled = true;
  const wasRecut = stemCuts.length > 0;
  const tagByRegion = new Map();
  if (wasRecut) {
    stemCuts.forEach((s) => {
      tagByRegion.set(`${s.startBar}:${s.bars}`, [...(s.tags || [])]);
    });
  }
  try {
    stemSession.cutGeneration = (stemSession.cutGeneration || 0) + 1;
    const cutId = stemSession.cutGeneration;
    let result;
    if (cutMode === 'manual') {
      stemManualSegs.forEach((_, i) => {
        commitManualCutField(i, 'start');
        commitManualCutField(i, 'bars');
      });
      stemManualDraft = {};
      const v = validateManualCuts();
      if (!v.ok || !v.parsed.length) throw new Error(v.issues[0] || 'Add at least one cut');
      result = await window.api.stemCutter.cut({
        tempPath: stemSession.tempPath,
        baseName: stemSession.baseName,
        bpm,
        manual: true,
        segments: v.parsed.map((s) => ({ startBar: s.startBar, bars: s.bars })),
        alignNudgeSec: stemSession.alignNudgeSec || 0,
        cutId,
      });
    } else {
      const previewBars = parseInt(document.getElementById('stemCutPreview').value, 10);
      const gapBars = parseInt(document.getElementById('stemCutGap').value, 10);
      const stemBars = parseInt(document.getElementById('stemCutStem').value, 10);
      const trimTail = document.getElementById('stemTrimTail').checked;
      result = await window.api.stemCutter.cut({
        tempPath: stemSession.tempPath,
        baseName: stemSession.baseName,
        bpm,
        previewBars,
        gapBars,
        stemBars,
        trimTail,
        alignNudgeSec: stemSession.alignNudgeSec || 0,
        cutId,
      });
    }
    stemSession.stemsDir = result.stemsDir;
    stemSession.lastCutId = result.cutId;
    stemSession.bpm = bpm;
    stemCutPlan = result.plan;
    stemCuts = result.stems.map((s) => ({
      ...s,
      removed: false,
      tags: tagByRegion.get(`${s.startBar}:${s.bars}`) || [],
      audioBuffer: null,
    }));
    stemRemoveHist = [];
    await Promise.all(stemCuts.map(loadStemCutPeaks));
    if (!wasRecut) {
      resetStemVerifyMeta();
      renderStemTagPills();
    } else {
      renderAllStemRowTags();
    }
    refreshStemFolderSelect();
    document.getElementById('stemVerifyTitle').textContent = `${stemCuts.filter((s) => !s.removed).length} stems ready`;
    const cutsLbl = cutMode === 'manual'
      ? `${stemCuts.length} manual cut${stemCuts.length === 1 ? '' : 's'}`
      : `${autoStemBars || stemCuts[0]?.bars || '—'}-bar stems`;
    document.getElementById('stemVerifyFn').textContent = `${stemSession.fileName} · ${bpm} BPM · ${cutsLbl}`;
    syncStemCutterView();
    updateStemImportBtn();
  } catch (err) {
    toast('Cut failed — ' + err.message);
    updateStemImportBtn();
  }
}

function updateStemImportBtn() {
  const n = stemCuts.filter((s) => !s.removed).length;
  const btn = document.getElementById('stemImportBtn');
  if (btn) {
    btn.textContent = n ? `Import ${n} stem${n === 1 ? '' : 's'}` : 'Import stems';
    btn.disabled = n === 0;
  }
  document.getElementById('stemVerifyTitle').textContent = n ? `${n} stem${n === 1 ? '' : 's'} ready` : 'No stems selected';
}

function updateStemRowPlayhead(i, frac) {
  const row = document.querySelector(`[data-stem="${i}"]`);
  if (!row) return;
  const pct = `${(Math.max(0, Math.min(1, frac)) * 100).toFixed(2)}%`;
  const ph = row.querySelector('.stem-ph');
  const accent = row.querySelector('.stem-wave-accent');
  if (ph) ph.style.left = pct;
  if (accent) accent.style.width = pct;
}

function runStemPlayhead(i, durationSec) {
  if (stemPlayRaf) cancelAnimationFrame(stemPlayRaf);
  const start = performance.now();
  const tick = (now) => {
    if (stemPlaying !== i) {
      stemPlayRaf = null;
      return;
    }
    const p = Math.min(1, (now - start) / 1000 / Math.max(durationSec, 0.001));
    updateStemRowPlayhead(i, p);
    if (p < 1) stemPlayRaf = requestAnimationFrame(tick);
    else stemPlayRaf = null;
  };
  stemPlayRaf = requestAnimationFrame(tick);
}

function stemPlayBtnHTML(i) {
  return transportBtnHTML({ playing: stemPlaying === i, loading: stemPlayLoading === i });
}

function stemPlayBtnTitle(i) {
  return transportBtnTitle({ playing: stemPlaying === i, loading: stemPlayLoading === i });
}

function renderStemVerifyList() {
  const list = document.getElementById('stemList');
  if (!list) return;
  const bpm = stemSession?.bpm;
  list.innerHTML = stemCuts.map((s, i) => {
    const playing = stemPlaying === i;
    const loading = stemPlayLoading === i;
    return `<div class="stem-row ${s.removed ? 'removed' : ''} ${playing ? 'playing' : ''} ${loading ? 'loading' : ''}" data-stem="${i}">
      <button type="button" class="play ${playing ? 'playing' : ''} ${loading ? 'loading' : ''}" data-stem-play="${i}" title="${stemPlayBtnTitle(i)}">${stemPlayBtnHTML(i)}</button>
      <div class="stem-wave-wrap">
        <canvas class="stem-wave-canvas" data-stem-canvas="${i}" aria-hidden="true"></canvas>
        <div class="stem-wave-accent" aria-hidden="true"></div>
        <span class="stem-ph" aria-hidden="true"></span>
      </div>
      <button type="button" class="stem-rm" data-stem-rm="${i}" title="${s.removed ? 'Restore' : 'Remove from import'}">${s.removed ? '↩' : '×'}</button>
      <div class="stem-meta">
        <div class="stem-meta-top">
          <input class="inp" data-stem-name="${i}" value="${s.name.replace(/"/g, '&quot;')}" ${s.removed ? 'disabled' : ''}>
          <div class="stem-sub">${s.bars} bars · ${fmtLen(s.lengthSeconds)} · bar ${s.startBar + 1}</div>
        </div>
        <div class="stem-row-tags">
          <div class="tagsug">
            <div class="tagbox" data-stem-tags="${i}"><input data-stem-tag-inp="${i}" placeholder="Add tag…" autocomplete="off" ${s.removed ? 'disabled' : ''}></div>
            <div class="tagsug-list" data-stem-tag-sug="${i}"></div>
          </div>
        </div>
      </div>
    </div>`;
  }).join('');
  renderAllStemRowTags();
  list.querySelectorAll('[data-stem-canvas]').forEach((canvas) => {
    const i = +canvas.dataset.stemCanvas;
    const stem = stemCuts[i];
    if (!stem?.audioBuffer) return;
    const bw = Math.min(320, Math.max(140, Math.floor(canvas.getBoundingClientRect().width * 2.5)));
    const waveData = extractWavePeaks(stem.audioBuffer, bw);
    drawBarWaveform(canvas, waveData, {
      bpm: bpm || 0,
      showBarLabels: stem.bars <= 12,
      compact: true,
    });
    if (stemPlaying === i && stemPlayRaf == null) {
      const row = canvas.closest('[data-stem]');
      const ph = row?.querySelector('.stem-ph');
      const accent = row?.querySelector('.stem-wave-accent');
      if (ph) ph.style.display = 'block';
      if (accent) accent.style.display = 'block';
    }
  });
}

function stopStemPreview() {
  if (stemPlayRaf) {
    cancelAnimationFrame(stemPlayRaf);
    stemPlayRaf = null;
  }
  if (stemStemSrc) {
    try { stemStemSrc.stop(); } catch (_) { /* ignore */ }
    stemStemSrc.disconnect();
    stemStemSrc = null;
  }
  stemPlaying = null;
  stemPlayLoading = null;
}

async function toggleStemPreview(i) {
  const stem = stemCuts[i];
  if (!stem || stem.removed) return;
  if (stemPlaying === i || stemPlayLoading === i) {
    stopStemPreview();
    renderStemVerifyList();
    return;
  }
  stopStemPreview();
  stemPlayLoading = i;
  renderStemVerifyList();
  if (!stem.audioBuffer) await loadStemCutPeaks(stem);
  if (stemPlayLoading !== i) return;
  stemPlayLoading = null;
  if (!stem.audioBuffer) {
    renderStemVerifyList();
    toast('Could not decode stem preview');
    return;
  }
  const ctx = AC();
  if (ctx.state === 'suspended') await ctx.resume();
  const src = ctx.createBufferSource();
  src.buffer = stem.audioBuffer;
  src.connect(masterOut());
  src.onended = () => {
    if (stemPlaying === i) {
      stopStemPreview();
      renderStemVerifyList();
    }
  };
  src.start(0);
  stemStemSrc = src;
  stemPlaying = i;
  renderStemVerifyList();
  runStemPlayhead(i, stem.lengthSeconds);
}

async function intakeStemFile(fileList) {
  const files = [...fileList].filter((f) =>
    /\.(wav|mp3)$/i.test(f.name) || /wav|wave|mpeg|mp3/i.test(f.type));
  if (!files.length) {
    toast('WAV or MP3 only — drop one loop file');
    return;
  }
  if (stemCutterSessionActive()) {
    toast('Finish or discard the current loop before starting a new one');
    return;
  }
  if (files.length > 1) toast('One loop at a time — using the first file');
  const file = files[0];
  const filePath = window.api.getFilePath(file);
  if (filePath) {
    try {
      const r = await window.api.import.rejectDrop(filePath);
      if (r?.blocked) {
        toast('That file is already in your library');
        return;
      }
    } catch (_) {}
  }
  const isMp3 = /\.mp3$/i.test(file.name);
  try {
    if (filePath) {
      stemSession = await window.api.stemCutter.stage(filePath);
    } else {
      const buffer = await file.arrayBuffer();
      stemSession = await window.api.stemCutter.stageBuffer(buffer, file.name);
    }
    if (isMp3) toast('MP3 loaded — set BPM, then prepare to convert and trim');
    syncStemCutterView();
    openStemBpmPreview();
  } catch (err) {
    toast('Could not load loop — ' + err.message);
  }
}

async function importStemCuts() {
  const kept = stemCuts.filter((s) => !s.removed);
  if (!kept.length || !stemSession) return;
  const folderId = parseInt(document.getElementById('stemFolder').value, 10);
  if (!folderId) {
    toast('Choose a folder first');
    return;
  }
  const stale = kept.filter((s) => stemSession.lastCutId && s.cutId !== stemSession.lastCutId);
  if (stale.length) {
    toast('Stem files are out of date — use <b>Edit layout</b> and cut again before importing');
    return;
  }
  const noKey = document.getElementById('stemNoKey').classList.contains('on');
  const keyRoot = noKey ? null : parseInt(document.getElementById('stemRoot').value, 10);
  const keyQuality = noKey ? null : (document.querySelector('#stemQual .on')?.dataset.q || 'maj');
  const bpm = stemSession.bpm;
  const payload = {
    session: { tempPath: stemSession.tempPath, stemsDir: stemSession.stemsDir },
    folderId,
    bpm,
    stems: kept.map((s) => ({
      path: s.path,
      name: s.name.trim() || `Stem_${String(s.index).padStart(2, '0')}`,
      bars: s.bars,
      tags: [...(s.tags || [])],
      keyRoot,
      keyQuality,
      noKey,
    })),
  };
  try {
    const r = await window.api.stemCutter.import(payload);
    lastMeta.bpm = String(bpm);
    lastMeta.tags = [...stemTags];
    lastMeta.root = noKey ? lastMeta.root : keyRoot;
    lastMeta.qual = keyQuality || 'maj';
    lastMeta.noKey = noKey;
    lastMeta.folder = String(folderId);
    stemSession = null;
    stemCuts = [];
    stemCutPlan = null;
    stemRemoveHist = [];
    stopStemPreview();
    syncStemCutterView();
    const t0 = Date.now();
    await reloadLibrary();
    sounds.filter((s) => s.add >= t0 - 200).forEach((s) => { s._new = true; });
    state.folder = String(folderId);
    render();
    toast(`Imported <b>${r.count}</b> stem${r.count === 1 ? '' : 's'} into ${folderName(folderId)}`);
  } catch (err) {
    toast('Import failed — ' + err.message);
  }
}

(function bindStemCutter() {
  const drop = document.getElementById('stemDropzone');
  const fileIn = document.getElementById('stemFileInput');
  if (!drop || !fileIn) return;

  drop.addEventListener('click', () => {
    if (stemCutterSessionActive()) {
      toast('Finish or discard the current loop before starting a new one');
      return;
    }
    fileIn.click();
  });
  drop.addEventListener('dragover', (e) => {
    if (stemCutterSessionActive()) return;
    e.preventDefault();
    drop.classList.add('drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('drag');
    if (stemCutterSessionActive()) {
      toast('Finish or discard the current loop before starting a new one');
      return;
    }
    if (e.dataTransfer?.files?.length) intakeStemFile(e.dataTransfer.files);
  });
  fileIn.addEventListener('change', () => {
    if (stemCutterSessionActive()) {
      fileIn.value = '';
      return;
    }
    if (fileIn.files?.length) intakeStemFile(fileIn.files);
    fileIn.value = '';
  });

  ['stemCutPreview', 'stemCutGap', 'stemCutStem'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', updateStemCutPreview);
  });
  document.getElementById('stemTrimTail')?.addEventListener('change', updateStemCutPreview);

  document.getElementById('stemCutMode')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cut-mode]');
    if (!btn) return;
    setStemCutMode(btn.dataset.cutMode);
  });
  document.getElementById('stemManualAdd')?.addEventListener('click', () => addManualCut());
  document.getElementById('stemManualList')?.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-manual-rm]');
    if (rm) { removeManualCut(+rm.dataset.manualRm); return; }
    const row = e.target.closest('[data-manual-row]');
    if (row && !e.target.closest('input')) {
      stemManualSel = +row.dataset.manualRow;
      updateStemCutUi();
    }
  });
  document.getElementById('stemManualList')?.addEventListener('input', (e) => {
    const start = e.target.closest('[data-manual-start]');
    if (start) {
      const i = +start.dataset.manualStart;
      if (!stemManualDraft[i]) stemManualDraft[i] = {};
      stemManualDraft[i].start = start.value;
      updateStemCutUi({ relist: false });
      return;
    }
    const bars = e.target.closest('[data-manual-bars]');
    if (bars) {
      const i = +bars.dataset.manualBars;
      if (!stemManualDraft[i]) stemManualDraft[i] = {};
      stemManualDraft[i].bars = bars.value;
      updateStemCutUi({ relist: false });
    }
  });
  document.getElementById('stemManualList')?.addEventListener('blur', (e) => {
    const start = e.target.closest('[data-manual-start]');
    if (start) {
      commitManualCutField(+start.dataset.manualStart, 'start');
      updateStemCutUi({ relist: true });
      return;
    }
    const bars = e.target.closest('[data-manual-bars]');
    if (bars) {
      commitManualCutField(+bars.dataset.manualBars, 'bars');
      updateStemCutUi({ relist: true });
    }
  }, true);
  document.getElementById('stemCutCanvas')?.addEventListener('click', (e) => {
    if (stemCutMode !== 'manual') return;
    if (stemCutDrag?.moved) return;
    const bar = barAtCanvasX(e.clientX);
    if (stemManualSel >= 0 && stemManualSegs[stemManualSel]) {
      const seg = stemManualSegs[stemManualSel];
      const maxBars = stemCutTotalBars() - bar;
      seg.startBar = bar;
      if (seg.bars > maxBars) seg.bars = Math.max(1, maxBars);
      updateStemCutUi();
      return;
    }
    addManualCut(bar, 8);
  });

  const stemCutVizWrap = document.querySelector('.stem-cut-viz-wrap');
  const stemCutCanvas = document.getElementById('stemCutCanvas');
  stemCutVizWrap?.addEventListener('wheel', (e) => {
    if (stemCutMode !== 'manual') return;
    if (!document.getElementById('stemCutScrim')?.classList.contains('show')) return;
    e.preventDefault();
    if (!stemCutCanvas) return;
    const rect = stemCutCanvas.getBoundingClientRect();
    const anchorFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    stemCutZoomAt(factor, anchorFrac);
    redrawStemCutCanvas();
  }, { passive: false });
  stemCutCanvas?.addEventListener('contextmenu', (e) => e.preventDefault());
  stemCutCanvas?.addEventListener('pointerdown', (e) => {
    if (stemCutMode !== 'manual' || e.button !== 2) return;
    e.preventDefault();
    stemCutDrag = { x: e.clientX, pan: stemCutView.pan, moved: false };
    stemCutCanvas.setPointerCapture(e.pointerId);
  });
  stemCutCanvas?.addEventListener('pointermove', (e) => {
    if (!stemCutDrag) return;
    const dx = e.clientX - stemCutDrag.x;
    if (!stemCutDrag.moved && Math.abs(dx) > 4) {
      stemCutDrag.moved = true;
      stemCutCanvas.classList.add('is-panning');
    }
    if (!stemCutDrag.moved) return;
    const rect = stemCutCanvas.getBoundingClientRect();
    const vis = 1 / stemCutView.zoom;
    stemCutView.pan = stemCutDrag.pan - (dx / rect.width) * vis;
    stemCutClampView();
    redrawStemCutCanvas();
  });
  stemCutCanvas?.addEventListener('pointerup', (e) => {
    if (!stemCutDrag) return;
    stemCutCanvas.classList.remove('is-panning');
    stemCutDrag = null;
    try { stemCutCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
  });
  stemCutCanvas?.addEventListener('pointercancel', () => {
    stemCutCanvas?.classList.remove('is-panning');
    stemCutDrag = null;
  });

  document.getElementById('stemBpmInput')?.addEventListener('input', stemBpmInputChanged);
  document.getElementById('stemBpmZoomIn')?.addEventListener('click', () => {
    stemBpmZoomAt(1.35, 0.5);
    scheduleStemBpmRedraw();
  });
  document.getElementById('stemBpmZoomOut')?.addEventListener('click', () => {
    stemBpmZoomAt(1 / 1.35, 0.5);
    scheduleStemBpmRedraw();
  });
  document.getElementById('stemBpmZoomFit')?.addEventListener('click', () => {
    resetStemBpmView();
    scheduleStemBpmRedraw();
  });

  const stemBpmVizWrap = document.getElementById('stemBpmVizWrap');
  const stemBpmCanvas = document.getElementById('stemBpmCanvas');
  stemBpmVizWrap?.addEventListener('wheel', (e) => {
    if (!document.getElementById('stemBpmScrim')?.classList.contains('show')) return;
    e.preventDefault();
    const canvas = stemBpmCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const anchorFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    stemBpmZoomAt(factor, anchorFrac);
    scheduleStemBpmRedraw();
  }, { passive: false });

  stemBpmCanvas?.addEventListener('contextmenu', (e) => e.preventDefault());

  stemBpmCanvas?.addEventListener('pointerdown', (e) => {
    if (!stemBpmPreparedFor(stemBpmValue()) || !stemSession?.audioBuffer) return;
    if (e.button === 0) {
      stemBpmDrag = { x: e.clientX, pan: stemBpmView.pan, mode: 'pan', moved: false };
      stemBpmCanvas.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 2) return;
    e.preventDefault();
    const hit = stemBpmHitTest(e.clientX);
    if (hit?.edge === 'left' || hit?.edge === 'right') {
      stemBpmPointer = {
        mode: hit.edge,
        x0: e.clientX,
        startBar: stemBpmLoopRegion.startBar,
        bars: stemBpmLoopRegion.bars,
      };
      stemBpmCanvas.classList.add('is-scrubbing');
      stemBpmCanvas.setPointerCapture(e.pointerId);
      return;
    }
    if (hit?.edge === 'body') {
      stemBpmPointer = { mode: 'clear', x0: e.clientX, y0: e.clientY };
      stemBpmCanvas.setPointerCapture(e.pointerId);
      return;
    }
    const sec = stemBpmClientToSec(e.clientX);
    stemBpmPointer = {
      mode: 'pending',
      x0: e.clientX,
      y0: e.clientY,
      anchorBar: stemBpmBarFromSec(sec),
      moved: false,
    };
    stemBpmCanvas.setPointerCapture(e.pointerId);
  });
  stemBpmCanvas?.addEventListener('pointermove', (e) => {
    if (stemBpmDrag?.mode === 'pan') {
      const dx = e.clientX - stemBpmDrag.x;
      if (!stemBpmDrag.moved && Math.abs(dx) > 4) {
        stemBpmDrag.moved = true;
        stemBpmCanvas.classList.add('is-panning');
      }
      if (stemBpmDrag.moved) {
        const rect = stemBpmCanvas.getBoundingClientRect();
        const vis = 1 / stemBpmView.zoom;
        const panDx = dx / rect.width * vis;
        stemBpmView.pan = stemBpmDrag.pan - panDx;
        stemBpmClampView();
        scheduleStemBpmRedraw();
      }
      return;
    }
    if (!stemBpmPointer) return;
    const dx = e.clientX - stemBpmPointer.x0;
    const dy = e.clientY - (stemBpmPointer.y0 ?? e.clientY);
    if (stemBpmPointer.mode === 'pending' && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      stemBpmPointer.mode = 'select';
      stemBpmPointer.moved = true;
      stemBpmCanvas.classList.add('is-selecting');
    }
    if (stemBpmPointer.mode === 'select') {
      const sec = stemBpmClientToSec(e.clientX);
      const endBar = stemBpmBarFromSec(sec);
      const a = stemBpmPointer.anchorBar;
      const startBar = Math.min(a, endBar);
      const bars = Math.max(1, Math.abs(endBar - a) + 1);
      stemBpmSelectDraft = stemBpmClampLoopRegion({ startBar, bars });
      scheduleStemBpmRedraw();
      return;
    }
    if (stemBpmPointer.mode === 'left' || stemBpmPointer.mode === 'right') {
      const sec = stemBpmClientToSec(e.clientX);
      const bar = stemBpmBarFromSec(sec);
      const endBar = stemBpmPointer.startBar + stemBpmPointer.bars;
      if (stemBpmPointer.mode === 'left') {
        const startBar = Math.min(bar, endBar - 1);
        stemBpmLoopRegion = stemBpmClampLoopRegion({ startBar, bars: endBar - startBar });
      } else {
        const bars = Math.max(1, bar - stemBpmPointer.startBar + 1);
        stemBpmLoopRegion = stemBpmClampLoopRegion({ startBar: stemBpmPointer.startBar, bars });
      }
      renderStemBpmUi(stemBpmValue());
      scheduleStemBpmRedraw();
    }
  });
  const endStemBpmPointer = (e) => {
    if (stemBpmDrag) {
      const seek = !stemBpmDrag.moved;
      stemBpmDrag = null;
      stemBpmCanvas?.classList.remove('is-panning');
      try { stemBpmCanvas?.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      if (seek) stemBpmSeekToSec(stemBpmClientToSec(e.clientX));
      scheduleStemBpmRedraw();
      return;
    }
    if (!stemBpmPointer) return;
    const ptr = stemBpmPointer;
    stemBpmPointer = null;
    stemBpmCanvas?.classList.remove('is-panning', 'is-scrubbing', 'is-selecting');
    try { stemBpmCanvas?.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }

    if (ptr.mode === 'select' && stemBpmSelectDraft) {
      stemBpmLoopRegion = { ...stemBpmSelectDraft };
      stemBpmSelectDraft = null;
      renderStemBpmUi(stemBpmValue());
      scheduleStemBpmRedraw();
      return;
    }
    stemBpmSelectDraft = null;
    if (ptr.mode === 'clear') {
      const dx = e.clientX - ptr.x0;
      const dy = e.clientY - (ptr.y0 ?? e.clientY);
      if (Math.abs(dx) < 5 && Math.abs(dy) < 5) {
        stemBpmLoopRegion = null;
        renderStemBpmUi(stemBpmValue());
      }
      scheduleStemBpmRedraw();
      return;
    }
    if (ptr.mode === 'pending' && !ptr.moved) {
      scheduleStemBpmRedraw();
    }
  };
  stemBpmCanvas?.addEventListener('pointerup', endStemBpmPointer);
  stemBpmCanvas?.addEventListener('pointercancel', endStemBpmPointer);

  document.getElementById('stemBpmPlayBtn')?.addEventListener('click', () => { void toggleStemBpmPlayback(); });
  document.getElementById('stemBpmNudgeLeft')?.addEventListener('click', () => nudgeStemBpmAlign(-1));
  document.getElementById('stemBpmNudgeRight')?.addEventListener('click', () => nudgeStemBpmAlign(1));

  document.getElementById('stemBpmX')?.addEventListener('click', () => { closeStemBpmPreview(); discardStemSession(); });
  document.getElementById('stemBpmCancel')?.addEventListener('click', () => { closeStemBpmPreview(); discardStemSession(); });
  document.getElementById('stemBpmScrim')?.addEventListener('mousedown', (e) => {
    if (e.target.id === 'stemBpmScrim') { closeStemBpmPreview(); discardStemSession(); }
  });
  document.getElementById('stemBpmContinue')?.addEventListener('click', async () => {
    const bpm = parseInt(document.getElementById('stemBpmInput')?.value, 10);
    if (!bpm || bpm <= 0 || !stemSession) return;
    if (!stemBpmPreparedFor(bpm)) {
      await processStemLoopAtBpm(bpm);
      return;
    }
    const cont = document.getElementById('stemBpmContinue');
    if (cont) { cont.disabled = true; cont.textContent = 'Aligning…'; }
    try {
      const aligned = await window.api.stemCutter.alignLoop({
        tempPath: stemSession.tempPath,
        bpm,
        alignNudgeSec: stemBpmAlignNudge,
      });
      stemSession.lengthSeconds = aligned.lengthSeconds;
      stemSession.alignNudgeSec = 0;
      stemSession.barSnapped = true;
      stemBpmAlignNudge = 0;
      stemSession.bpm = bpm;
      stemSession.loopRegion = stemBpmLoopRegion ? { ...stemBpmLoopRegion } : null;
      const parts = [];
      if (aligned.removedStartSec > 0.001) parts.push(`${aligned.removedStartSec.toFixed(2)}s cut from start`);
      if (aligned.removedEndSec > 0.001) parts.push(`${aligned.removedEndSec.toFixed(2)}s cut from end`);
      if (parts.length) parts.push(`${aligned.bars} bars`);
      if (parts.length) toast(parts.join(' · '));
      await loadStemSessionWave();
      closeStemBpmPreview();
      openStemCutPopup();
    } catch (err) {
      toast('Could not align loop — ' + err.message);
      renderStemBpmUi(bpm);
    }
  });

  document.getElementById('stemCutBack')?.addEventListener('click', () => {
    closeStemCutPopup();
    if (stemSession?.bpm) document.getElementById('stemBpmInput').value = String(stemSession.bpm);
    openStemBpmPreview();
  });
  document.getElementById('stemCutX')?.addEventListener('click', () => { closeStemCutPopup(); discardStemSession(); });
  document.getElementById('stemCutCancel')?.addEventListener('click', () => { closeStemCutPopup(); discardStemSession(); });
  document.getElementById('stemCutScrim')?.addEventListener('mousedown', (e) => {
    if (e.target.id === 'stemCutScrim') { closeStemCutPopup(); discardStemSession(); }
  });
  document.getElementById('stemCutGo')?.addEventListener('click', () => runStemCut());

  document.getElementById('stemDiscardBtn')?.addEventListener('click', () => discardStemSession());
  document.getElementById('stemCancelVerify')?.addEventListener('click', () => {
    if (stemCuts.length) openStemCutPopupForEdit();
    else discardStemSession();
  });
  document.getElementById('stemImportBtn')?.addEventListener('click', () => importStemCuts());

  document.getElementById('stemList')?.addEventListener('click', (e) => {
    const play = e.target.closest('[data-stem-play]');
    if (play) { toggleStemPreview(+play.dataset.stemPlay); return; }
    const rm = e.target.closest('[data-stem-rm]');
    if (rm) {
      toggleStemRemoved(+rm.dataset.stemRm);
      return;
    }
    const tagRm = e.target.closest('[data-stem-tag-rm]');
    if (tagRm) {
      removeStemRowTag(+tagRm.dataset.stemTagRm, tagRm.dataset.rm);
      return;
    }
    const tagBox = e.target.closest('[data-stem-tags]');
    if (tagBox) {
      tagBox.querySelector('[data-stem-tag-inp]')?.focus();
    }
  });
  document.getElementById('stemList')?.addEventListener('input', (e) => {
    const inp = e.target.closest('[data-stem-name]');
    if (inp) stemCuts[+inp.dataset.stemName].name = inp.value;
    const tagInp = e.target.closest('[data-stem-tag-inp]');
    if (tagInp) showStemRowTagSug(+tagInp.dataset.stemTagInp, tagInp.value);
  });
  document.getElementById('stemList')?.addEventListener('focusin', (e) => {
    const tagInp = e.target.closest('[data-stem-tag-inp]');
    if (!tagInp) return;
    tagInp.closest('.tagbox')?.classList.add('focus');
    showStemRowTagSug(+tagInp.dataset.stemTagInp, tagInp.value);
  });
  document.getElementById('stemList')?.addEventListener('focusout', (e) => {
    const tagInp = e.target.closest('[data-stem-tag-inp]');
    if (!tagInp) return;
    tagInp.closest('.tagbox')?.classList.remove('focus');
    setTimeout(() => {
      const i = +tagInp.dataset.stemTagInp;
      const wrap = tagInp.closest('.stem-row-tags');
      if (!wrap?.contains(document.activeElement)) {
        document.querySelector(`[data-stem-tag-sug="${i}"]`)?.classList.remove('open');
      }
    }, 120);
  });
  document.getElementById('stemList')?.addEventListener('keydown', (e) => {
    const tagInp = e.target.closest('[data-stem-tag-inp]');
    if (!tagInp) return;
    const i = +tagInp.dataset.stemTagInp;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (tagInp.value.trim()) addStemRowTag(i, tagInp.value);
    } else if (e.key === 'Backspace' && !tagInp.value) {
      const tags = stemCuts[i]?.tags;
      if (tags?.length) {
        removeStemRowTag(i, tags[tags.length - 1]);
        showStemRowTagSug(i, '');
      }
    }
  });
  document.getElementById('stemList')?.addEventListener('mousedown', (e) => {
    const b = e.target.closest('[data-stem-tag-add]');
    if (!b) return;
    e.preventDefault();
    addStemRowTag(+b.dataset.stemTagAdd, b.dataset.add);
  });

  document.getElementById('stemNoKey')?.addEventListener('click', () => {
    const on = !document.getElementById('stemNoKey').classList.contains('on');
    document.getElementById('stemNoKey').classList.toggle('on', on);
    document.getElementById('stemKeyRow').classList.toggle('nokey', on);
  });
  document.querySelectorAll('#stemQual [data-q]').forEach((b) => {
    b.addEventListener('click', () => document.querySelectorAll('#stemQual [data-q]').forEach((x) => x.classList.toggle('on', x === b)));
  });

  const stemTagInput = document.getElementById('stemTagInput');
  document.getElementById('stemTagBox')?.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { removeSharedStemTag(rm.dataset.rm); return; }
    stemTagInput?.focus();
  });
  stemTagInput?.addEventListener('focus', () => {
    document.getElementById('stemTagBox')?.classList.add('focus');
    showStemTagSug(stemTagInput.value);
  });
  stemTagInput?.addEventListener('blur', () => {
    document.getElementById('stemTagBox')?.classList.remove('focus');
    setTimeout(() => {
      if (!document.getElementById('stemTagBox')?.contains(document.activeElement)) {
        document.getElementById('stemTagSug')?.classList.remove('open');
      }
    }, 120);
  });
  stemTagInput?.addEventListener('input', () => showStemTagSug(stemTagInput.value));
  stemTagInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (stemTagInput.value.trim()) addStemTag(stemTagInput.value);
    } else if (e.key === 'Backspace' && !stemTagInput.value && stemTags.length) {
      removeSharedStemTag(stemTags[stemTags.length - 1]);
      showStemTagSug('');
    }
  });
  document.getElementById('stemTagSug')?.addEventListener('mousedown', (e) => {
    const b = e.target.closest('[data-add]');
    if (b) { e.preventDefault(); addStemTag(b.dataset.add); }
  });

  document.getElementById('stemRoot').innerHTML = NOTES.map((n, i) => `<option value="${i}">${n}</option>`).join('');
})();

(function setupWeave() {
  document.getElementById('weavePlayBtn')?.addEventListener('click', () => weaveTogglePlay());
  document.getElementById('weaveShuffleBtn')?.addEventListener('click', () => weaveShuffleAll());
  document.getElementById('weaveAddLine')?.addEventListener('click', () => {
    if (weaveSlots.length >= WEAVE_MAX) {
      toast(`Weave supports up to <b>${WEAVE_MAX}</b> lines`);
      return;
    }
    weaveSlots.push(defaultWeaveSlot(''));
    renderWeaveLines();
    void saveWeaveTemplate();
  });
  document.getElementById('weaveScope')?.addEventListener('change', (e) => {
    weaveScope = e.target.value === 'folder' ? 'folder' : 'all';
    renderWeaveLines();
    void saveWeaveTemplate();
  });
  document.getElementById('weaveLines')?.addEventListener('click', (e) => {
    const reroll = e.target.closest('[data-weave-reroll]');
    if (reroll) { weaveOnReroll(reroll.dataset.weaveReroll); return; }
    const pick = e.target.closest('[data-weave-pick]');
    if (pick) { openWeavePick(pick.dataset.weavePick); return; }
    const lock = e.target.closest('[data-weave-lock]');
    if (lock) {
      const slot = weaveSlotByUid(lock.dataset.weaveLock);
      if (slot) { slot.locked = !slot.locked; renderWeaveLines(); void saveWeaveTemplate(); }
      return;
    }
    const mute = e.target.closest('[data-weave-mute]');
    if (mute) {
      const slot = weaveSlotByUid(mute.dataset.weaveMute);
      if (slot) {
        slot.muted = !slot.muted;
        renderWeaveLines();
        if (weavePlaying) void weavePlayAt(weaveFrac());
      }
      return;
    }
    const solo = e.target.closest('[data-weave-solo]');
    if (solo) {
      const uid = solo.dataset.weaveSolo;
      weaveSoloUid = weaveSoloUid === uid ? null : uid;
      renderWeaveLines();
      if (weavePlaying) void weavePlayAt(weaveFrac());
      return;
    }
    const rm = e.target.closest('[data-weave-rm]');
    if (rm && weaveSlots.length > 1) {
      const uid = rm.dataset.weaveRm;
      weaveSlots = weaveSlots.filter((x) => x.uid !== uid);
      if (weaveSoloUid === uid) weaveSoloUid = null;
      renderWeaveLines();
      void saveWeaveTemplate();
      if (weavePlaying) void weavePlayAt(weaveFrac());
    }
  });
  document.getElementById('weaveLines')?.addEventListener('change', (e) => {
    const vol = e.target.closest('[data-weave-vol]');
    if (vol) {
      const slot = weaveSlotByUid(vol.dataset.weaveVol);
      if (slot) {
        slot.volume = clampPreviewVolume(+vol.value / 100);
        if (weaveAudio) {
          const layer = weaveAudio.sources.find((x) => x.slotUid === slot.uid);
          if (layer) layer.gain.gain.setTargetAtTime(slot.volume * 0.92, AC().currentTime, 0.02);
        }
        vol.closest('.weave-line-foot')?.querySelector('.weave-vol-lbl')?.replaceChildren(document.createTextNode(`${Math.round(slot.volume * 100)}%`));
        void saveWeaveTemplate();
      }
      return;
    }
  });
  document.getElementById('weaveLines')?.addEventListener('keydown', (e) => {
    const inp = e.target.closest('[data-weave-tag]');
    if (!inp || e.key !== 'Enter') return;
    e.preventDefault();
    weaveOnTagChange(inp.dataset.weaveTag, inp.value);
    inp.blur();
  });
  document.getElementById('weaveLines')?.addEventListener('blur', (e) => {
    const inp = e.target.closest('[data-weave-tag]');
    if (!inp) return;
    const slot = weaveSlotByUid(inp.dataset.weaveTag);
    if (slot && slot.tag !== inp.value.trim()) weaveOnTagChange(inp.dataset.weaveTag, inp.value);
  }, true);
  document.getElementById('weavePickX')?.addEventListener('click', closeWeavePick);
  document.getElementById('weavePickScrim')?.addEventListener('mousedown', (e) => {
    if (e.target.id === 'weavePickScrim') closeWeavePick();
  });
  document.getElementById('weavePickSearch')?.addEventListener('input', renderWeavePickList);
  document.getElementById('weavePickTagOnly')?.addEventListener('change', renderWeavePickList);
  document.getElementById('weavePickList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-weave-pick-id]');
    if (btn) weaveOnPickSound(+btn.dataset.weavePickId);
  });
  document.getElementById('weaveDragBtn')?.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    void weaveBeginDrag();
  });
})();

async function init() {
  try {
    userSettings = { username: '', theme: 'default', surface: 'matte', darkMode: true, bgMotion: false, bgLiquid: false, bgSpaceParticles: false, bgSpaceDots: false, bgNebulaAurora: true, bgNebulaDots: true, playlistSync: false, previewVolume: 1, ...(await window.api.settings.get()) };
    state.playlistSync = userSettings.playlistSync === true;
    state.previewVolume = clampPreviewVolume(userSettings.previewVolume);
    applyMasterVolume(state.previewVolume, { immediate: true });
    if (userSettings.theme === 'studio') {
      userSettings.theme = 'forge';
      if (!userSettings.surface || userSettings.surface === 'glass' || userSettings.surface === 'glossy') userSettings.surface = 'studio';
      await window.api.settings.set({ theme: 'forge', surface: userSettings.surface });
    }
    applyMood(userSettings.theme);
    applySurface(userSettings.surface || 'matte');
    if (userSettings.surface && userSettings.surface !== document.documentElement.dataset.surface) {
      userSettings.surface = document.documentElement.dataset.surface;
      await window.api.settings.set({ surface: userSettings.surface });
    }
    if (typeof window.applyDarkMode === 'function') window.applyDarkMode(userSettings.darkMode !== false);
    const un = document.getElementById('userName');
    if (un) un.value = userSettings.username || '';
    loadWeaveSlotsFromSettings(userSettings.weaveLines);
    weaveScope = userSettings.weaveScope === 'folder' ? 'folder' : 'all';
  } catch (_) {
    loadWeaveSlotsFromSettings(null);
  }
  try { engine = await window.api.engineStatus(); } catch (_) { engine = { rubberband: false, persistent: false }; }
  setStretchStatus(false);
  if (!engine.rubberband) warnRubberBandMissing();
  await reloadLibrary();
  refreshFolderSelect();
  refreshStemFolderSelect();
  render();
  updateHistBtns();
  setupFolderDragDrop();
  setupSoundRowDrag();
  refreshExportCacheStats();
  refreshAppUpdateUi();
  try {
    applyBridgeState(await window.api.bridge.getState());
    window.api.bridge.onState(applyBridgeState);
  } catch (_) {}
  updatePlaylistSyncUi();
  if (!engine.persistent) toast('Running <b>in-memory</b> — imports reset on restart until SQLite is built');
}
init();
