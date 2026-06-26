#!/bin/bash
# Install Stem Rack Connect VST3 — removes legacy AU/VST3 copies, clears AU cache, installs fresh build.
#
# Usage:
#   ./install.sh              build + install to user + discovered VST3 folders
#   ./install.sh --no-build   install existing Release build only
#   ./install.sh --system     also install to /Library/Audio/Plug-Ins/VST3 (sudo)
#
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=plugin-common.sh
source "$ROOT/installer/macos/plugin-common.sh"

DO_BUILD=1
DO_SYSTEM=0
for arg in "$@"; do
  case "$arg" in
    --no-build) DO_BUILD=0 ;;
    --system)   DO_SYSTEM=1 ;;
    -h|--help)
      stemrack_log "Usage: $0 [--no-build] [--system]"
      exit 0
      ;;
    *) stemrack_log "Unknown option: $arg"; exit 1 ;;
  esac
done

stemrack_log "=== Stem Rack Connect installer (VST3 only) ==="
stemrack_remove_all_plugins

if [[ $DO_BUILD -eq 1 ]]; then
  stemrack_build_vst3
else
  if [[ ! -d "$STEMRACK_VST3_SRC" ]]; then
    stemrack_log "No build found. Run without --no-build first."
    exit 1
  fi
fi

stemrack_install_vst3 0
if [[ $DO_SYSTEM -eq 1 ]]; then
  stemrack_install_vst3 1
fi

ver="$(stemrack_read_installed_version)"
stemrack_log ""
stemrack_log "Done."
stemrack_log "  Plugin UI should show: Connect v${ver:-0.2.0} · VST3"
stemrack_log "  Primary path: $HOME/Library/Audio/Plug-Ins/VST3/$PLUGIN_VST3_NAME"
stemrack_log ""
stemrack_log "Next: FL Studio → Options → Manage plugins → Find more plugins / refresh list."
stemrack_log "      (AU is no longer shipped — rescan clears old AU ghosts after cache purge.)"
