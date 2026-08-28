#!/bin/bash

PLUGIN_ID="org.kde.plasma.agentusage"
INSTALL_DIR="$HOME/.local/share/plasma/plasmoids/$PLUGIN_ID"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "Installing Agent Usage widget..."

mkdir -p "$INSTALL_DIR"
cp -r "$SCRIPT_DIR/contents" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/metadata.json" "$INSTALL_DIR/"

echo "Installed to $INSTALL_DIR"
echo ""
echo "Restart Plasma to apply changes:"
# plasmashell runs under systemd --user with --no-respawn, so `kquitapp6
# plasmashell` fails with "could not be found using service org.kde.plasmashell"
# and nothing comes back. Restart the unit instead.
echo "  systemctl --user restart plasma-plasmashell.service"
