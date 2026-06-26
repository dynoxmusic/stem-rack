# Stem Rack — Windows beta installer

Single-file installer for testers (Splice-style: **desktop app + Connect VST3 + beta library**).  
Testers double-click the `.exe` — no Visual Studio, Node, or CMake required.

> **Build on a Windows PC.** The macOS build machine cannot produce Windows native modules (Rubber Band, SQLite, VST3). Use a Windows 10/11 x64 machine or VM.

## What you build (on your Windows PC)

### Prerequisites

1. **Node.js 20+** — https://nodejs.org/
2. **Visual Studio 2022 Build Tools** — install with **Desktop development with C++**
3. **CMake** — usually included with VS; or install from https://cmake.org/
4. **Git** — for Rubber Band fetch (optional; tarball fallback exists)

From `v2\` in PowerShell:

```powershell
# 1. Make sure your library has the beta sounds you want to ship
npm start   # use the app normally

# 2. Export your library into the installer bundle
npm run export:beta-pack

# 3. Build the full installer (15–40 min first time)
npm run dist:win
```

Output:

```text
v2\distribution\windows\output\StemRack-<version>-Windows-x64.exe
v2\distribution\windows\send-to-testers\     ← zip this folder for testers
```

Send testers **the `send-to-testers` folder** (or just the `.exe` + `INSTALL.txt`).

### Sharing the beta pack with macOS builds

If you already exported `Beta.stemrack` on Mac, it lives at  
`distribution/macos/resources/Beta.stemrack`. The Windows build script copies it automatically if the Windows `resources` folder is empty.

### In-app updates (optional)

1. Copy `update-channel.example.json` → `update-channel.json`
2. Host two files with **direct download links**:
   - `StemRack-<version>-Windows-x64.exe`
   - `update-manifest.json` (generated in `send-to-testers/` after each build)
3. Edit `update-manifest.json` → set `installerUrl` to the hosted `.exe` link
4. Edit `update-channel.json` → set `manifestUrl` to the hosted manifest link
5. Rebuild (`npm run dist:win`) so the app bundles your channel config

Testers use **User → Check for updates**. Download opens the installer in Downloads.

## What testers do

1. Double-click `StemRack-…-Windows-x64.exe` → follow prompts  
2. Open **Stem Rack** from Start menu  
3. First launch imports the **Beta Library** pack automatically  
4. Open **FL Studio** → rescan plugins → load **Stem Rack Connect** (VST3)  
5. In Stem Rack, enable playlist sync when Connect shows connected  

**Uninstall:** Windows Settings → Apps → Stem Rack (removes app + VST3 copies)

## What the installer does

| Step | Action |
|------|--------|
| NSIS install | Copies Stem Rack to `%LOCALAPPDATA%\Programs\stemrack\` (or chosen folder) |
| First app launch | Copies **Stem Rack Connect.vst3** to user + FL VST3 folders |
| First app launch | Imports bundled `Beta.stemrack` if library is empty |
| Uninstall | Runs `uninstall-plugin.bat` to remove VST3 copies |

Bundled inside the app:

- `Beta.stemrack` — your exported library  
- `Stem Rack Connect.vst3` — prebuilt plugin  
- Rubber Band + SQLite + ffmpeg — prebuilt for Windows x64  

## Folder layout

```text
distribution/windows/
  build.ps1             ← master build script (npm run dist:win)
  build.bat             ← same, for cmd.exe
  electron-builder.config.js
  send-to-testers/      ← .exe + INSTALL.txt — zip and send
  uninstall-plugin.bat  ← bundled; NSIS uninstall runs this
  README.md             ← this file
  resources/
    Beta.stemrack       ← generated or copied from macOS export
  build-resources/
    installer.nsh       ← NSIS hooks (quit app, remove VST3 on uninstall)
  output/               ← build artifacts (gitignored in practice)
```

## Troubleshooting (build machine)

| Problem | Fix |
|---------|-----|
| `cmake` not found | Install VS 2022 Build Tools with C++ workload |
| `node-gyp` / Rubber Band fails | Open **x64 Native Tools Command Prompt for VS 2022**, run build from there |
| `No Beta.stemrack` | Run `npm run export:beta-pack` after using the app |
| VST3 missing at pack time | Ensure `bridge-plugin\build\...\Stem Rack Connect.vst3` exists |
| SmartScreen on tester PC | Expected for unsigned beta — **More info → Run anyway** |

## Clean-machine test (before sending)

1. Windows VM or spare user account with **no** dev tools  
2. Install only the `.exe`  
3. Launch app → confirm beta library imports  
4. FL → Connect loads → playlist sync works  
5. Uninstall from Settings → app + VST3 gone  

## Code signing (optional)

For wider beta, sign the `.exe` with an Authenticode certificate. Unsigned builds are fine for trusted testers who know how to bypass SmartScreen.
