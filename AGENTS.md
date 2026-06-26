# AGENTS.md — Read this first

You are picking up an in-progress project. This file orients you. **Before writing any
code or answering anything substantive, read the four docs in `docs/` in order.** They
contain the complete spec, the current state, every decision and why it was made, and the
research already done. Do not re-derive or re-research things that are settled here.

> If you skim nothing else, skim `docs/01-PRODUCT-BRIEF.md` (what we're building) and
> `docs/02-CURRENT-STATE.md` (what exists today).

---

## What this project is (one paragraph)

A **personal sound-library desktop app + VST plugin** — think Splice / Splice Bridge, but
only for WAV files the user uploads themselves. The user browses their own loops/one-shots,
previews them, and drags them straight into their DAW (FL Studio is primary) already
time-stretched to the project BPM and pitch-shifted to the project key. It ships in three
phases: **(1)** an Electron desktop app (library + browser + preview), **(2)** a local
bridge so the app can read the DAW's live tempo/playhead, **(3)** a JUCE/C++ VST that the
DAW hosts. The owner is "vibe coding" the easy parts with an AI and will hire a specialist
dev for the hard native parts (bridge + VST).

## What exists today

A **single self-contained HTML file** — `library-app.html` — that is a working **prototype
of Phase 1's UI/UX and the audio engine**. It runs in any browser with no build step and no
server. It is a *spec-in-code and a proof of concept*, **not** the production codebase. The
real product (Electron + SQLite + JUCE) has not been scaffolded yet. See
`docs/02-CURRENT-STATE.md` for exactly what is and isn't implemented.

## The single most important open item

**The app still has no name.** Everything else is specced. The name decides the pack-file
extension, the Gumroad page, and the VST's name in DAW plugin lists. Don't invent one
silently — it's the owner's call.

---

## How to work in this repo

- **Use Claude Opus 4.8, selected manually** (not "Auto") so you get the full context window
  for these docs. The owner specifically wants Opus 4.8.
- **`library-app.html` is one file on purpose** (it was built to be downloaded and opened
  directly). Keep edits inside it unless you are deliberately starting the Electron
  scaffold. There is exactly one `<style id="glass-theme">` block, one inlined Signalsmith
  `<script>`, and one app `<script>`.
- **Never use `localStorage`/`sessionStorage`** in the prototype — it was authored as a
  browser artifact where those are unavailable, and state is intentionally in-memory
  (a refresh resets it). The real app uses local SQLite instead (Phase 1 work).
- **The audio engine can be validated headlessly in Node** (the Signalsmith WASM and the
  DSP both run there). See `docs/02-CURRENT-STATE.md` → "How to verify the audio engine."
  Do this after any change to the stretch/pitch/normalization code — you cannot trust your
  ear here, so prove it with sine-wave tests (correct frequency, exact length, preserved
  loudness, no NaNs).
- **Respect the corrections.** Several early spec ideas were reversed (e.g. the app does
  **not** detect musical key; key is set manually). `docs/03-DECISIONS.md` lists each
  reversal and why. Don't "helpfully" re-add a reverted idea.

## Doc map

| File | What's in it |
|---|---|
| `docs/01-PRODUCT-BRIEF.md` | The canonical product spec — the owner's full original briefing, plus the corrections folded in. **What to build.** |
| `docs/02-CURRENT-STATE.md` | What the prototype actually does today: feature inventory, the audio engine deep-dive, the visual theme, the file structure of `library-app.html`, and known limitations. **What exists.** |
| `docs/03-DECISIONS.md` | Every decision and its rationale, including the spec reversals and the audio-engine evolution. **Why things are the way they are.** |
| `docs/04-RESEARCH.md` | Time-stretch/pitch engines compared, licensing costs, what Splice/FL actually use, the formant question. **So you don't re-research.** |
| `docs/05-ROADMAP.md` | Open questions and the path forward across all three phases, plus how to migrate from this single-file prototype to a real Electron/JUCE project. **What's next.** |
| `docs/06-BRIDGE-RESEARCH.md` | Splice-style bridge architecture, protocol v1, FL caveats, installer plan. **Phase 2/3.** |

## Tone the owner prefers

Direct, honest, technically substantive, no fluff. They can read code and DSP. Flag real
trade-offs rather than hand-waving. When something can't be done cleanly, say so and explain
why. They value being told "this is the wrong approach" over being agreed with.
