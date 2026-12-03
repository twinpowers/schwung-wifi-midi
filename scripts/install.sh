#!/bin/bash
# Install the WiFi MIDI module on the Move
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

cd "$REPO_ROOT"

if [ ! -d dist/wifi-midi ]; then
    echo "Error: dist/wifi-midi not found. Run ./scripts/build.sh first."
    exit 1
fi

echo "=== Installing WiFi MIDI ==="

# A tools module, so it lives under modules/tools/ - the same place the module
# store puts it, and the path ui.js publishes from.
echo "Copying module to Move..."
ssh ableton@move.local "mkdir -p /data/UserData/schwung/modules/tools/wifi-midi"
scp -r dist/wifi-midi/* ableton@move.local:/data/UserData/schwung/modules/tools/wifi-midi/

# Set permissions so the module store can update later
echo "Setting permissions..."
ssh ableton@move.local "chmod -R a+rw /data/UserData/schwung/modules/tools/wifi-midi"

echo ""
echo "=== Install Complete ==="
echo "Module installed to: /data/UserData/schwung/modules/tools/wifi-midi/"
echo ""
echo "Open WiFi MIDI once from the Tools menu to publish the daemon, the chain"
echo "effect and the boot hook, then restart Schwung."
