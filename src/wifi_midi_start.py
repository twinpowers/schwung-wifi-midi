#!/usr/bin/env python3
"""Start the shared WiFi MIDI session at boot.

WiFi MIDI belongs to the Move, not to whichever module happens to be open: a
peer that has picked "Ableton-Move" should keep its connection when no module
is loaded at all. So the session is started once at boot, from Schwung's entry
script, and modules attach to it as clients (see wifi_midi.mjs).

Nothing is started when:

* the daemon has not been published yet (no module installed it), or
* WiFi MIDI is switched off in Schwung's Config page (or, when that page has
  never set the switch, in wifi_midi.json).

In both cases a heartbeat left behind by a reboot or a crash is removed, so
the module does not read a session that is not there.

Running it again while a session is up is harmless: the bridge's --client mode
probes the socket first and only starts a daemon when none answers.
"""

import json
import os
import subprocess
import sys

SCHWUNG = '/data/UserData/schwung'
BRIDGE = os.path.join(SCHWUNG, 'shared', 'wifi_midi', 'rtp_midi_bridge.py')
SETTINGS = os.path.join(SCHWUNG, 'shadow_config.json')
CONFIG = os.path.join(SCHWUNG, 'config', 'wifi_midi.json')
SOCKET = '/tmp/schwung-wifi-midi.sock'
STATUS = os.path.join(SCHWUNG, 'config', 'wifi_midi_status.json')
LISTEN_PORT = 5006
DEFAULT_PORT = 5004
DEFAULT_NAME = 'Ableton-Move'


def load(path):
    """The file as a dict, or {} when it is missing or not readable."""
    try:
        with open(path) as handle:
            value = json.load(handle)
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def session():
    """(host, port, name) from the two config files, or None when off."""
    settings = load(SETTINGS)
    config = load(CONFIG)

    enabled = settings.get('wifi_midi_enabled')
    if enabled is None:
        enabled = bool(config.get('enabled'))
    if not enabled:
        return None

    port = settings.get('wifi_midi_port') or config.get('port') or DEFAULT_PORT
    try:
        port = int(port)
    except (TypeError, ValueError):
        port = DEFAULT_PORT

    host = config.get('host') or '-'
    name = str(config.get('name') or DEFAULT_NAME).replace(' ', '-')[:63]
    return host, port, name or DEFAULT_NAME


def running_bridge(pid):
    """Whether pid is this bridge, judging by its command line.

    A pid alone proves nothing: after a reboot the number a stale heartbeat
    names usually belongs to something else entirely.
    """
    try:
        with open('/proc/%d/cmdline' % int(pid), 'rb') as handle:
            return b'rtp_midi_bridge.py' in handle.read()
    except (OSError, TypeError, ValueError):
        return False


def clear_stale_status():
    """Drop a heartbeat left behind by a reboot or a crash.

    Nothing is going to overwrite it: with the switch off no daemon starts, so
    the module would keep reading a heartbeat that says a session is open when
    none exists. Only a live bridge keeps its file.
    """
    status = load(STATUS)
    if status.get('pid') and running_bridge(status['pid']):
        return
    try:
        os.unlink(STATUS)
    except OSError:
        pass


def main():
    if not os.path.exists(BRIDGE):
        clear_stale_status()
        return 0  # no module has published the daemon yet
    wanted = session()
    if wanted is None:
        clear_stale_status()
        return 0
    host, port, name = wanted
    command = [sys.executable, BRIDGE, '--client', SOCKET,
               '--serve', host, str(port), name, str(LISTEN_PORT)]
    try:
        # --client exits as soon as its stdin closes; the daemon it starts (or
        # finds) is detached and keeps the session after that.
        subprocess.run(command, stdin=subprocess.DEVNULL, timeout=20)
    except (OSError, subprocess.SubprocessError) as error:
        print('wifi midi: cannot start the session: %s' % error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
