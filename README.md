# Sound Library App + VST — project handoff

A personal sound-library desktop app + VST plugin — like Splice/Splice Bridge, but only for
your own uploaded WAVs. Browse your loops, preview them, and drag them into your DAW already
time-stretched to the project BPM and pitch-shifted to the project key.

This folder is a **complete handoff package** so the project can continue in Cursor (or any
AI editor) with full context and nothing lost.

## Run the prototype right now

Open **`library-app.html`** in any modern browser. No build, no server, no internet needed.
Drag a WAV onto it to try the upload flow; use the transport bar to change project BPM/key
and hear the (offline-rendered) stretch/pitch. It's a Phase-1 UI/UX + audio-engine proof of
concept — see `docs/02-CURRENT-STATE.md` for what is and isn't implemented.

## For an AI agent picking this up

Start with **`AGENTS.md`** (Cursor loads it automatically), then read `docs/` in order. Use
**Claude Opus 4.8, selected manually** in Cursor.

## Contents

```
.
├── README.md            ← you are here
├── AGENTS.md            ← agent orientation (read first)
├── library-app.html     ← the working single-file prototype
└── docs/
    ├── 01-PRODUCT-BRIEF.md   ← canonical spec (what to build)
    ├── 02-CURRENT-STATE.md   ← what the prototype does + audio-engine deep-dive
    ├── 03-DECISIONS.md       ← every decision + why (incl. reversals)
    ├── 04-RESEARCH.md        ← stretch engines, licensing, Splice/FL facts, formants
    └── 05-ROADMAP.md         ← open items, phases, migration plan
```

## Status in one line

Phase-1 UI/UX and the audio engine are prototyped and working; persistence, real file
handling, the DAW bridge, and the VST are not built yet; **the app still needs a name**.

## Tech notes

- **Stretch/pitch engine:** Signalsmith Stretch (MIT), embedded as inlined WASM, driven
  offline (render → loop in real time). A pure-JS phase vocoder is the fallback.
- **Prototype is intentionally one self-contained HTML file** with no external dependencies
  and no persistence (in-memory state).
- Third-party: Signalsmith Stretch is MIT-licensed
  (github.com/Signalsmith-Audio/signalsmith-stretch).
