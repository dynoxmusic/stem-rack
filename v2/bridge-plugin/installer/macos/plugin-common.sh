#!/bin/bash
# Shared helpers for Stem Rack Connect plugin install / uninstall (macOS, VST3-only).
set -euo pipefail

PLUGIN_VST3_NAME="Stem Rack Connect.vst3"

# Legacy names from earlier builds — always remove.
LEGACY_VST3_NAMES=(
  "Stem Rack Bridge.vst3"
  "StemRack Connect.vst3"
  "StemRack Bridge.vst3"
)
LEGACY_AU_NAMES=(
  "Stem Rack Connect.component"
  "Stem Rack Bridge.component"
  "StemRack Connect.component"
  "StemRack Bridge.component"
)

STEMRACK_PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STEMRACK_BUILD_DIR="$STEMRACK_PLUGIN_ROOT/build"
STEMRACK_VST3_SRC="$STEMRACK_BUILD_DIR/StemRackConnect_artefacts/Release/VST3/$PLUGIN_VST3_NAME"

stemrack_log() { printf '%s\n' "$*"; }

stemrack_is_stemrack_plugin() {
  local base lower
  base="$(basename "$1")"
  lower="$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')"
  [[ "$lower" == *stem*rack* ]]
}

stemrack_standard_vst3_dirs() {
  printf '%s\n' \
    "$HOME/Library/Audio/Plug-Ins/VST3" \
    "/Library/Audio/Plug-Ins/VST3"
}

stemrack_standard_au_dirs() {
  printf '%s\n' \
    "$HOME/Library/Audio/Plug-Ins/Components" \
    "/Library/Audio/Plug-Ins/Components"
}

# FL Studio: scan Image-Line tree for extra VST3 folders the user may have configured.
stemrack_discover_extra_vst3_dirs() {
  local fl_root="$HOME/Library/Application Support/Image-Line"
  [[ -d "$fl_root" ]] || return 0
  find "$fl_root" -type d -name 'VST3' 2>/dev/null || true
}

stemrack_all_vst3_dirs() {
  local seen=() dir
  for dir in $(stemrack_standard_vst3_dirs) $(stemrack_discover_extra_vst3_dirs); do
    [[ -z "$dir" ]] && continue
    local dup=0
    for s in "${seen[@]:-}"; do [[ "$s" == "$dir" ]] && dup=1 && break; done
    [[ $dup -eq 1 ]] && continue
    seen+=("$dir")
    printf '%s\n' "$dir"
  done
}

stemrack_remove_path() {
  local path="$1"
  [[ -e "$path" ]] || return 1
  if [[ ! -w "$(dirname "$path")" ]]; then
    stemrack_log "  (needs sudo) $path"
    sudo rm -rf "$path"
  else
    rm -rf "$path"
  fi
  stemrack_log "  removed: $path"
  return 0
}

stemrack_remove_named_in_dir() {
  local dir="$1"
  shift
  local names=("$@")
  [[ -d "$dir" ]] || return 0
  local name path
  for name in "${names[@]}"; do
    path="$dir/$name"
    stemrack_remove_path "$path" || true
  done
}

stemrack_sweep_stemrack_plugins() {
  local root path
  for root in "$HOME/Library/Audio/Plug-Ins" "/Library/Audio/Plug-Ins"; do
    [[ -d "$root" ]] || continue
    while IFS= read -r path; do
      stemrack_is_stemrack_plugin "$path" || continue
      stemrack_remove_path "$path" || true
    done < <(find "$root" \( -iname '*.vst3' -o -iname '*.component' \) 2>/dev/null)
  done
  rm -rf "$STEMRACK_PLUGIN_ROOT/build/StemRackConnect_artefacts/Release/AU" 2>/dev/null || true
}

stemrack_purge_au_caches() {
  stemrack_log "Clearing macOS Audio Unit caches (fixes ghost AU entries)…"
  killall -9 audiounitsd AudioComponentRegistrar 2>/dev/null || true
  local cache
  for cache in \
    "$HOME/Library/Caches/AudioUnitCache" \
    "$HOME/Library/Caches/com.apple.audiounits.cache" \
    "$HOME/Library/Caches/com.apple.audio.infohelper" \
    "$HOME/Library/Preferences/com.apple.audio.Info.plist"; do
    if [[ -e "$cache" ]]; then
      rm -rf "$cache"
      stemrack_log "  cleared: $cache"
    fi
  done
}

stemrack_remove_all_plugins() {
  stemrack_log "Removing Stem Rack Connect / Bridge (AU + VST3)…"
  local dir
  for dir in $(stemrack_standard_au_dirs); do
    stemrack_remove_named_in_dir "$dir" "${LEGACY_AU_NAMES[@]}"
  done
  for dir in $(stemrack_all_vst3_dirs); do
    stemrack_remove_named_in_dir "$dir" "$PLUGIN_VST3_NAME" "${LEGACY_VST3_NAMES[@]}"
  done
  stemrack_sweep_stemrack_plugins
  stemrack_purge_au_caches
}

stemrack_build_vst3() {
  stemrack_log "Building Stem Rack Connect VST3 (Release)…"
  if [[ -f "$STEMRACK_BUILD_DIR/CMakeCache.txt" ]]; then
    local cached
    cached="$(grep -m1 '^CMAKE_HOME_DIRECTORY:' "$STEMRACK_BUILD_DIR/CMakeCache.txt" 2>/dev/null | sed 's/.*=//' || true)"
    if [[ -n "$cached" && "$cached" != "$STEMRACK_PLUGIN_ROOT" ]]; then
      stemrack_log "  stale CMake cache (project moved) — wiping build/"
      rm -rf "$STEMRACK_BUILD_DIR"
    fi
  fi
  cmake -S "$STEMRACK_PLUGIN_ROOT" -B "$STEMRACK_BUILD_DIR" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$STEMRACK_BUILD_DIR" --config Release --target StemRackConnect_VST3 -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
  if [[ ! -d "$STEMRACK_VST3_SRC" ]]; then
    stemrack_log "ERROR: build output missing: $STEMRACK_VST3_SRC"
    exit 1
  fi
}

stemrack_install_vst3() {
  local include_system="${1:-0}"
  local dir dst
  stemrack_log "Installing ${PLUGIN_VST3_NAME}..."
  for dir in $(stemrack_all_vst3_dirs); do
    [[ -z "$dir" ]] && continue
    if [[ "$dir" == /Library/* && "$include_system" != "1" ]]; then
      continue
    fi
    if [[ "$dir" == /Library/* ]]; then
      sudo mkdir -p "$dir"
    else
      mkdir -p "$dir"
    fi
    dst="$dir/$PLUGIN_VST3_NAME"
    rm -rf "$dst"
    if [[ "$dir" == /Library/* ]]; then
      sudo cp -R "$STEMRACK_VST3_SRC" "$dst"
      stemrack_log "  installed (system): $dst"
    else
      cp -R "$STEMRACK_VST3_SRC" "$dst"
      stemrack_log "  installed: $dst"
    fi
  done
}

stemrack_read_installed_version() {
  local plist="$HOME/Library/Audio/Plug-Ins/VST3/$PLUGIN_VST3_NAME/Contents/Info.plist"
  if [[ -f "$plist" ]]; then
    /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$plist" 2>/dev/null \
      || /usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$plist" 2>/dev/null \
      || true
  fi
}
