#!/bin/bash
# Build Stem Rack macOS beta installer (.pkg) — app + Connect VST3 + beta library pack.
# Run on a Mac with Xcode Command Line Tools. Testers need zero dev tools.
#
# Usage (from v2/):
#   npm run dist:mac
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$ROOT/distribution/macos"
OUT="$DIST/output"
SEND="$DIST/send-to-testers"
STAGE="$OUT/stage"
SCRIPTS="$DIST/scripts"
RES="$DIST/resources"
PKG_ID="com.stemrack.app"
VERSION="$(node -p "require('$ROOT/package.json').version")"

log() { printf '\n[dist] %s\n' "$*"; }
die() { printf '\n[dist] ERROR: %s\n' "$*" >&2; exit 1; }

[[ "$(uname)" == "Darwin" ]] || die "macOS build machine required"

command -v node >/dev/null || die "Node.js 20+ required"
command -v npm >/dev/null || die "npm required"
command -v cmake >/dev/null || die "Xcode Command Line Tools required (cmake missing)"

cd "$ROOT"

log "Installing dependencies…"
npm ci

log "Building native engine + SQLite…"
npm run setup

log "Building Stem Rack Connect VST3 (Release)…"
VST3_SRC="$ROOT/bridge-plugin/build/StemRackConnect_artefacts/Release/VST3/Stem Rack Connect.vst3"
if [[ ! -d "$VST3_SRC" ]]; then
  cmake -S "$ROOT/bridge-plugin" -B "$ROOT/bridge-plugin/build" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$ROOT/bridge-plugin/build" --config Release --target StemRackConnect_VST3 -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
fi
[[ -d "$VST3_SRC" ]] || die "VST3 build failed — missing $VST3_SRC"

log "Cleaning stale installers from tree (prevents recursive multi-GB bundles)…"
rm -f "$SEND"/StemRack-*.pkg
find "$DIST" -maxdepth 1 \( -name '*.zip' -o -name '*.pkg' \) -delete 2>/dev/null || true
find "$OUT" -maxdepth 1 -name 'StemRack-*.pkg' -delete 2>/dev/null || true

log "Preparing beta library pack…"
mkdir -p "$RES"
if [[ -f "$RES/Beta.stemrack" ]]; then
  log "Using existing $RES/Beta.stemrack"
elif npx env ELECTRON_RUN_AS_NODE=1 electron scripts/export-beta-pack.js 2>/dev/null; then
  log "Exported beta pack from local library"
else
  log "WARNING: No Beta.stemrack — installer will ship without bundled sounds."
  log "  Populate your library, run: npm run export:beta-pack, then rebuild."
fi

log "Packaging Electron app…"
npx electron-builder --mac dir --config electron-builder.config.js

APP_SRC=""
for candidate in "$OUT/mac-arm64/Stem Rack.app" "$OUT/mac/Stem Rack.app" "$OUT/mac-x64/Stem Rack.app"; do
  if [[ -d "$candidate" ]]; then APP_SRC="$candidate"; break; fi
done
[[ -n "$APP_SRC" ]] || die "electron-builder did not produce Stem Rack.app in $OUT"

log "Staging installer payload…"
rm -rf "$STAGE"
mkdir -p "$STAGE/Applications/installer"
cp -R "$APP_SRC" "$STAGE/Applications/Stem Rack.app"
cp "$DIST/uninstall.command" "$STAGE/Applications/Uninstall Stem Rack.command"
cp "$SCRIPTS/plugin-lib.sh" "$STAGE/Applications/installer/plugin-lib.sh"
chmod +x "$STAGE/Applications/Uninstall Stem Rack.command"

chmod +x "$SCRIPTS/preinstall" "$SCRIPTS/postinstall"
# pkgbuild bundles every file in --scripts (postinstall sources plugin-lib.sh from same dir).

PKG_ROOT="$OUT/StemRack-${VERSION}-macOS.pkg"
log "Building installer package → $PKG_ROOT"
pkgbuild \
  --root "$STAGE" \
  --install-location "/" \
  --scripts "$SCRIPTS" \
  --identifier "$PKG_ID" \
  --version "$VERSION" \
  "$PKG_ROOT"

rm -rf "$STAGE"

mkdir -p "$SEND"
rm -f "$SEND"/StemRack-*.pkg
cp -f "$PKG_ROOT" "$SEND/"
cp -f "$DIST/send-to-testers/INSTALL.txt" "$SEND/INSTALL.txt" 2>/dev/null || true

MANIFEST="$SEND/update-manifest.json"
node -e "
const fs=require('fs');
const v=process.argv[1];
const out=process.argv[2];
const pkgName='StemRack-'+v+'-macOS.pkg';
fs.writeFileSync(out, JSON.stringify({
  version: v,
  installerUrl: 'REPLACE_WITH_PUBLIC_URL_TO_'+pkgName,
  pkgUrl: 'REPLACE_WITH_PUBLIC_URL_TO_'+pkgName,
  notes: 'Stem Cutter MP3 intro fix, weave stretch fix, weave waveforms. Set installerUrl to the hosted .pkg link, upload this file, then point update-channel.json manifestUrl here.'
}, null, 2));
" "$VERSION" "$MANIFEST"

log "Done."
log "  Installer: $PKG_ROOT"
log "  Tester folder: $SEND/"
log "  Update manifest: $MANIFEST"
log "  For in-app updates: edit update-channel.json + manifest pkgUrl, upload both, rebuild."
log "  Give testers: double-click the .pkg, then open Stem Rack from Applications."
log "  FL Studio: load Stem Rack Connect VST3, rescan if needed."
log ""
log "Code signing: unsigned builds show Gatekeeper warnings."
log "  For wider beta, sign + notarize with Apple Developer ID (see README)."
