# Shared WiFi MIDI session, started from a standalone host's launcher.
#
# This block is identical in every tree's launch-standalone.sh, because the
# launcher is shared: stock runs it to start dAVEBOx, dAVEBOx runs its own copy.
# So the tree the session belongs to is READ FROM THE BINARY BEING LAUNCHED -
# $1 is that binary's path - rather than baked in from whichever script was
# patched. A binary under neither tree (a plain standalone module) belongs to
# the tree the daemon lives in, which is the default.
#
# The launcher reads the switch of that tree, does nothing when WiFi MIDI is
# off, and only starts a daemon when none answers.
WIFI_MIDI_BIN="${1:-}"
case "$WIFI_MIDI_BIN" in
    /data/UserData/daveboxSA/*) WIFI_MIDI_ROOT="/data/UserData/daveboxSA" ;;
    *)                          WIFI_MIDI_ROOT="/data/UserData/schwung" ;;
esac
WIFI_MIDI_START="/data/UserData/schwung/shared/wifi_midi/start.py"
if [ -f "$WIFI_MIDI_START" ]; then
    WIFI_MIDI_ROOT="$WIFI_MIDI_ROOT" /usr/bin/python3 "$WIFI_MIDI_START" >>"/data/UserData/schwung/wifi_midi-launch.log" 2>&1 &
fi
