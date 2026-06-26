# 05 — Roadmap & Migration

Where this goes next, and how to move from the single-file prototype to a real product.

---

## Immediate open items

1. **Name the app.** The only remaining spec blocker. It names the pack-file extension, the
   Gumroad page, and the VST in DAW plugin lists. *Owner's call — surface options, don't
   pick silently.*
2. **Engine-quality decision — DECIDED.** The owner confirmed preview does **not** need to be
   real-time (a ~1s offline render per sound is acceptable for maximum quality), which is
   exactly the prototype's offline-render-then-loop model. Production engine is now
   **Rubber Band Library v4.0.0, R3 ("finer") engine, run offline** at high quality. License:
   develop against the **GPL source**, buy the **Standard commercial licence (£590, one-time,
   perpetual, no royalties)** before distributing (it requires a visible credit; fine for a
   paid plugin). Signalsmith remains the engine of the single-file HTML prototype only (a
   native lib can't be inlined into the browser artifact). See `04-RESEARCH.md`.

## Phase-1 scaffold STARTED → `v2/`

The real Electron app has been scaffolded in `v2/` (the `library-app.html` prototype is kept
untouched as **v1**, the comparison baseline + UX spec). v2 runs out of the box on a **pure-JS
fallback engine** (`npm run try`) and upgrades to **Rubber Band R3** once the native addon is
built (`npm run setup`). Already wired (see `v2/README.md`):
- Electron shell (main/preload/renderer) with a contextIsolated `window.api`.
- **Rubber Band R3 offline** via an N-API addon (`native/rubberband/`), run in a spawned Node
  worker so the render stays off the UI thread; the validated **seamless-loop assembly** is
  ported into `src/main/stretch.js`.
- **SQLite** (`better-sqlite3`) with the schema below, and **WAV import** that copies files
  into per-folder dirs and reads length from the header.
- A scaffold renderer with an **engine bench** (load WAV → offline render → seamless loop).

Next: port the prototype's full UI onto this wiring; pack export/import; wire the upload popup.
3. **(Optional) "vocal mode"** with formant preservation, if the owner wants cleaner large
   pitch-shifts on solo vocals. Off by default for everything else.

---

## The three phases (from the brief)

**Phase 1 — Electron desktop app.** The library + browser + metadata + preview, standalone.
The prototype is the visual/UX spec for this. New work here:
- **Local SQLite** persistence (schema below) via e.g. `better-sqlite3`.
- **Real file management**: copy imported WAVs into the app's per-folder directories; read
  length on import.
- **Folder pack export/import** (zip with a custom extension; OS file-association via
  Info.plist / Windows registry).
- Port the prototype's **audio engine** (Signalsmith web build) into the Electron renderer —
  it's web tech, so it moves over directly.

**Phase 2 — Local bridge.** A local server/socket so the app reads the DAW's live tempo and
playhead. This is one of the **"hire a dev"** parts. Decide the transport (WebSocket/loopback)
and message shape early.

**Phase 3 — JUCE/C++ VST.** Hosted in the DAW; reads transport every audio buffer, sends it
to the app, receives/routes preview audio, and is the surface for the **paid license**. The
other **"hire a dev"** part. Likely uses a **licensed stretch engine** (élastique / Rubber
Band) rather than Signalsmith.

> **Foundational first step (per the original architecture discussion): nail the data model.**
> The pack format, the popup pre-fill memory, bulk-import matching, duplicate detection, and
> the compatibility scoring all read from the **same fields**. Get the schema right once and
> the rest hangs off it.

### Suggested SQLite schema (starting point — refine in Phase 1)
- `sounds`: id, name, file_path, folder_id, key_root (nullable), key_quality
  (major/minor/null), bpm, bars, length_seconds, created_at, last_played_at, is_favorite.
- `folders`: id, name, cover_image_path, sort_order, is_favorite.
- `tags`: id, name.
- `sound_tags`: sound_id, tag_id.
- Smart folders (All / Recently Added / Recently Played / Favorites) are **queries**, not
  rows.

---

## How to migrate this into Cursor cleanly

1. **Unzip this package into a fresh folder** and open that folder in **Cursor**.
2. Cursor auto-loads **`AGENTS.md`** at the root. **Select Claude Opus 4.8 manually** (not
   "Auto") so the full context fits — the owner specifically wants Opus 4.8, and Auto mode
   can shrink the context window.
3. Tell the agent: *"Read AGENTS.md and everything in docs/ before doing anything."*
4. Keep **`library-app.html`** as the **living reference prototype**. When you start the real
   build, **scaffold a new Electron project alongside it** rather than mutating the HTML into
   an app — the prototype is a spec-in-code, and it's more valuable kept runnable.
5. **Optional, if you prefer Cursor's structured rules** over a single `AGENTS.md`: convert
   the orientation into `.cursor/rules/*.mdc` files (each needs YAML frontmatter —
   `description`, `globs`, `alwaysApply`). Keep any always-on rule short to save context;
   put the long reference material in `docs/` and let the agent read it on demand. A plain
   `.md` inside `.cursor/rules/` is ignored — it must be `.mdc` with frontmatter, or live as
   `AGENTS.md`.

### Nothing is lost in this handoff
Everything the two of us established lives in these files: the full spec (`01`), the working
code + audio-engine details (`02` + `library-app.html`), every decision and dead end (`03`),
the engine/licensing research (`04`), and this plan (`05`). A fresh agent reading
`AGENTS.md` → `docs/` has the complete picture with no dependence on the original chat.

---

## Watch-outs for whoever continues

- **Don't auto-detect project key** (hosts don't expose it).
- **Don't reintroduce purple** in the theme; accents are blue/indigo + teal.
- **Don't add `localStorage`** to the prototype; persistence is SQLite in the real app.
- **Don't trust your ear on DSP changes — prove them in Node** (`02-CURRENT-STATE.md` →
  "How to verify the audio engine").
- **Keep `library-app.html` single-file** unless you're deliberately starting the Electron
  scaffold; the inlined Signalsmith `<script>` is a vendored build — don't hand-edit it.
- **Formant preservation stays off** except a future opt-in vocal mode.
