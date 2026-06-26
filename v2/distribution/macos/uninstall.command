#!/bin/bash
# Uninstall Stem Rack + Connect VST3. Double-click from Applications after install.
set -euo pipefail

osascript -e 'tell application "Stem Rack" to quit' 2>/dev/null || true
sleep 0.4

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=installer/plugin-lib.sh
source "$HERE/installer/plugin-lib.sh"

HOME_DIR="${HOME:-$(eval echo ~$(whoami))}"
stemrack_log "=== Uninstall Stem Rack ==="
stemrack_remove_all_connect_plugins "$HOME_DIR"
rm -rf "/Applications/Stem Rack.app"
rm -f "$HERE/Uninstall Stem Rack.command"

BUTTON="$(osascript -e 'button returned of (display dialog "Delete your Stem Rack library too? (sounds, database, settings)" buttons {"Keep Library", "Delete Library"} default button "Keep Library" with title "Stem Rack Uninstall")' 2>/dev/null || echo "Keep Library")"
if [[ "$BUTTON" == "Delete Library" ]]; then
  rm -rf "$HOME_DIR/Library/Application Support/Stem Rack"
  stemrack_log "Library data removed."
fi

stemrack_log "Done. Restart your DAW and rescan plugins."
osascript -e 'display alert "Stem Rack uninstalled" message "Connect VST3 removed. Restart your DAW and rescan plugins."' 2>/dev/null || true
