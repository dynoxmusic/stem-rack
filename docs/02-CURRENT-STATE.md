# 02 — Current State (what the prototype actually does)

`library-app.html` is a **single self-contained file** (~196 KB; ~110 KB of that is the
inlined Signalsmith WASM engine). Open it in any modern browser — no build, no server, no
internet required. It is a **Phase-1 UI/UX + audio-engine proof of concept**, not the
production app.

> **Mental model:** this file proves the *feel* of the browser, the compatibility-colour
> system, and the *audio quality* of the stretch/pitch engine. It does **not** implement
> persistence, real file management, the bridge, or the VST.

---

## A. What's implemented (feature inventory)

**Library browser**
- Left **folder panel**: record-crate-style gradient cards, favourites, and the four smart
  folders (All / Recently Added / Recently Played / Favourites).
- Right **sound list**: per-row animated waveform thumbnail, name, key badge, BPM badge, tag
  pills, play button, and hover actions (edit / delete / drag handle).
- **Search** that filters by name/tag/key/BPM and **suspends hotkeys while focused**.
- **Sort** dropdown and a **major/minor filter**.

**Compatibility colour system (live)**
- Each row's tint and a small "fit" dot react in real time to the project BPM + project key.
- **Half/double-time aware** — a 70 BPM loop in a 140 BPM project reads green.
- Key implementation lives in functions like `hue(c)`, `dotColor(c)`, `tintBg(c)`,
  `rowFade(c)`, `fitLabel(o)` and the per-row `--row-fade` CSS variable.

**Transport bar**
- **Speed knob** snapping 0.5× / 1× / 2× (vertical drag), implemented as turntable-style
  `playbackRate` (pitch follows speed).
- **Key-lock** toggle, **project key selector**, **"Stretch to BPM"** toggle (force-locked
  on when connected).
- **DAW connect/disconnect button** (teal when connected) + a status chip showing
  "Connected · FL Studio" / "Standalone" and the editable project **BPM stepper**.
- **Engine badge** showing the active stretch engine.

**Upload**
- Real drag-and-drop; reads the actual WAV length and draws a real waveform via Web Audio
  decode.
- Full popup: name, tag autocomplete (with create-new), key + "No Key", manual BPM/bars,
  auto length, folder select/create.
- Pre-fill memory (key, BPM, bars, tags) with a **Clear** button; **duplicate-by-name**
  warning with `(1)/(2)` suffixing.

**Playback**
- Uploaded WAVs play their **real decoded audio, looping**, through the offline-rendered
  stretch/pitch buffer (see the engine section).
- The bundled **demo sounds are synthesized placeholders** (oscillator-based), so they
  illustrate the UI without shipping copyrighted audio.
- **1–8** keys seek to segment boundaries; **Recently Played** orders by last play time.

---

## B. The audio engine (the part that matters most)

This took the most iteration and is the thing most likely to be touched next. **Read this
before changing any stretch/pitch/volume code.**

### Architecture: render offline, then loop in real time

The owner's explicit requirement: *"pitch shifting doesn't have to happen in real time, but
it should play in real time. If it needs buffer time to re-stretch, do that."* So:

1. When a sound plays — or when the project BPM/key changes — the app **renders the entire
   stretched + pitch-shifted loop into an `AudioBuffer` offline** (synchronously, on the
   main thread; it's fast).
2. It then **loops that buffer in real time** via an `AudioBufferSourceNode`.
3. Changing BPM/key triggers a **re-render** (a brief "re-rendering…" state on the engine
   badge); the currently-playing buffer keeps looping on the audio thread while the new one
   is computed, then it swaps in.

This is **not** real-time streaming stretch. It was tried as a real-time AudioWorklet and
removed — it was fragile and sounded worse. Offline-render-then-loop is the committed design.

**Seamless looping (added).** A naive one-pass render fades in at the start and flushes to
silence at the end, so when `loop=true` wraps the end back to the start it dips to near-silence
every cycle — an audible **stutter** whenever BPM/key are shifted off the original (at the
original, the untouched source WAV loops directly, so it was never heard there). Fix:
`seamlessLoopBuffer()` renders **three concatenated copies** of the loop (`makeExtendedBuffer()`),
keeps the **middle period** (whose edges are real, continuous audio rather than fade-in/flush
transients), and applies a ~6 ms equal-power crossfade across the seam to absorb sub-sample
rounding. The kept period is exactly `round(inLen × tempo)` samples, so the loop stays
tempo-accurate. Verified headlessly on a periodic sine: seam envelope-RMS ratio ≈ **1.0** (was
≈ **0.04** before), length exact, frequency/RMS preserved, no NaNs. Note this was a
loop-assembly bug, **not** an engine-quality limit — a better engine would stutter the same way.

### The stretch/pitch engine: Signalsmith Stretch (offline), inlined

- **Primary engine: [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)**
  (MIT licensed, free for commercial use). Its web build is a **single self-contained JS
  file with the WASM embedded as base64** — so it's **inlined directly into
  `library-app.html`** (no CDN, no separate `.wasm`, works fully offline and inside
  sandboxes). It's exposed as a global factory `window.__ssFactory`.
- We **drive the WASM directly** (not via its AudioWorklet) on the main thread:
  `_presetDefault` → `_reset` → `_setTransposeSemitones` → `_setBuffers` →
  `_seek`/`_process`/`_flush`. This yields an **exact-length** offline render that does
  **time-stretch and pitch-shift in a single pass** (no separate resampling step), processes
  stereo channels jointly, and aligns output (we trim the engine's `outputLatency` pre-roll).
  See `ssRenderChannels()` in the app script.
- **Mapping:** `stretch = tempo = soundBPM / projectBPM` (so a 160 BPM loop in a 140 project
  renders ~14% longer = slower, pitch unchanged); `semitones = root-distance(soundKey →
  projectKey)` when key-lock is on. No-key sounds get `semitones = 0`.
- **Loudness:** after rendering, output is **RMS-matched to the source** and peaks are
  **soft-clipped** at ~0.92 (`tanh`). This fixes an earlier bug where a stretched loop could
  come out several dB quieter. Processed audio now plays at the **same volume** as untouched
  audio.

### Fallback engine: a phase vocoder (pure JS, no dependency)

If Signalsmith fails to initialize for any reason, `renderChans()` falls back to a
hand-written **phase vocoder** (`pvStretch`) + **cubic resampler** (`resampleCubic`). The
phase vocoder uses 2048-pt FFT at 75% overlap with **all-bin phase propagation**, **peak
phase-locking** (Laroche–Dolson) to kill the "watery" artifact, **transient phase-reset** to
keep attacks sharp, and **constant-window-sum normalization** to avoid edge blow-ups. It's
decent but audibly below Signalsmith; it exists so the app never breaks.

### Quality ceiling (important context)

Signalsmith is the **best free, inlinable, offline** option, but it is **not the absolute
state of the art**. The commercial tier — **zplane élastique** (what FL Studio uses),
**Rubber Band R3**, **Dirac**, **Superpowered** (what Splice uses) — is cleaner on hard
material but costs money and can't be inlined into a web page. That tier belongs in the
**Phase-3 VST**, where the specialist dev would license one. One unused Signalsmith lever
is **formant preservation** (deliberately left off — it helps solo vocals but adds roughness
on drums/polyphony; best as an opt-in "vocal mode"). Full reasoning in `04-RESEARCH.md`.

### How to verify the audio engine (do this after any DSP change)

Both the Signalsmith WASM **and** the fallback DSP run in Node, so you can prove correctness
without listening:

1. Pull the inlined factory out of the HTML (lines forming `window.__ssFactory = (function(){
   … })();`) into a temp `.js`, set `global.window = {}`, `require` it, then `await
   window.__ssFactory()` to get the module.
2. Extract `ssRenderChannels` / `renderChans` / `processBuffer` (and `pvStretch`,
   `resampleCubic`, `fft`, `hann` for the fallback) by brace-matching from the HTML.
3. Feed a known sine (e.g. 440 Hz), render at a few `(tempo, semitones)` settings, and assert:
   - **frequency** is preserved on tempo change and correct on pitch change,
   - **length** ≈ `round(inputLength × tempo)` (exactness matters for seamless loops),
   - **RMS** matches the source (loudness preserved), peaks ≤ 1.0,
   - **no NaNs**.

This exact harness was used during development and caught real bugs (output-length drops,
edge amplitude blow-ups, loudness loss). Re-run it whenever you touch the stretch path.

---

## C. The visual theme

- **Glassmorphism**, light by default with a **dark-mode toggle** (a sun/moon button in the
  brand row; it flips `document.documentElement.dataset.theme` and re-renders — **in-memory
  only, no localStorage**).
- Floating translucent cards (`.sidebar`, `.main`, `.transport`) with `backdrop-filter:
  blur(...) saturate(...)`, a wet-glass diagonal **sheen** + crisp light **edge**, soft
  blurred colour **orbs** behind everything, and a faint SVG fractal-noise texture overlay.
- **Palette:** blue/indigo accents with a **teal "connected" colour**. Purple was
  deliberately removed at the owner's request — if you touch accents, keep them blue/teal,
  not violet.
- Implemented as a single `<style id="glass-theme">` block that overrides a CSS-variable
  system (`--surface*`, `--glass-border`, `--accent*`, `--orb1..4`, `--sheen`, `--gloss`,
  etc.), defined for both `:root` (light) and `html[data-theme="dark"]`.

---

## D. File structure of `library-app.html`

One file, in this order:

1. `<head>` with two `<style>` blocks: the **base** stylesheet, then the
   **`<style id="glass-theme">`** override (themes + glass treatment).
2. The **DOM**: sidebar (folders), main (search + sound list), and the `<footer
   class="transport">`.
3. An inlined **`<script>`** that sets `window.__ssFactory` — this is the **entire
   Signalsmith engine** (emscripten factory + base64 WASM). Don't hand-edit it; it's a
   vendored build.
4. The **app `<script>`**: state, rendering, upload, the compatibility-colour math, the
   audio engine integration (`ssInitOnce`, `ssRenderChannels`, `renderChans`,
   `processBuffer`, the `pvStretch` fallback), transport handlers, hotkeys, and the theme
   toggle. It calls `ssInitOnce()` at load to warm up the engine.

There is **exactly one** of each: base `<style>`, glass `<style>`, Signalsmith `<script>`,
app `<script>`.

---

## E. Known limitations (what is deliberately NOT built here)

- **No persistence.** State is in-memory; a refresh resets everything. The spec's **local
  SQLite** is Phase-1 work not done in the prototype.
- **No real file management.** Uploaded WAVs are decoded in memory; there's no copying into
  per-folder directories on disk, and **no pack export/import**.
- **No Electron, no bridge, no VST.** The DAW connection is a **simulated demo toggle** — it
  does not talk to any real DAW. "Connected · FL Studio" is illustrative.
- **Demo sounds are synthesized**, not real audio.
- **Beat-synced preview** (waiting for the next bar when the DAW plays) is **specced but not
  wired** to a real clock — there's no real DAW clock to sync to yet.
- **Drag-to-DAW** is not implemented (it needs the OS-level file-drag the real app provides).
- The **speed knob** is turntable-style `playbackRate` (pitch follows); the pitch-independent
  matching is the separate BPM/key render path.
