# 04 — Research (so you don't redo it)

Findings from web research during the project. Treat figures as "as-researched in mid-2026" —
**re-verify prices/licensing before committing money**, as they change.

---

## Time-stretch / pitch-shift engines

### Signalsmith Stretch — **current choice for the prototype**
- **MIT licensed** — free, commercial use allowed, no royalties.
- Has a **Web Audio (WASM/AudioWorklet) build** on NPM/jsDelivr
  (`signalsmith-stretch`, used at v1.3.2). The build is **one self-contained JS file with the
  WASM inlined as base64**, which is exactly why it could be embedded into our single HTML.
- **Polyphonic**, independent time + pitch, **formant control**, transient handling. Best
  time-stretch range ~0.75×–1.5×; handles multi-octave pitch.
- C++ source is also MIT (relevant if reused in the VST, though a commercial engine is more
  likely there).
- **Verdict:** the best *free, inlinable, offline* option. Used here.

### zplane élastique — **the commercial reference; what FL Studio uses**
- **Industry standard**, integrated into many DAWs. *"Most DAWs license zplane élastique, and
  it's commonly regarded as the best off-the-shelf algorithm."*
- **FL Studio confirmed:** the Edison/Wave-Editor stretch tool uses **élastique Pro**; the
  Sampler Channel runs a **simplified version of the same engine**. The mode names are
  élastique modes: **e3 Generic** (default for full loops; preserves stereo), **e3 Mono**
  (monophonic — pitch-tracked, cleaner, but artifacts on polyphonic), **Slice Stretch**
  (transient slicing), **Resample** (turntable).
- élastique Pro also offers **formant/spectral-envelope shifting** for formant-preserving
  pitch.
- **Pricing:** quote-only (contact sales). Not inlinable into a web app (native C++).
- **Verdict:** the quality ceiling; the natural choice for the **Phase-3 VST** if budget
  allows.

### Rubber Band — strong, with a clean commercial option
- **Dual-licensed: GPL** (fine for a free, open app) **or a one-time perpetual commercial
  license with no royalties** (needed to ship inside a closed-source paid VST).
- As-researched commercial pricing (re-verify): ~**£590** standard with attribution;
  ~**£1,490** non-attribution for publishers <10 employees; ~**£9,320** for larger.
  (Companion **MiniBPM** for tempo estimation ~£240.)
- Its **R3 ("finer") engine** is very good. Native C++; not a browser build.
- **Verdict:** the most attractive *paid-but-affordable, no-royalty* option for the VST.

### Superpowered — **what Splice itself uses**
- **Splice acquired Superpowered Inc. (2020)**, so Splice **owns** the Superpowered audio
  SDK — that's the engine behind Splice's stretching (not élastique, as one might assume).
- Has a **browser WASM build**, independent stretch+pitch, transient preservation, a
  **loop-tuned mode**. Pricing is **contact-sales**; free eval is limited (≤ ~1000 installs,
  no public release).
- **Verdict:** good and real-time-optimized, but commercial/quote-only; not used here.

### Others noted
- **SoundTouch** — permissive license but noticeably lower quality.
- **iZotope Radius / Dirac** — high quality, commercial; used in some DAWs.

---

## Quick decision guide

| Context | Recommended engine | Why |
|---|---|---|
| This web prototype | **Signalsmith (MIT)** | Free, inlinable, offline, good enough to prove quality |
| Phase-1 Electron preview | Signalsmith (same web build) | Reuses the prototype's engine directly |
| Phase-3 VST (budget) | **Rubber Band** (perpetual, no royalty) or **élastique** | Commercial-grade; Rubber Band is the affordable no-royalty path |
| Phase-3 VST (max quality, budget ok) | **zplane élastique Pro** | The reference; what FL uses |

---

## The formant question (settled)

Should the engine preserve formants during pitch-shift (to avoid the "chipmunk" effect)?
**Left off by default**, because:

- Formant correction estimates a spectral envelope + a fundamental, then re-stamps the
  envelope after shifting. That's reliable on a **single voice** (solo vocal / mono lead) and
  removes the chipmunk effect there.
- On a **full loop** (drums + bass + melody at once) there's no single fundamental/envelope,
  so the estimator jitters and it **adds roughness/warble** — i.e. it can make typical
  material *worse*. (This is the same reason FL's e3 Mono only suits monophonic sources.)
- The app's common case is **key-matching by a few semitones**, where formants barely move
  audibly anyway — plain pitch-shifting already sounds clean.

**Action if revisited:** expose it only as an opt-in **"vocal mode"** (Signalsmith
`setFormantSemitones(0, compensate=true)` + a fundamental estimate / auto-detect), applied
solely to monophonic vocal/lead one-shots — never blanket-on for loops.

---

## Hard technical facts confirmed

- **A VST host does not expose the project's musical key.** Tempo, time-signature, playhead,
  bar position, and play/stop *are* exposed. ⇒ BPM automatic, key manual. (Drives the whole
  "no key detection" decision.)
- **AudioWorklet + cross-origin/CDN loading is fragile** (secure-context and CORS pitfalls).
  Inlining a self-contained WASM build and driving it on the main thread for **offline**
  rendering sidesteps all of it.
