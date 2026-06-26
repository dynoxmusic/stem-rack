#!/bin/bash
# Production pkg skeleton — requires Developer ID Application cert + notarization.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="$ROOT/build/StemRackConnect_artefacts/Release"
PKG_ROOT="$(mktemp -d)"
trap 'rm -rf "$PKG_ROOT"' EXIT

mkdir -p "$PKG_ROOT/Library/Audio/Plug-Ins/VST3"
mkdir -p "$PKG_ROOT/Library/Audio/Plug-Ins/Components"
cp -R "$BUILD/VST3/Stem Rack Connect.vst3" "$PKG_ROOT/Library/Audio/Plug-Ins/VST3/"
cp -R "$BUILD/AU/Stem Rack Connect.component" "$PKG_ROOT/Library/Audio/Plug-Ins/Components/"

pkgbuild --root "$PKG_ROOT" \
  --identifier com.stemrack.connect.plugins \
  --version 0.1.0 \
  --install-location / \
  "$ROOT/build/StemRackConnect-unsigned.pkg"

echo "Created $ROOT/build/StemRackConnect-unsigned.pkg"
echo "Sign with: productsign --sign 'Developer ID Installer: …' …"
echo "Notarize with: xcrun notarytool submit …"
