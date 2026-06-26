# Stem Rack Connect Plugin

JUCE VST3 + AU plugin that connects your DAW to the Stem Rack desktop app.

## What it does

- Reads **DAW transport** (`AudioPlayHead`) on the audio thread — BPM, PPQ, play/stop.
- Sends transport to the app over **`ws://127.0.0.1:45892`** (~30 Hz).
- Receives **preview PCM** from the app and outputs it on the plugin track (route the track to a mixer channel in your DAW).

## Prerequisites

- **CMake 3.22+**
- **Xcode** (macOS) or **Visual Studio 2022** (Windows)
- **JUCE 8** — fetched automatically via CMake `FetchContent`

## Build (macOS)

```bash
cd v2/bridge-plugin
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --config Release
```

Artifacts:

- `build/StemRackConnect_artefacts/Release/VST3/Stem Rack Connect.vst3`
- `build/StemRackConnect_artefacts/Release/AU/Stem Rack Connect.component`

## Install (unsigned dev build)

```bash
bash installer/macos/install-local.sh
```

Then FL Studio → Options → Manage plugins → find **Stem Rack Connect** → rescan.

## FL Studio checklist

1. Insert **Stem Rack Connect** on an **instrument/MIDI track** (not master).
2. Open Stem Rack desktop app (`npm start` from `v2/`).
3. Status chip should show **Connected · FL Studio** and live BPM.
4. If position drifts: plugin wrapper → disable **Send loop position**.

## Protocol

See `docs/06-BRIDGE-RESEARCH.md` and `v2/src/main/bridge/protocol.js`.

## Test without building

With the app running:

```bash
cd v2 && npm run bridge:mock
```

## Installer (production)

- macOS: `installer/macos/build-pkg.sh` (requires Developer ID + notarization)
- Windows: `installer/windows/build-inno.iss` (requires Authenticode cert)

## License

GPL-3.0 (JUCE) — commercial distribution requires JUCE license + signing.
