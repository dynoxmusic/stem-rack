# v2 — Desktop app (Phase 1): Electron + SQLite + Rubber Band R3

This is the start of the **real** product (the Electron desktop app). The single-file
prototype at `../library-app.html` is **v1** — kept untouched as the comparison baseline and
living UX spec. This `v2/` folder is where the production engine and persistence live.

## ✅ Current status (resume here)

- v2 scaffold built; **engine decided = Rubber Band R3 offline** (buy £590 Standard on release).
- `npm install --omit=optional` completes cleanly (no compiler needed; sqlite + Rubber Band
  are optional native builds with JS/in-memory fallbacks).
- **The app now launches.** It runs on the **JS fallback engine + in-memory store** (the two
  optional native builds — `better-sqlite3` and the Rubber Band addon — aren't compiled yet,
  so the console prints `[db] better-sqlite3 not built — using in-memory store`, which is the
  expected fallback, not an error).
- **Resolved blocker (was: "Electron failed to install correctly").** The 96 MB Electron zip
  *did* download fine (it's cached at `~/Library/Caches/electron/<hash>/electron-v33.4.11-darwin-arm64.zip`),
  but Node's `extract-zip` step in `electron`'s `install.js` silently produced only a ~312 KB
  **stub** `node_modules/electron/dist/` — a truncated `Electron.app` with no real binary, no
  `version`, no `path.txt`. That stub is what made `npm start` report the install error.
  **Fix that worked:** extract the cached zip with the system `unzip` instead of the Node path:

  ```bash
  cd v2
  ZIP=~/Library/Caches/electron/*/electron-v33.4.11-darwin-arm64.zip
  rm -rf node_modules/electron/dist node_modules/electron/path.txt
  mkdir -p node_modules/electron/dist
  unzip -q $ZIP -d node_modules/electron/dist
  printf 'Electron.app/Contents/MacOS/Electron' > node_modules/electron/path.txt
  npm start
  ```

  (If `node_modules/electron/dist/version` reads `33.4.11` and `du -sh dist` shows ~240 MB,
  the extraction is good.) Node 24.17.0 is installed.
- Once the window opens: full prototype UI (glass theme, folders, compatibility colours, transport, upload popup with tags/key/BPM). Drop a WAV → metadata popup → preview with offline stretch.

## Try it fast

v2 runs with a **pure-JS engine out of the box** and an **in-memory library**, so you don't
need a C++ compiler (no Xcode CLT, no Python) just to look around and hear loops stretch/pitch:

```bash
cd v2
npm run try          # = npm install && npm start   (JS engine + in-memory store)
```

> You only need **Node 20+** for this. The database (`better-sqlite3`) and the Rubber Band
> engine are both **optional native builds** — if they aren't compiled yet, the app falls
> back automatically (in-memory storage + the JS engine) and still runs. Persistence and R3
> turn on once you build them (see below). So `npm install` printing a long red
> `better-sqlite3` build error is **harmless** here — the install still completes.

### If a previous install left a broken `node_modules`
```bash
cd v2
rm -rf node_modules package-lock.json
npm install          # better-sqlite3 may fail to build — that's fine, it's optional
npm start
```

The header shows a **yellow "JS fallback"** pill until you build Rubber Band, then a green
**"Rubber Band R3"** pill. To get the high-quality engine:

```bash
npm run setup        # install + fetch Rubber Band source + build native + rebuild sqlite
npm start
```

(You still need Node 20+ installed; `npm run setup` additionally needs Xcode Command Line
Tools for the C++ build — see "One-time setup" below.)

**Audio engine:** [Rubber Band Library](https://breakfastquay.com/rubberband/) v4.0.0, driven
**offline** at the highest quality (R3 "finer" engine). Offline is intentional — a sound is
rendered once into a buffer (a fraction of a second) then looped in real time, which is
exactly the trade the owner approved ("a second to load is fine; I want maximum quality").

> **Status: scaffold, not yet built.** None of this runs until you install the toolchain
> below. The code is written and wired; the native engine just needs compiling.

---

## Licensing (read this)

Rubber Band is **GPL or commercial**. During development you use the **GPL source** (fetched
by the script below). Before you **distribute** the app/VST you buy the **Standard commercial
licence (£590, one-time, perpetual, no royalties)** at
<https://breakfastquay.com/technology/license.html> — that licence supersedes the GPL and only
asks for a visible "Rubber Band Library" credit (fine for a paid plugin). Do **not** ship a
build made against the GPL source without that licence.

---

## One-time setup (macOS)

This Mac currently has **no compiler and no Node**. Install both:

```bash
# 1. Xcode Command Line Tools (gives you a real clang/make). Approve the GUI dialog it opens.
xcode-select --install

# 2. Node.js 20+ (any of these):
#    - download the macOS .pkg from https://nodejs.org   (simplest), OR
#    - brew install node   (if you install Homebrew first), OR
#    - nvm: https://github.com/nvm-sh/nvm  then `nvm install 20`
node -v   # should print v20+ once installed
```

## Build & run (full, with Rubber Band R3)

```bash
cd v2
npm install                 # Electron, better-sqlite3, node-gyp, etc.
npm run fetch:rubberband    # clones Rubber Band v4.0.0 GPL source into native/rubberband/vendor
npm run build:native        # compiles the Rubber Band N-API addon (build/Release/rubberband.node)
npm run rebuild:electron    # rebuilds better-sqlite3 against Electron's ABI
npm start                   # launches the app
```

…or just `npm run setup` to do all of the above in one shot. If the native build fails (e.g.
no Xcode CLT yet), `npm start` still works — it falls back to the JS engine automatically.

Then in the app: use **Import WAV…** to copy files into the library (persisted in SQLite under
Electron's userData), and use the **Engine bench** to load a WAV, set Sound/Project BPM +
semitones, and hit **Render & loop** to hear the offline Rubber Band render looping seamlessly.

---

## Architecture

```
src/main/main.js          Electron main: window, IPC handlers
src/main/preload.js       contextBridge — the only renderer↔main surface (window.api)
src/main/db.js            SQLite schema + queries (schema = docs/05-ROADMAP.md)
src/main/files.js         WAV import: copy into per-folder dirs, read length from header
src/main/stretch.js       offline render + the validated SEAMLESS-LOOP assembly
src/main/render-worker.js standalone Node process that runs the native addon (keeps DSP off the UI thread)
native/rubberband/        N-API binding (src/addon.cpp) + vendored source (fetched) + binding.gyp
src/renderer/index.html   full UI (ported from library-app.html)
src/renderer/styles.css   base + glass theme (extracted from prototype)
src/renderer/app.js         UI logic + playback; wired to window.api
src/renderer/nebula-bg.js   WebGL aurora + dot grid for nebula surface
```

**Why a worker process for the engine?** The native addon is built against **system Node**
(`node-gyp rebuild`), and runs in a spawned `node` process. That sidesteps Electron-ABI
rebuild pain for the engine and keeps the (offline, possibly ~1s) render off the UI thread.
`better-sqlite3` runs in the Electron main process, so it *does* get `electron-rebuild`.

**Seamless looping** is the same trick validated in the prototype: render 3 concatenated
copies, keep the middle period (no fade-in/flush at the edges), ~6 ms equal-power crossfade at
the seam. See `src/main/stretch.js`.

### If the native build complains
`binding.gyp` compiles the repo's `single/RubberBandSingle.cpp` (built-in FFT + resampler, no
external deps). If that file isn't present in the tag or fails to compile, build Rubber Band
per its own docs and point `binding.gyp` at `src/*.cpp` instead.

## Not done yet (next steps)
- Pack export/import (`.<appname>` zip) and folder cover images.
- Edit metadata popup (re-open upload form on existing sounds).
- Real drag-to-DAW (OS-level file drag with pre-rendered WAV).
- The app still needs a **name** (blocks the pack extension + storefront).
