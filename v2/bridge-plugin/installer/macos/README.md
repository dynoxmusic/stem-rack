# Stem Rack Connect — macOS VST3 installer

VST3 only (no AU). Version **0.2.0** is shown in the plugin UI as `Connect v0.2.0 · VST3`.

## Install

```bash
cd v2/bridge-plugin/installer/macos
./install.sh
```

Options:

- `--no-build` — install the existing Release build without recompiling
- `--system` — also copy to `/Library/Audio/Plug-Ins/VST3` (requires sudo)

The installer will:

1. Remove all legacy **AU** and **VST3** copies (including old “Stem Rack Bridge” names)
2. Clear macOS **Audio Unit caches** (fixes ghost AU entries in plugin managers)
3. Build and install `Stem Rack Connect.vst3` to:
   - `~/Library/Audio/Plug-Ins/VST3/` (standard — FL Studio, most DAWs)
   - Any extra `VST3` folders under `~/Library/Application Support/Image-Line/` (FL custom paths)

Then in FL Studio: **Options → Manage plugins → Find more plugins / refresh**.

## Uninstall

```bash
./uninstall.sh
```

Removes every Stem Rack / Bridge `.vst3` and `.component` under your plugin folders, purges AU caches, and kills the Audio Unit registrar so DAWs stop listing deleted AUs after a rescan.

## Verify version

Open the plugin in your DAW — bottom of the window shows `Connect v0.2.0 · VST3`.

Or from Terminal:

```bash
/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' \
  ~/Library/Audio/Plug-Ins/VST3/Stem\ Rack\ Connect.vst3/Contents/Info.plist
```
