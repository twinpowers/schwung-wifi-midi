#!/usr/bin/env bash
# Build the WiFi MIDI module for Schwung on Ableton Move.
#
# The module is one page of settings plus the shared library, the daemon, the
# boot launcher and a native Signal Chain effect. Only the effect needs
# compiling, and it is cross-built for the Move in Docker, so this build needs
# Docker but nothing else.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

cd "$REPO_ROOT"

echo "=== Building WiFi MIDI module ==="

rm -rf dist/wifi-midi
mkdir -p dist/wifi-midi

echo "Packaging..."
cp src/module.json dist/wifi-midi/
cp src/ui.js dist/wifi-midi/
cp src/help.json dist/wifi-midi/
cp src/wifi_midi.mjs dist/wifi-midi/
cp src/rtp_midi_bridge.py dist/wifi-midi/
cp src/mdns_advertise.py dist/wifi-midi/
cp src/wifi_midi_start.py dist/wifi-midi/
cp src/standalone-hook.sh dist/wifi-midi/

# The chain effect ships inside this package; install() copies it into
# modules/midi_fx/ on the device, which is where the chain looks for a MIDI FX.
echo "Building the Signal Chain effect..."
./src/native/wifi-midi/build.sh
mkdir -p dist/wifi-midi/midi_fx/wifi-midi
cp src/native/wifi-midi/dist/dsp.so dist/wifi-midi/midi_fx/wifi-midi/
cp src/native/wifi-midi/module.json dist/wifi-midi/midi_fx/wifi-midi/
cp src/native/wifi-midi/help.json dist/wifi-midi/midi_fx/wifi-midi/

# Create tarball for release
cd dist
tar -czvf wifi-midi-module.tar.gz wifi-midi/
cd ..

echo ""
echo "=== Build Complete ==="
echo "Output: dist/wifi-midi/"
echo "Tarball: dist/wifi-midi-module.tar.gz"
echo ""
echo "To install on Move:"
echo "  ./scripts/install.sh"
