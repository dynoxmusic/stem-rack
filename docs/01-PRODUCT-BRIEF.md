# 01 — Product Brief (canonical spec)

This is the source of truth for **what to build**. It is the owner's original, complete
briefing (lightly reformatted), with later **corrections folded in and marked**. Where a
later decision overrode the original text, the original is struck conceptually and the
current rule is marked **▶ CURRENT**. The rationale for each correction is in
`03-DECISIONS.md`.

---

## 0. Overview & architecture

A personal sound-library desktop app + VST plugin. "Think Splice and Splice Bridge but only
for sounds I upload myself." **WAV files only.** Mac and Windows. **FL Studio is the primary
DAW.** Three phases:

1. **Phase 1 — Electron desktop app.** The library, browser, metadata, preview. Standalone.
2. **Phase 2 — Local DAW bridge.** A local server/socket so the app can read the DAW's live
   tempo and playhead.
3. **Phase 3 — JUCE VST plugin (C++).** Hosted inside the DAW; sends transport data to the
   app and receives audio to route.

The owner is vibe-coding this with AI and will **hire a real dev for the hard parts** (the
bridge and the VST/native layer). Persistence is **local SQLite only — no backend, no
servers, no cloud** (except the Gumroad storefront for license sales).

---

## 1. Uploads & metadata

- **WAV only.** All other formats rejected on drop.
- **Drag-and-drop a WAV ⇒ a metadata popup** opens with fields (in order):
  1. **Name** the loop
  2. **Tags** (autocomplete from existing tags; brand-new tags are created on the fly)
  3. **Key** — dropdown C, C#, D, D#, E, F, F#, G, G#, A, A#, B, with **major/minor**
     options. ▶ CURRENT: there is also a **"No Key"** option (for drums/percussion).
  4. **BPM** — **manual number entry only. No auto-detect.**
  5. **Bar count** — manual number entry.
  6. **Length** — **auto-read from the WAV** (never manually entered).
  7. **Folder** assignment (pick existing or create new).
- **Pre-fill memory:** the app remembers the **key, BPM, bar count** (and length is read per
  file) of the last upload and pre-fills the next popup, to speed up batch uploads from one
  session/pack. ▶ CURRENT: carry-over memory is **key, BPM, bars, and tags**.
- **Clear button** inside the popup resets the pre-filled memory fields back to blank (for
  when you switch to a different project/session).
- **Bulk import:** supported when all dropped files share identical metadata.
  ▶ CURRENT: bulk import shows **one popup with shared metadata for the whole batch, and
  does not run duplicate detection** on the batch. (Original idea of per-file flagging of
  mismatches was simplified to this.)
- **Duplicate detection on upload.** ▶ CURRENT: detection is **by name** (the name is
  auto-filled from the dragged filename and is editable). A small popup warns it's a
  duplicate with an "ignore" option; if ignored, the name gets `(1)`, `(2)`, … appended.
- **File handling:** on import, files are **copied into per-folder directories** (the app
  owns its own copy; it doesn't just reference the original path).

## 2. Tags

- **Premade defaults** (not exhaustive): bass, chords, lead, dark, perc, vocal, fx, loop,
  one-shot, guitar, piano, strings, brass, synth, pad, arp, drum, hat, kick, snare, clap,
  riser, transition, melodic, atmospheric.
- **Fully custom** — anything typed that doesn't exist is created and saved to the tag
  library. Autocomplete shows existing tags first.
- **Displayed everywhere as rounded pills**, light-grey background, dark text. Clickable to
  filter the list. Multiple tags per sound.

## 3. Library browser — left panel (folders)

Styled like the folder/browser panel in **Portal by Output** — card/tile layout, "like
flipping through a record crate." Each folder has:

- **Custom uploadable cover image** (click to upload/replace).
- **Inline rename** on double-click.
- **Sound count** beneath the name.
- **Manually draggable** to reorder.
- **Favoritable**, with favorites pinned to the top.
- **Export button** to share the folder as a pack (see §9).

**Smart folders** always visible:

- **All** — flat view of every sound across all folders.
- **Recently Added** — last 20 uploads regardless of folder.
- **Recently Played** — sounds previewed recently across any folder.
- **Favorites** — all starred sounds across all folders.

## 4. Library browser — right panel (sound list)

Each sound row:

- **Animated waveform thumbnail** (reacts to playback during preview — not static).
- **Sound name**, **key badge**, **BPM badge**, **tag pills**, **play button**.
- **Hover reveals:** edit metadata, delete, drag-to-DAW.
- **Row background** is white with an *extremely subtle* compatibility-color tint
  (see §6) — "barely visible, tasteful, never garish."

**Sort options:** date added, BPM, key, name, recently played.

**Search bar** (top of the list): filters instantly by name, tag, key, or BPM as you type.
**Must be clicked to activate** — keyboard hotkeys are suspended while it's focused; click
back to the list or press **Escape** to resume hotkeys.

## 5. Keyboard hotkeys (active only when browsing, not in search)

- **Up/Down** — navigate the sound list.
- **Spacebar** — preview / stop the selected sound.
- **1–8** — jump to that segment of the currently-previewing sound. The track is divided
  into 8 equal parts (e.g. on an 8-second loop: 1 = 0:00, 2 = 0:01, … 8 = 0:07 — *the
  original briefing wrote these as minutes; seconds was the intent*). "Like DJ-ing through
  the sample." A fun differentiator, not essential.
- Clicking the search bar suspends all hotkeys; Escape / clicking the list resumes them.

## 6. Color compatibility system (a differentiator)

Every row shows a *very subtle* tint communicating how cleanly that sound will fit the
current project — essentially a **processing-quality confidence indicator**. Green = "drag
it in, it'll sound clean"; red = "preview carefully first."

- **BPM score** — from how far the sound's native BPM is from the project BPM. Further =
  more time-stretching = more artifacts = redder. ▶ CURRENT: this is **ratio-based and
  half/double-time aware** — a 70 BPM loop in a 140 BPM project reads as *green*, because
  it's a clean 2× relationship, not a huge stretch.
- **Key score** — from the **semitone distance** between the sound's root and the project
  root. 0 semitones = green; a tritone (6 semitones, the max distance) = red. Represents how
  much pitch-shifting (and thus quality loss) will be applied.
  - ▶ CURRENT: **major/minor is a filter, not a scoring input.** The tint is computed from
    BPM distance + key-**root** semitone distance only.
- **Combined** into one final tint per row.
- **Sounds with no key** (drum/perc loops) are scored on **BPM only** and are **never
  pitch-shifted**, regardless of project key.
- **10–20 colour steps** green → amber → orange → red. Extreme mismatches (e.g. 100 BPM in a
  160 BPM project) show red — usable but not recommended, which is what the colour says.

## 7. Waveform & playback

- **Waveform:** live animated visualizer reacting to preview audio (Splice-like / phone-
  preview feel). **8 subtle tick marks** divide it into the segments the 1–8 keys jump to.
- **Playback:** **one sound at a time**, smooth transitions, no clicks/pops between sounds.
  - **DAW playing:** the previewed sound **waits for the next beat/bar boundary** before
    starting, syncing into the project (Splice-style beat-synced preview).
  - **DAW paused:** sound previews **instantly** on spacebar/play.
  - Sounds can be **DJ-ed** with the 1–8 keys during preview.
  - ▶ CURRENT: when the DAW is connected, **preview is routed through the VST** (so it lives
    in the DAW's audio-clock domain and beat-sync is natural); when standalone, preview
    plays **in-app**.

## 8. Bottom transport bar (Splice-style, persistent)

- **Speed knob** — physical dial; click-drag or scroll. **Snaps to 0.5× / 1× / 2×** only. A
  small text label beneath shows the current speed. (Prototype: this is a turntable-style
  playback-rate control — pitch follows speed — separate from the pitch-independent BPM
  match.)
- **Key-lock toggle** — locks key so pitch-shifting is applied when dragging to the DAW.
- **Major/minor flip toggle** — flips the current key's interpretation.
- ▶ CURRENT additions in the prototype's transport: a **project key selector**, a **"Stretch
  to BPM" toggle** (force-locked ON whenever the DAW is connected), an editable **project
  BPM**, a **DAW connect/disconnect button** with a **connected/standalone status chip**,
  and a small **engine status badge** ("Stretch · Signalsmith · HQ").

## 9. DAW integration & the drag-to-DAW workflow

- The VST reads the **DAW's playhead and tempo every audio buffer** in real time. Preview
  audio stays in sync automatically when the DAW plays.
- **Drag a sound from the app into FL Studio's playlist/mixer and it lands already
  time-stretched to project BPM and pitch-shifted to project key.** No extra steps.
- **No-key sounds are never pitch-shifted**, regardless of project key or key-lock.
- **Time-stretch quality target: Splice.** A phase-vocoder-class approach prioritizing
  transient preservation. (See `04-RESEARCH.md` for the engine landscape and what's
  currently used.)
- A small **connection indicator** (green dot/badge when connected, grey when standalone),
  with the **current DAW BPM** shown next to it so you always know what the compatibility
  scores are computed against.

> ⚠️ **Hard constraint discovered early:** a VST host exposes **tempo, time-signature,
> playhead, bar boundaries, play/stop** — but **not the project's musical key**. FL Studio's
> scale highlighting is a piano-roll display feature, not broadcast to plugins. **Therefore
> BPM is automatic but key is manual** (a project-key selector in the app). This is *why*
> key detection was dropped. Do not try to auto-detect project key from the DAW.

## 10. VST UI (inside the DAW)

Intentionally minimal. Shows: connection status to the companion app, which audio channel
it's routing through, a subtle "live and receiving" indicator. Nothing else.

## 11. Folder export / pack system

Each folder has an **export button** that bundles into a single shareable pack file:

- all WAVs in the folder,
- full metadata JSON (tags, key, BPM, bar count, length per sound),
- the folder cover image,
- folder name/structure.

The pack uses a **custom file extension named after the app** (like `.serumbank` is named
after Serum). **Double-clicking the pack on any Mac/Windows install imports everything** —
cover image and all metadata — fully cross-platform. (Implementation: the pack is a renamed
zip; OS file-association via Info.plist on macOS and registry on Windows.)

## 12. License system

- **App is free.** **VST requires a purchased license to activate.**
- **Fully offline license validation — zero server calls after purchase.** No ongoing server
  cost.
- **Machine fingerprinting:** license tied to a hardware ID. **Each license allows ~2–3
  machine activations** so users can move machines without contacting support.
- **Asymmetric crypto:** private key signs licenses; public key baked into the binary
  verifies offline (~50–100 lines with an existing library; Ed25519 or RSA).
- **Storefront on Gumroad** — handles payment + automatic key delivery by email. No custom
  site.
- **VST price ≈ $20–25.**
- Getting cracked eventually is **expected and accepted**; fingerprinting stops casual key
  sharing (the realistic threat).
- ▶ CURRENT decision: the full license system is **deferred to the specialist dev.** Note
  the genuine tension — *zero-server validation*, *an activation cap*, and *free machine
  moves* can't all be perfectly satisfied at once without some server or signed-token
  mechanism. The dev resolves this. (Also: tying the hardware ID partly to MAC address is
  fragile — VPNs/virtual adapters/docks shift it and burn activations; prefer steadier
  CPU/disk/volume identifiers.)

## 13. Visual design direction

Primary references: **Portal by Output** (folder panel, card/tile aesthetic, browse feel)
and **Splice** (tag pills, waveform, beat-synced preview, bottom transport bar).

Original palette: white primary, `#F5F5F5` panels, subtle borders, very clean hover states,
nothing loud. Typography: **Inter, DM Sans, or Geist**. Generous spacing. Folder cards: cover
fills the card with name + count overlaid. Overall feel: clean, minimalist, premium,
"addictive to browse… like it was built by someone who actually makes music. Not a generic
developer tool."

▶ CURRENT: the prototype runs a **glassmorphism** theme on top of this direction — frosted
translucent white cards, backdrop blur + gloss, soft blurred colour "orbs" behind, a faint
noise texture, and a **dark mode** toggle. Accents are **blue/indigo with a teal "connected"
colour** (deliberately de-purpled at the owner's request). See `02-CURRENT-STATE.md`.

## 14. Still undecided

- **The app name.** This is the only remaining spec blocker. It names the pack extension,
  the Gumroad page, and the VST in plugin lists.
