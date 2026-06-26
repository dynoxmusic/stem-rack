#!/usr/bin/env bash
# Vendor the official Rubber Band Library source (GPL during development; you buy the
# £590 Standard commercial licence before distributing — that licence supersedes the GPL).
#
# We pin v4.0.0 and use the repo's single-file build (single/RubberBandSingle.cpp), which
# compiles the whole library with its built-in FFT + resampler, so there are NO external
# audio dependencies to install.
set -euo pipefail

VERSION="v4.0.0"
DEST="$(cd "$(dirname "$0")/.." && pwd)/native/rubberband/vendor/rubberband"

if [ -f "$DEST/single/RubberBandSingle.cpp" ]; then
  echo "[fetch] Rubber Band already present at $DEST"
  exit 0
fi

mkdir -p "$DEST"
echo "[fetch] Cloning Rubber Band $VERSION (official mirror) ..."

if command -v git >/dev/null 2>&1; then
  git clone --depth 1 --branch "$VERSION" https://github.com/breakfastquay/rubberband.git "$DEST"
else
  echo "[fetch] git not found; falling back to tarball download"
  TARBALL="https://github.com/breakfastquay/rubberband/archive/refs/tags/${VERSION}.tar.gz"
  curl -L "$TARBALL" -o /tmp/rubberband.tgz
  tar -xzf /tmp/rubberband.tgz -C "$(dirname "$DEST")"
  mv "$(dirname "$DEST")/rubberband-${VERSION#v}" "$DEST"
fi

if [ ! -f "$DEST/single/RubberBandSingle.cpp" ]; then
  echo "[fetch] WARNING: single/RubberBandSingle.cpp not found."
  echo "        If the single-file build is unavailable in this tag, build per the"
  echo "        Rubber Band docs and point binding.gyp at src/*.cpp instead."
  exit 1
fi

echo "[fetch] Done. Source at: $DEST"
echo "[fetch] Next: npm run build:native"
