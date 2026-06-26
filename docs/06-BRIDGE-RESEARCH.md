# 06 — DAW Bridge Research (Splice-style)

How sample-library apps connect a **desktop app** to a **DAW-hosted plugin**, what works in
production, and what we're building for Stem Rack.

---

## What Splice Bridge actually does

Splice Bridge is **not** a generic MIDI bridge. It is a **companion VST3/AU** that:

1. **Lives on a track in your DAW** (typically a MIDI/instrument track).
2. **Opens a localhost link** to the Splice Desktop app when both are running.
3. **Reads the DAW transport** (tempo, play/stop, timeline position) from the host on the
   audio thread.
4. **Streams preview audio** from Desktop → plugin → DAW mixer, so auditions hear your FX
   chain and stay on the DAW clock.
5. **Applies stretch/pitch in Desktop** before paste/drag — the plugin is the clock + output
   bus, not the DSP engine.

User-facing requirements from Splice docs:

- Desktop app must be open.
- Plugin window may need to stay open (Logic requires this for audio).
- FL Studio has known quirks (see below).
- Copy/paste delivers an **offline-rendered** stretched file — same idea as our drag-export
  cache.

**What Splice does *not* do:** read project musical key from the host. Key is set in Desktop.
We follow the same rule (`03-DECISIONS.md`).

---

## Reference architectures

| Product | Plugin | Transport to app | Audio path | Notes |
|---|---|---|---|---|
| **Splice Bridge** | VST3/AU | Proprietary localhost (undocumented) | Desktop → plugin → DAW | Industry reference UX |
| **Virtual Drummer** (OSS) | VST3 | TCP sockets to Unity | MIDI out | Good IPC pattern reference |
| **mpump Link Bridge** | N/A (companion app) | `ws://127.0.0.1:PORT` | N/A | Clean WS-on-localhost pattern |
| **JamWide** | VST3/AU/CLAP | Internal + OSC | NINJAM network | DAW transport gates broadcast |

**Our choice:** `ws://127.0.0.1:45892` (fixed localhost port, JSON control + binary PCM).
Rationale:

- Electron already runs a Node main process — `ws` is trivial.
- Plugin C++ can use **ixwebsocket** or similar (same protocol as our Node mock).
- No cloud, no UDP firewall prompts (unlike Ableton Link).
- Versioned JSON messages; easy to debug in Wireshark/tcpdump.

---

## Data the plugin can read (JUCE `AudioPlayHead`)

From `processBlock()` only — **never** call `getPlayHead()` on the message thread.

| Field | Use in Stem Rack | Host support |
|---|---|---|
| `bpm` | Project tempo → stretch ratio, compatibility tint | Universal (mostly) |
| `ppqPosition` | Beat/bar-aligned preview start | Good in major DAWs |
| `timeInSamples` | Sample-accurate sync | Varies |
| `isPlaying` | Wait-for-bar vs instant preview | Universal |
| `timeSig` | Bar length in PPQ | Usually available |
| `isRecording` | Optional mute preview | Optional |

**Not available from any host:** project key / scale. Do not attempt.

### FL Studio specifics (primary DAW)

From Image-Line + JUCE forum reports:

1. Use **`getPosition()`** (not deprecated `getCurrentPosition()`).
2. Treat transport values as **constant for the current buffer** — never accumulate PPQ
   across buffers yourself; always read fresh host data each `processBlock`.
3. Wrapper setting **“Send loop position”** can break position — disable if users report
   drift (FL 9.0.3+ usually fine).
4. FL may request **very small buffers** aligned to PPQ — plugin must be real-time safe:
   no allocations, no locks, no socket I/O on the audio thread.
5. Test with **VST3** first; FL's VST2 wrapper is legacy.

---

## Threading model (non-negotiable)

```
┌─────────────────────────────────────────────────────────────┐
│  DAW audio thread (processBlock)                            │
│  - Read AudioPlayHead → atomics                             │
│  - Pull preview PCM from lock-free ring buffer → mix out    │
│  - NO sockets, NO JSON, NO malloc                           │
└──────────────────────────┬──────────────────────────────────┘
                           │ atomics + SPSC ring
┌──────────────────────────▼──────────────────────────────────┐
│  Plugin message / timer thread                                │
│  - Every ~33 ms: pack transport JSON → WebSocket send       │
│  - WS receive → push PCM into ring buffer                   │
└──────────────────────────┬──────────────────────────────────┘
                           │ ws://127.0.0.1:45892
┌──────────────────────────▼──────────────────────────────────┐
│  Electron main (bridge-server.js)                           │
│  - Fan-out transport to renderer via IPC                     │
│  - Accept preview PCM from renderer → forward to plugin      │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│  Renderer (app.js)                                          │
│  - BPM/stretch/tint from live transport                      │
│  - Beat-synced preview scheduling (next bar)                 │
│  - Offline Rubber Band render → send PCM to bridge           │
└─────────────────────────────────────────────────────────────┘
```

This matches how every reliable plugin↔app bridge is built. Splice almost certainly uses the
same separation; they just don't publish it.

---

## Protocol v1 (implemented in `v2/src/main/bridge/`)

**Control:** JSON text frames on WebSocket.

**Plugin → App**

```json
{ "type": "hello", "v": 1, "plugin": "StemRackConnect", "pluginVersion": "0.1.0", "daw": "FL Studio", "host": "macOS" }
{ "type": "transport", "seq": 120, "bpm": 140, "ppq": 17.25, "playing": true, "recording": false, "sampleRate": 44100, "timeSig": [4, 4] }
{ "type": "ping", "t": 1710000000 }
```

**App → Plugin**

```json
{ "type": "hello", "v": 1, "app": "StemRack", "appVersion": "0.0.1" }
{ "type": "preview_start", "id": "abc", "sampleRate": 44100, "channels": 2, "lengthFrames": 176400 }
{ "type": "preview_stop", "id": "abc" }
```

**Preview PCM:** binary WebSocket frame:

| Offset | Size | Field |
|---|---|---|
| 0 | 4 | magic `SRCK` (0x534R434B) |
| 4 | 4 | `previewId` hash (uint32) |
| 8 | 4 | `frameOffset` (uint32) |
| 12 | 4 | `frameCount` (uint32) |
| 16 | N×4 | float32 interleaved PCM |

Transport timeout: if no `transport` for **2 s**, app shows standalone.

---

## Installer strategy

| Platform | Format | Steps |
|---|---|---|
| **macOS** | `.pkg` or signed `.dmg` | Build AU + VST3 → copy to `/Library/Audio/Plug-Ins/` → `pkgbuild` + `productbuild`. **Apple Developer ID + notarization required** for Gatekeeper. |
| **Windows** | Inno Setup `.exe` | Build VST3 → `Program Files\Common Files\VST3` → registry optional. **Authenticode** cert recommended. |

The **desktop app installer** should offer to install the plugin bundle (or link to plugin
pkg). Plugin and app versions should carry the same protocol `v` field.

FL Studio scan paths:

- macOS VST3: `~/Library/Audio/Plug-Ins/VST3/`
- macOS AU: `~/Library/Audio/Plug-Ins/Components/`
- Windows VST3: `C:\Program Files\Common Files\VST3\`

After install: FL → Options → Manage plugins → rescan.

---

## Testing matrix

| Test | Tool | Pass criteria |
|---|---|---|
| Protocol parse | `npm run test:bridge` | hello + transport round-trip |
| Mock DAW | `node scripts/bridge-mock-plugin.js` | App shows Connected + BPM |
| Transport timeout | mock stops sending | App returns standalone ≤2 s |
| BPM change | mock ramps 120→140 | Tint + stretch invalidate |
| Plugin build | CMake + Xcode | VST3 validates in `auval`/FL scan |
| Audio RT safety | pluginval / FL stress | No xruns at 128–512 buffer |

**Cannot be fully automated in CI without a DAW host.** Pluginval + mock bridge cover ~70%;
FL manual sign-off is required for “flawless”.

---

## What we have today

| Piece | Status |
|---|---|
| Bridge protocol spec | ✅ This doc + `bridge/protocol.js` |
| Electron WS server | ✅ `bridge/server.js` |
| Renderer live BPM | ✅ IPC `bridge:state` |
| Preview PCM → plugin | ✅ App streams chunks; plugin ring buffer outputs on track |
| JUCE plugin binary | 🔶 Scaffold in `v2/bridge-plugin/` — needs local CMake build |
| Installers | 🔶 Script templates — needs signing certs |
| Beat-sync preview | 🔶 Transport available; scheduler TBD in renderer |

---

## Recommended build order

1. ✅ Phase 2a — transport bridge (this PR)
2. Phase 2b — beat-aligned preview scheduler in renderer
3. Phase 3a — plugin audio output from ring buffer
4. Phase 3b — installers + FL Studio manual QA
5. Phase 3c — license gate in plugin (deferred per `03-DECISIONS.md`)
