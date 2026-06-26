#!/bin/bash
# Shared VST3 install helpers for Stem Rack macOS PKG postinstall / uninstall.

PLUGIN_VST3_NAME="Stem Rack Connect.vst3"
LEGACY_VST3=(
  "Stem Rack Bridge.vst3"
  "StemRack Connect.vst3"
  "StemRack Bridge.vst3"
)
LEGACY_AU=(
  "Stem Rack Connect.component"
  "Stem Rack Bridge.component"
  "StemRack Connect.component"
  "StemRack Bridge.component"
)

stemrack_console_user() {
  local u
  u="$(stat -f%Su /dev/console 2>/dev/null || true)"
  if [[ -z "$u" || "$u" == "root" || "$u" == "loginwindow" ]]; then
    u="${SUDO_USER:-${USER:-}}"
  fi
  printf '%s' "$u"
}

stemrack_user_home() {
  local u="$1"
  [[ -n "$u" ]] || return 1
  if [[ -d "/Users/$u" ]]; then
    printf '/Users/%s' "$u"
    return 0
  fi
  local home=""
  home="$(dscl . -read "/Users/$u" NFSHomeDirectory 2>/dev/null | awk '{print $2}')" || true
  if [[ -n "$home" && -d "$home" ]]; then
    printf '%s' "$home"
    return 0
  fi
  return 1
}

stemrack_log() { printf '%s\n' "$*"; }

stemrack_discover_fl_vst3_dirs() {
  local home="$1"
  local fl_root="$home/Library/Application Support/Image-Line"
  [[ -d "$fl_root" ]] || return 0
  find "$fl_root" -type d -name 'VST3' 2>/dev/null || true
}

stemrack_install_dirs_for_user() {
  local home="$1"
  local seen="" dir
  for dir in "$home/Library/Audio/Plug-Ins/VST3"; do
    [[ -z "$dir" ]] && continue
    [[ " $seen " == *" $dir "* ]] && continue
    seen="$seen $dir"
    printf '%s\n' "$dir"
  done
  while IFS= read -r dir; do
    [[ -z "$dir" ]] && continue
    [[ " $seen " == *" $dir "* ]] && continue
    seen="$seen $dir"
    printf '%s\n' "$dir"
  done < <(stemrack_discover_fl_vst3_dirs "$home")
}

stemrack_remove_named_in_dir() {
  local dir="$1"
  shift
  local name
  [[ -d "$dir" ]] || return 0
  for name in "$@"; do
    local path="$dir/$name"
    if [[ -e "$path" ]]; then
      rm -rf "$path" || stemrack_log "  could not remove: $path"
      stemrack_log "  removed: $path"
    fi
  done
}

stemrack_remove_all_connect_plugins() {
  local home="$1"
  local dir
  stemrack_log "Removing Stem Rack Connect / legacy Bridge plugins…"
  while IFS= read -r dir; do
    stemrack_remove_named_in_dir "$dir" "${LEGACY_AU[@]}" "$PLUGIN_VST3_NAME" "${LEGACY_VST3[@]}"
  done < <(
    printf '%s\n' \
      "$home/Library/Audio/Plug-Ins/Components" \
      "/Library/Audio/Plug-Ins/Components" \
      "$home/Library/Audio/Plug-Ins/VST3" \
      "/Library/Audio/Plug-Ins/VST3"
    stemrack_discover_fl_vst3_dirs "$home"
  )
  killall -9 audiounitsd AudioComponentRegistrar 2>/dev/null || true
}

stemrack_install_connect_from_app() {
  local app_path="$1"
  local home="$2"
  local owner="$3"
  local src="$app_path/Contents/Resources/Stem Rack Connect.vst3"
  local dir dst ok=0 n=0

  if [[ ! -d "$src" ]]; then
    stemrack_log "ERROR: Bundled plugin missing at $src"
    return 1
  fi

  stemrack_remove_all_connect_plugins "$home" || true
  stemrack_log "Installing $PLUGIN_VST3_NAME for user $(basename "$home")…"
  while IFS= read -r dir; do
    [[ -z "$dir" ]] && continue
    n=$((n + 1))
    dst="$dir/$PLUGIN_VST3_NAME"
    if ! mkdir -p "$dir" 2>/dev/null; then
      stemrack_log "  skip (mkdir failed): $dir"
      continue
    fi
    rm -rf "$dst" 2>/dev/null || true
    if cp -R "$src" "$dst" 2>/dev/null; then
      chown -R "$owner" "$dst" 2>/dev/null || true
      stemrack_log "  installed: $dst"
      ok=1
    else
      stemrack_log "  skip (copy failed): $dst"
    fi
  done < <(stemrack_install_dirs_for_user "$home")

  [[ "$n" -gt 0 && "$ok" -eq 1 ]]
}
