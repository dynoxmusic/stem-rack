# 03 — Decisions & Rationale

Why things are the way they are. **If you're tempted to change one of these, read its
rationale first** — several were arrived at after being tried the other way.

---

## Product / spec decisions

**Detect BPM, not project key.**
A VST host exposes tempo/time-sig/playhead/bar/play-state but **not the project's musical
key** (FL's scale highlighting is piano-roll display, not broadcast to plugins). So BPM is
automatic from the bridge; **project key is set manually** via the project-key selector.
*Don't re-add DAW project-key auto-detection.*

**Key hint on import (v2).**
Per-file tonal analysis at import time (like Splice) is separate from project key. v2 runs
**Essentia.js `KeyExtractor`** in the main process on single-file adds and shows a **read-only
hint** next to the Key field — relative minor/major odds (e.g. `likely Am 72% · C maj 28%`).
It does **not** auto-fill root/quality; the user still sets key manually. Bulk import still
uses one shared metadata popup (no per-file detection). *License: `essentia.js` is AGPL-3.0.*

**Key selector = root + major/minor, with "No Key".**
Root distance drives the pitch-shift and the colour score. **Major/minor is a filter, not a
scoring input** (it doesn't change semitone distance). **"No Key"** sounds (drums/perc) are
**BPM-stretched only and never pitch-shifted**, regardless of project key or key-lock.

**Compatibility tint = BPM distance + key-root semitone distance, ratio-based.**
It must be **half/double-time aware** so a 70 BPM loop in a 140 project reads green (clean 2×
relationship, minimal stretch). The tint is a *quality-confidence* indicator, intentionally
very subtle.

**Duplicate detection by name.**
The name auto-fills from the dragged filename and is editable; duplicates warn and, if
ignored, get `(1)/(2)` suffixes. (Simpler and more predictable than content hashing for this
use case.)

**Bulk import = one shared-metadata popup, no per-file detection.**
Simplified from the original "flag each mismatched file individually." If a batch shares
metadata, one popup covers it.

**Carry-over memory = key, BPM, bars, tags** (Clear wipes it). Speeds up importing a pack of
same-tempo/key loops in one session.

**Files are copied into the app's own per-folder directories** on import (the app owns its
library; it doesn't depend on original file paths).

**Preview routes through the VST when the DAW is connected.**
That puts preview in the DAW's audio-clock domain, which is what makes Splice-style beat-sync
("wait for the next bar") natural. Standalone preview plays in-app. *This is the single
biggest architectural fork; it shapes Phases 1–3.*

**Time-stretch keeps pitch independent; "Stretch to BPM" is force-locked ON when connected.**
When you're hosted in a DAW at a fixed tempo, matching that tempo isn't optional.

**License system deferred to the specialist dev.**
There's a real tension: **zero-server validation + an activation cap + free machine moves**
cannot all be perfectly satisfied without *some* signed-token/server mechanism. Rather than
fake it, it's left for the dev. Also: avoid MAC-address-based fingerprinting (too volatile);
prefer CPU/disk/volume IDs. The asymmetric-signing approach (private signs, public verifies
offline) and the "cracking is accepted" threat model are sound.

**App is a single self-contained HTML file (the prototype).**
It was built to be downloaded and opened directly, with the audio engine inlined so it works
offline and in sandboxes. This is a deliberate prototype constraint, **not** the shape of the
production codebase.

---

## Visual decisions

**Glassmorphism + dark mode**, layered on the original "clean white, Portal/Splice" direction
— frosted translucent cards, blur, gloss sheen, blurred colour orbs, faint noise texture.

**De-purpled palette.** The owner asked for *less purple*; accents are now **blue/indigo**
with a **teal "connected"** colour. Keep it that way — don't reintroduce violet.

**No `localStorage`/`sessionStorage`.** The theme toggle and all state are in-memory by
design (browser-artifact origin + the prototype intentionally doesn't persist). Real
persistence is SQLite in the Electron app.

---

## Audio-engine evolution (most-iterated area)

The engine went through several generations. Knowing the dead ends saves you from repeating
them:

1. **WSOLA (time-domain).** First attempt. Cheap but sounded watery/artifacty on tonal
   material, especially pitch. Rejected as the primary engine (kept only as a tiny-clip
   helper at one point).
2. **Real-time Signalsmith AudioWorklet, loaded from CDN.** Tried streaming the stretch live
   through a worklet. **Removed** — fragile (CDN + worklet + secure-context issues), didn't
   load reliably for the owner, and real-time stretch wasn't even desired.
3. **Hand-written phase vocoder, offline render.** 2048-pt FFT, 75% overlap, all-bin phase
   propagation, **peak phase-locking** (kills phasiness), **transient phase-reset** (keeps
   attacks), **constant-window-sum normalization** (kills edge blow-ups), plus **cubic
   resampling** for pitch. A real step up, and it's the **current fallback**. Still audibly
   below commercial engines.
4. **Signalsmith Stretch, offline, inlined, driven via raw WASM.** **Current primary.** The
   self-contained WASM build is embedded in the HTML; we call `seek`/`process`/`flush`/
   `setTransposeSemitones` directly for an exact-length single-pass stretch+pitch. Validated
   in Node (correct frequency, exact length, preserved loudness). This is the committed
   design: *render offline → loop in real time*, with the phase vocoder as a safety net.

**Volume fix.** Early normalization only attenuated when peaks exceeded ~1.0, which dropped a
whole stretched loop by up to ~2 dB ("why is it quiet?"). Replaced with **RMS-match to the
source + tanh soft-clip** so processed audio plays at the **same loudness** as untouched
audio, without clipping. Verified numerically (output RMS == source RMS, peaks ≤ 1.0).

**Formant preservation: deliberately OFF.** Signalsmith can hold formants while shifting
pitch (removes the chipmunk effect). But it's an approximation needing a fundamental
estimate; it shines on **solo monophonic** sources and **adds roughness on drums/polyphonic
loops** — which is most of this app's material, and small key-matching shifts barely move
formants anyway. So it's off by default; if a "vocal mode" is ever added, turn it on only
there. (This mirrors FL's e3 Mono, which also only suits monophonic sources.)

**Speed knob is turntable-style** (`playbackRate`, pitch follows) per the original 0.5/1/2×
spec — distinct from the pitch-independent BPM/key render path.
