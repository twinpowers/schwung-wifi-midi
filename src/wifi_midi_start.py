#!/usr/bin/env python3
"""Start the shared WiFi MIDI session at boot.

WiFi MIDI belongs to the Move, not to whichever module happens to be open: a
peer that has picked "Ableton-Move" should keep its connection when no module
is loaded at all. So the session is started once at boot, from Schwung's entry
script - or from the launcher of a standalone host (dAVEBOx SA), which never
runs that script - and modules attach to it as clients (see wifi_midi.mjs).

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
import shutil
import subprocess
import sys

# Where this module and its daemon live: every host reads them from here.
SCHWUNG = '/data/UserData/schwung'
# The host whose switch decides whether a session starts. A standalone host
# (dAVEBOx SA) runs its own tree and has its own Config page, and its launcher
# passes that root in; the stock boot gets the module's own tree.
ROOT = (os.environ.get('WIFI_MIDI_ROOT') or '').rstrip('/') or SCHWUNG
BRIDGE = os.path.join(SCHWUNG, 'shared', 'wifi_midi', 'rtp_midi_bridge.py')
SETTINGS = os.path.join(ROOT, 'shadow_config.json')
CONFIG = os.path.join(SCHWUNG, 'config', 'wifi_midi.json')
SOCKET = '/tmp/schwung-wifi-midi.sock'
# Every tree on the Move gets the heartbeat, so a stale one is cleared from all
# of them when the session is off.
HOST_ROOTS = (SCHWUNG, '/data/UserData/daveboxSA')
# The launcher hook, shared with the module side: one copy, inserted into every
# tree's launch-standalone.sh, reading the tree from the binary it launches.
HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'standalone-hook.sh')
LAUNCHER = 'launch-standalone.sh'
LAUNCH_ANCHOR = "setsid bash -c '"
HOOK_MARK = 'wifi_midi/start.py'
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


def status_paths():
    return [os.path.join(root, 'config', 'wifi_midi_status.json')
            for root in HOST_ROOTS if os.path.isdir(os.path.join(root, 'shared'))]


def clear_stale_status():
    """Drop a heartbeat left behind by a reboot or a crash, in every tree.

    Nothing is going to overwrite it: with the switch off no daemon starts, so
    the module would keep reading a heartbeat that says a session is open when
    none exists. Only a live bridge keeps its file.
    """
    for path in status_paths():
        status = load(path)
        if status.get('pid') and running_bridge(status['pid']):
            continue
        try:
            os.unlink(path)
        except OSError:
            pass


def ensure_launcher_hook(path):
    """Put the shared start hook into a tree's standalone launcher, once."""
    if not os.path.isfile(path) or not os.path.isfile(HOOK):
        return 'no launcher'
    try:
        with open(path) as handle:
            script = handle.read()
    except OSError:
        return 'unreadable'
    if HOOK_MARK in script:
        return 'present'
    anchor = script.rfind(LAUNCH_ANCHOR)
    if anchor < 0:
        return 'no anchor'
    try:
        with open(HOOK) as handle:
            block = handle.read()
    except OSError:
        return 'no hook file'
    try:
        if not os.path.exists(path + '.bak'):
            shutil.copyfile(path, path + '.bak')
    except OSError:
        pass  # the hook matters more than the backup
    try:
        with open(path, 'w') as handle:
            handle.write(script[:anchor] + block + '\n' + script[anchor:])
    except OSError:
        return 'write failed'
    return 'added'


def provision(state_root=SCHWUNG, host_root=ROOT):
    """Make this module visible, and its session started, in another tree.

    A store install always unpacks into the stock tree - the store's module
    directory is that one even when it runs inside a standalone host - while a
    host lists the module only if it is in its own modules/tools. So a host that
    is not ours gets a link to the module here, plus the launcher hook that
    starts the session for it. Both are what install() does; this runs at boot,
    when no module is loaded, so the module turns up in the other host without
    anyone opening it first, and a host update that replaces its launcher gets
    the hook back on the next boot.
    """
    if not state_root or not host_root or host_root == state_root:
        return []
    done = []
    module = os.path.join(state_root, 'modules', 'tools', 'wifi-midi')
    link = os.path.join(host_root, 'modules', 'tools', 'wifi-midi')
    if os.path.isdir(os.path.join(host_root, 'modules')) and not os.path.exists(link):
        try:
            os.symlink(module, link)
            done.append('listed')
        except OSError:
            done.append('link failed')
    done.append('launcher=' + ensure_launcher_hook(os.path.join(host_root, LAUNCHER)))
    return done


def main():
    if not os.path.exists(BRIDGE):
        clear_stale_status()
        return 0  # no module has published the daemon yet

    # Every other host on the Move: whoever is not running right now cannot do
    # this for itself, and no module has to be opened for it to happen.
    for tree in HOST_ROOTS:
        if tree == SCHWUNG or not os.path.isdir(os.path.join(tree, 'shared')):
            continue
        note = provision(SCHWUNG, tree)
        # Quiet on a settled install: this runs on every boot, and a line per
        # boot about nothing is how a log stops being read.
        if any(not item.endswith('present') for item in note):
            print('wifi midi: %s %s' % (tree, ' '.join(note)), file=sys.stderr)
    wanted = session()
    if wanted is None:
        clear_stale_status()
        return 0
    host, port, name = wanted
    command = [sys.executable, BRIDGE, '--client', SOCKET,
               '--serve', host, str(port), name, str(LISTEN_PORT)]
    try:
        # --client exits as soon as its stdin closes; the daemon it starts (or
        # finds) is detached and keeps the session after that. It inherits the
        # root, so its own switch poll looks at the page this host shows.
        subprocess.run(command, stdin=subprocess.DEVNULL, timeout=20,
                       env=dict(os.environ, WIFI_MIDI_ROOT=ROOT))
    except (OSError, subprocess.SubprocessError) as error:
        print('wifi midi: cannot start the session: %s' % error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
