#!/bin/bash
# Uninstall Stem Rack Connect — removes all AU/VST3 copies and clears macOS AU caches.
#
# Usage:
#   ./uninstall.sh
#
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=plugin-common.sh
source "$ROOT/installer/macos/plugin-common.sh"

stemrack_log "=== Stem Rack Connect uninstaller ==="
stemrack_remove_all_plugins
stemrack_log ""
stemrack_log "All Stem Rack Connect / Bridge plugins removed."
stemrack_log "If a DAW still lists an old AU, quit the DAW, run this script again, then reopen and rescan."
