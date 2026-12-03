#!/usr/bin/env python3
"""RTP-MIDI (AppleMIDI) bridge for Custom MIDI Control.

Two jobs, in one process so a peer never sees two sessions from the Move:

* Sender - invitations to a peer, so notes reach it without the peer doing
  anything. This is the original path and stays the default.
* Responder - accepts the session a peer starts, so hosts that list us over
  Bonjour ("Ableton-Move") can connect from their own network MIDI window.

Reads newline-terminated hex MIDI messages on stdin and sends each one to
whichever session is live.

    printf '902464\\n' | ./rtp_midi_bridge.py 192.168.1.20 5004
    ./rtp_midi_bridge.py - 5004 Ableton-Move 5006    # listen only

A peer's control port is 5004 on Apple devices; its MIDI data port is port+1.
Session setup is: invite on the control port, invite again on the data port,
then a clock sync exchange on the data port. As responder we answer those
instead, on the control port published in the SRV record (5006, data 5007).

The bridge outlives the module on purpose. shadow_ui does not ignore SIGPIPE,
and a host that is already connected should not lose its session because the UI
closed, crashed or reloaded - so a closed stdin only stops new notes, it does
not end the session. A module that starts again asks a new bridge to take over
from the old one (see claim_instance).

The bridge is also the shared session for the whole device. Run as a daemon it
keeps the session and the Bonjour listing (--advertise) and accepts notes from
any module over a Unix datagram socket (--socket), so switching modules no
longer drops the peer: the module that leaves only closes its client, and the
next one posts to the same socket. --client is that thin client, and the module
side of it lives in shared/wifi_midi.mjs.
"""

import fcntl
import json
import os
import random
import select
import signal
import socket
import struct
import subprocess
import sys
import time

SIGNATURE = 0xFFFF
VERSION = 2
CLOCK_RATE = 10000  # timestamp units per second: Apple uses 100 microseconds
SYNC_INTERVAL_S = 25.0  # spec requires a new sync exchange at least every 60s
INVITE_RETRY_S = 1.0
INVITE_MAX_TRIES = 12
# Apple's driver checks the connection quality during startup and silently
# drops MIDI until it has seen a few clock sync exchanges, so send several
# before trusting the link with notes.
WARMUP_ROUNDS = 6
WARMUP_SPACING_S = 0.4
# The initiator has to re-sync at least every 60s; a peer that goes quiet for
# longer than this has gone away.
SESSION_TIMEOUT_S = 45.0

# Set RTP_DEBUG=1 to trace session and packet activity on stderr. The module
# runs this with its output discarded, so this is for development only.
DEBUG = bool(os.environ.get('RTP_DEBUG'))


def trace(message):
    if DEBUG:
        print(f'[{time.monotonic():.2f}] {message}', file=sys.stderr, flush=True)


CMD_INVITATION = b'IN'
CMD_ACCEPTED = b'OK'
CMD_REJECTED = b'NO'
CMD_END = b'BY'
CMD_SYNC = b'CK'
CMD_FEEDBACK = b'RS'

# RTP-MIDI. The M (marker) bit must stay clear: RFC 6295 says to set it for a
# non-empty MIDI list, but macOS ignores RTP-MIDI packets that have it set.
PAYLOAD_TYPE = 0x61


def cmd_id(command):
    return struct.unpack('!H', command)[0]


def exchange(command, token, ssrc, name=b''):
    """IN / OK / NO / BY share this layout."""
    return struct.pack('!HHIII', SIGNATURE, cmd_id(command), VERSION, token, ssrc) + name


def midi_packet(seq, stamp, ssrc, midi):
    """An RTP header plus a one-command MIDI section."""
    rtp = struct.pack('!BBHII', 0x80, PAYLOAD_TYPE, seq, stamp & 0xFFFFFFFF, ssrc)
    # Command section header is B|J|Z|P|LEN. With B=0 it is one octet and
    # LEN is the low nibble; with B=1 LEN is 12 bits over two octets.
    # Z=0 means the first command carries no delta time (its time is the RTP
    # timestamp), which is what a single-message packet wants.
    length = len(midi)
    if length <= 15:
        header = bytes([length])
    else:
        header = bytes([0x80 | ((length >> 8) & 0x0F), length & 0xFF])
    return rtp + header + bytes(midi)


def stamp_now():
    return int(time.monotonic() * CLOCK_RATE)


PID_TEMPLATE = '/tmp/rtp_midi_bridge_{}.pid'
# A module cannot see /tmp or /proc - the host's file API only reaches /data - so
# ownership is also published where a module can read it: a heartbeat this
# process rewrites while it holds the session. A stale file means a dead bridge.
STATE_ROOT = '/data/UserData/schwung'
# A Move can carry more than one Schwung tree: dAVEBOx SA, the standalone host,
# ships its own, and its modules read the heartbeat from there. One session is
# the device's, so the heartbeat is written to every tree that is present.
HOST_ROOTS = (STATE_ROOT, '/data/UserData/daveboxSA')
# The tree whose Config page belongs to the session being served: the host that
# started it passes its own root, and its switch is the one that ends a session
# nobody has a module open for.
HOST_ROOT = (os.environ.get('WIFI_MIDI_ROOT') or '').rstrip('/') or STATE_ROOT
HEARTBEAT_S = 10.0


def host_roots():
    """Every tree on this Move that can host a module, the installed one first."""
    found = [root for root in HOST_ROOTS if os.path.isdir(os.path.join(root, 'shared'))]
    return found or [STATE_ROOT]


def status_paths():
    return [os.path.join(root, 'config', 'wifi_midi_status.json') for root in host_roots()]


def claim_instance(listen_port):
    """Become the one bridge for this listen port.

    An exclusive lock on the pid file decides ownership, and the kernel drops
    it when the holder dies, so a stale file never blocks the next bridge. A
    previous bridge is still running - it survives a module reload - so it is
    asked to leave, and answers its peer with BY on the way out.
    """
    path = PID_TEMPLATE.format(listen_port)
    try:
        handle = open(path, 'a+')
    except OSError:
        return None
    deadline = time.monotonic() + 2.0
    while True:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            handle.seek(0)
            try:
                other = int(handle.read().strip() or '0')
            except ValueError:
                other = 0
            if other and other != os.getpid():
                trace(f'taking over from bridge pid {other}')
                try:
                    os.kill(other, signal.SIGTERM)
                except OSError:
                    pass
            if time.monotonic() >= deadline:
                handle.close()
                return None
            time.sleep(0.05)
    try:
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()))
        handle.flush()
    except OSError:
        pass
    return handle


def release_instance(handle):
    if handle is not None:
        handle.close()  # dropping the lock is the release


def write_status(open_flag=False, peer='', ip=''):
    """Publish that this bridge is alive, and what its session is doing.

    Replaced atomically, because a module may read it while it is written, and
    in every tree: the module that reads it next may live in either host. The
    address is here because a host without host_get_device_ip (dAVEBOx SA) has
    no other way to show the Move's own IP.
    """
    body = json.dumps({'pid': os.getpid(), 'ts': int(time.time()),
                       'open': bool(open_flag), 'peer': peer or '', 'ip': ip or ''})
    for path in status_paths():
        try:
            with open(path + '.tmp', 'w') as handle:
                handle.write(body)
            os.replace(path + '.tmp', path)
        except OSError:
            pass


def clear_status():
    """Withdraw the heartbeat, but only where it is still ours."""
    for path in status_paths():
        try:
            with open(path) as handle:
                if json.load(handle).get('pid') != os.getpid():
                    continue
            os.unlink(path)
        except (OSError, ValueError):
            pass


ADVERTISE_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                'mdns_advertise.py')
IP_CHECK_S = 5.0


# The switch of the host that started this session, and - because this module's
# state does not multiply per host - the single config that names the peer.
SWITCH_SETTINGS = os.path.join(HOST_ROOT, 'shadow_config.json')
SWITCH_CONFIG = os.path.join(STATE_ROOT, 'config', 'wifi_midi.json')
SWITCH_POLL_S = 2.0


def switch_on():
    """The WiFi MIDI switch: True, False, or None when nothing says.

    The running host's Config page wins, then this module's own config file,
    exactly as start.py reads them - so a Move that never touched the page
    behaves the same way it did at boot, and a standalone host (dAVEBOx SA)
    reads its own page rather than the other tree's. An unreadable config is not
    a reason to drop a session.
    """
    def load(path):
        try:
            with open(path) as handle:
                value = json.load(handle)
        except (OSError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    settings = load(SWITCH_SETTINGS)
    if settings is not None and 'wifi_midi_enabled' in settings:
        return bool(settings['wifi_midi_enabled'])
    config = load(SWITCH_CONFIG)
    if config is not None:
        return bool(config.get('enabled'))
    return None


def local_ip():
    """Our own address, found without putting a packet on the wire."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(('192.0.2.1', 9))  # TEST-NET-1: routing lookup only
        address = probe.getsockname()[0]
        return '' if address.startswith('127.') else address
    except OSError:
        return ''
    finally:
        probe.close()


class Advertiser:
    """Keeps the _apple-midi._udp listing up for as long as we hold the port.

    The SRV record points at our listen port, so the listing belongs to this
    process: it has to survive a module reload (a module only holds a client)
    and it has to follow the Move when the network hands it a new address.
    """

    def __init__(self, instance, port):
        self.instance = instance
        self.port = port
        self.ip = ''
        self.proc = None
        self.last_check = 0.0

    def tick(self, now):
        if self.proc is not None and now - self.last_check < IP_CHECK_S:
            return
        self.last_check = now
        ip = local_ip()
        if not ip:
            return
        if self.proc is not None and self.proc.poll() is None and ip == self.ip:
            return
        self.stop()
        try:
            self.proc = subprocess.Popen(
                [sys.executable, ADVERTISE_SCRIPT, self.instance, str(self.port),
                 'move', ip, ip],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL)
            self.ip = ip
            trace(f'advertising {self.instance} on {ip}:{self.port}')
        except OSError as error:
            self.proc = None
            trace(f'cannot start advertiser: {error}')

    def stop(self):
        if self.proc is None:
            return
        try:
            self.proc.stdin.close()
            self.proc.terminate()
            self.proc.wait(timeout=1.0)
        except (OSError, subprocess.SubprocessError):
            pass
        self.proc = None


def bind_module_socket(path):
    """A Unix datagram socket any module may post MIDI lines to."""
    try:
        os.unlink(path)
    except OSError:
        pass
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    sock.bind(path)
    os.chmod(path, 0o666)
    sock.setblocking(False)
    trace(f'accepting modules on {path}')
    return sock, os.stat(path).st_ino


def release_module_socket(path, inode):
    """Remove the socket, but only if it is still ours (a takeover may own it)."""
    try:
        if os.stat(path).st_ino == inode:
            os.unlink(path)
    except OSError:
        pass


CLIENT_LOG = '/tmp/wifi_midi_client.log'
DAEMON_LOG = '/tmp/wifi_midi_daemon.log'


def socket_live(sock, path):
    """Is a daemon bound to this socket? A datagram probe is the only test."""
    try:
        sock.sendto(b'\n', path)  # the daemon ignores a blank line
        return True
    except OSError:
        return False


def start_daemon(sock, path, serve):
    """Start the shared session from the client.

    A module gets one child process, so the client - not the module - brings
    the daemon up. It detaches into its own session, so the peer keeps the
    session when this client, and the module behind it, goes away.
    """
    if not serve:
        return False
    command = ([sys.executable, os.path.abspath(__file__)] + list(serve)
               + ['--socket', path, '--advertise'])
    try:
        errlog = open(DAEMON_LOG, 'a')
        subprocess.Popen(command, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=errlog,
                         start_new_session=True, close_fds=True)
    except OSError as error:
        print(f'client: cannot start the session: {error}', file=sys.stderr)
        return False
    print('client: started the session', file=sys.stderr)
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        if socket_live(sock, path):
            return True
        time.sleep(0.05)
    print('client: the session did not come up', file=sys.stderr)
    return False


def run_client(path, serve=None):
    """Forward this module's notes to the shared session, and nothing else.

    No pid file, no session of its own: the daemon owns both. Exiting on stdin
    EOF is right here - the module that owns this pipe has gone, and the
    session it was feeding carries on without it. When no daemon is running
    the client starts one first, so a module needs a single popen() even in a
    host that lets it have only one child process.
    """
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    if not socket_live(sock, path):
        start_daemon(sock, path, serve)
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return 0
        line = line.strip()
        if not line:
            continue
        try:
            sock.sendto(line + b'\n', path)
        except OSError:
            # The daemon went away under us: bring one back and resend once.
            if not start_daemon(sock, path, serve):
                return 1
            try:
                sock.sendto(line + b'\n', path)
            except OSError:
                return 1



class Sender:
    """The initiator: invites a configured peer and pushes notes to it."""

    def __init__(self, host, control_port, name):
        self.host = host
        self.control_port = control_port
        self.data_port = control_port + 1
        self.name = name.encode('utf-8') + b'\x00'
        self.token = random.getrandbits(32)
        self.ssrc = random.getrandbits(32)
        self.seq = random.getrandbits(16) & 0xFFFF
        self.state = 'idle'      # idle -> inviting -> data -> syncing -> open
        self.last_invite = 0.0
        self.invites = 0
        self.last_sync = 0.0
        self.sync_stamp = 0      # timestamp 1 of the exchange in progress
        # Apple's driver writes the sync packet count field in host byte order
        # (little-endian) even though the timestamps are big-endian.
        self.count_little = True
        self.warm_rounds = 0
        self.next_warm = 0.0
        # Set while the responder holds a session with this same peer.
        self.suppressed = False

        self.ctrl = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.ctrl.bind(('', 0))
        self.ctrl.setblocking(False)
        # Apple's driver uses a consecutive port pair for control and data, and
        # expects the same of its peers, so try for control+1 first.
        self.data = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        base = self.ctrl.getsockname()[1]
        for offset in range(1, 9):
            candidate = base + offset
            if candidate > 65535:
                break
            try:
                self.data.bind(('', candidate))
                break
            except OSError:
                continue
        else:
            self.data.bind(('', 0))
        self.data.setblocking(False)

    # --- helpers -----------------------------------------------------------

    def to_control(self, packet):
        self.ctrl.sendto(packet, (self.host, self.control_port))

    def to_data(self, packet):
        self.data.sendto(packet, (self.host, self.data_port))

    def send_sync(self, count, stamps):
        order = '<I' if self.count_little else '!I'
        packet = (struct.pack('!HHI', SIGNATURE, cmd_id(CMD_SYNC), self.ssrc)
                  + struct.pack(order, count)
                  + b''.join(struct.pack('!Q', s) for s in stamps))
        self.to_data(packet)

    # --- session -----------------------------------------------------------

    def start(self, now):
        """Kick off (or restart) an invitation."""
        self.state = 'inviting'
        self.invites = 0
        self.last_invite = 0.0
        self.tick(now)

    def end_session(self):
        """Leave the session, so the peer is free to start its own."""
        if self.host and self.state != 'idle':
            bye = exchange(CMD_END, self.token, self.ssrc)
            self.to_control(bye)
            self.to_data(bye)
        self.state = 'idle'
        self.invites = 0
        self.last_invite = 0.0

    def suppress(self, flag):
        """Stop inviting a peer the responder already has a session with.

        Apple keeps one participant per peer: a second session from the same
        host is ignored, and the peer's window ends up with a stale entry.
        """
        if flag == self.suppressed:
            return
        self.suppressed = flag
        if flag:
            self.end_session()
        else:
            self.state = 'idle'
            self.invites = 0
            self.last_invite = 0.0

    def tick(self, now):
        if self.suppressed or not self.host:
            return

        if self.state == 'idle':
            if now - self.last_invite >= INVITE_RETRY_S and self.invites < INVITE_MAX_TRIES:
                self.to_control(exchange(CMD_INVITATION, self.token, self.ssrc, self.name))
                self.last_invite = now
                self.invites += 1
            elif self.invites >= INVITE_MAX_TRIES and now - self.last_invite > 10.0:
                self.invites = 0  # give the peer another chance
            return

        if self.state == 'inviting':
            if now - self.last_invite >= INVITE_RETRY_S and self.invites < INVITE_MAX_TRIES:
                self.to_control(exchange(CMD_INVITATION, self.token, self.ssrc, self.name))
                self.last_invite = now
                self.invites += 1
            return

        if self.state == 'warming' and now >= self.next_warm:
            self.warm_rounds += 1
            if self.warm_rounds > WARMUP_ROUNDS:
                self.state = 'open'
                self.last_sync = now
            else:
                self.sync_stamp = stamp_now()
                self.send_sync(0, [self.sync_stamp])
                self.next_warm = now + WARMUP_SPACING_S
            return

        if self.state == 'open' and now - self.last_sync >= SYNC_INTERVAL_S:
            # Refresh the clock sync before the responder decides we died.
            self.sync_stamp = stamp_now()
            self.last_sync = now
            self.send_sync(0, [self.sync_stamp])

    def on_control(self, packet):
        if len(packet) < 4 or struct.unpack('!H', packet[0:2])[0] != SIGNATURE:
            return
        command = packet[2:4]
        if command == CMD_ACCEPTED:
            if self.state == 'inviting':
                # Now invite again on the MIDI data port (step 3 of the spec).
                self.to_data(exchange(CMD_INVITATION, self.token, self.ssrc, self.name))
                self.state = 'data'
        elif command == CMD_REJECTED:
            self.state = 'idle'
            self.last_invite = time.monotonic()
        elif command == CMD_END:
            self.state = 'idle'

    def on_data(self, packet):
        if len(packet) < 4 or struct.unpack('!H', packet[0:2])[0] != SIGNATURE:
            trace(f'rtp IN len={len(packet)} {packet[:12].hex()}')
            return  # RTP payload from the peer; we do not consume MIDI
        command = packet[2:4]
        trace(f'data IN {command!r} state={self.state}')
        if command == CMD_ACCEPTED:
            if self.state == 'data':
                self.sync_stamp = stamp_now()
                self.last_sync = time.monotonic()
                self.send_sync(0, [self.sync_stamp])
                self.state = 'syncing'
        elif command == CMD_SYNC:
            if len(packet) < 20:
                return
            little = struct.unpack('<I', packet[8:12])[0]
            network = struct.unpack('!I', packet[8:12])[0]
            count = little if little <= 3 else network
            self.count_little = little <= 3
            if count >= 1 and self.state in ('syncing', 'warming', 'open'):
                stamp1 = struct.unpack('!Q', packet[12:20])[0]
                stamp2 = struct.unpack('!Q', packet[20:28])[0] if len(packet) >= 28 else 0
                stamp3 = stamp_now()
                self.send_sync(2, [stamp1, stamp2, stamp3])
                if self.state == 'syncing':
                    self.state = 'warming'
                    self.warm_rounds = 0
                    self.next_warm = time.monotonic() + WARMUP_SPACING_S
        elif command == CMD_END:
            self.state = 'idle'

    # --- data --------------------------------------------------------------

    def send_midi(self, midi):
        if self.state != 'open' or not self.host:
            return  # dropped during handshake and warm-up
        # The RTP timestamp is the event's time on our own session clock, which
        # the peer relates to its clock via the CK exchange. Sending a constant
        # 0 instead dates every event far in the past: macOS still plays those,
        # iOS drops them.
        self.to_data(midi_packet(self.seq, stamp_now(), self.ssrc, midi))
        self.seq = (self.seq + 1) & 0xFFFF
        trace(f'send {midi.hex()} seq={self.seq} peer_ok')


class Responder:
    """The responder: accepts the session a peer starts, on the SRV port.

    AUM and friends list peers from Bonjour and then invite the advertised
    control port. Answering the invitation (on control, then data) and the
    clock sync exchange is what keeps their selection checked.
    """

    def __init__(self, control_port, name):
        self.control_port = control_port
        self.data_port = control_port + 1
        self.name = name.encode('utf-8') + b'\x00'
        self.ssrc = random.getrandbits(32)
        self.seq = random.getrandbits(16) & 0xFFFF
        self.state = 'idle'      # idle -> handshake -> open
        self.peer_ip = None
        self.peer_ctrl = None
        self.peer_data = None
        self.peer_token = 0
        self.count_little = True
        self.last_rx = 0.0

        self.ctrl = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.ctrl.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            self.ctrl.bind(('', control_port))
        except OSError:
            self.ctrl.close()
            raise
        self.ctrl.setblocking(False)
        self.data = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.data.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            self.data.bind(('', control_port + 1))
        except OSError as error:
            self.ctrl.close()
            self.data.close()
            raise error
        self.data.setblocking(False)
        trace(f'listening on {control_port} (data {control_port + 1})')

    @property
    def open(self):
        return self.state == 'open'

    def tick(self, now):
        if self.state != 'idle' and now - self.last_rx > SESSION_TIMEOUT_S:
            trace(f'peer {self.peer_ip} went quiet')
            self.end(notify=False)

    def end(self, notify=True):
        if notify:
            bye = exchange(CMD_END, self.peer_token, self.ssrc)
            for sock, addr in ((self.ctrl, self.peer_ctrl), (self.data, self.peer_data)):
                if addr is not None:
                    sock.sendto(bye, addr)
        if self.state != 'idle':
            trace(f'session with {self.peer_ip} closed')
        self.state = 'idle'
        self.peer_ip = None
        self.peer_ctrl = None
        self.peer_data = None
        self.peer_token = 0

    def on_packet(self, packet, addr, port):
        if len(packet) < 2:
            return
        if struct.unpack('!H', packet[0:2])[0] != SIGNATURE:
            if port == 'data':
                self.on_rtp(packet, addr)
            return
        if len(packet) < 12:
            return
        command = packet[2:4]
        if command == CMD_INVITATION:
            self.on_invitation(packet, addr, port)
        elif command == CMD_SYNC:
            self.on_sync(packet, addr, port)
        elif command == CMD_END:
            if addr[0] == self.peer_ip:
                self.end(notify=False)
        elif command == CMD_FEEDBACK:
            trace(f'feedback from {addr}')
        else:
            trace(f'ctrl IN {command!r} from {addr}')

    def on_invitation(self, packet, addr, port):
        token = struct.unpack('!I', packet[8:12])[0]
        if self.peer_ip and addr[0] != self.peer_ip:
            # One inbound session at a time; the newest host wins.
            trace(f'{addr[0]} replaces {self.peer_ip}')
            self.end(notify=False)
        if self.peer_ip is None:
            self.state = 'handshake'
        self.peer_ip = addr[0]
        self.peer_token = token
        self.last_rx = time.monotonic()
        if port == 'ctrl':
            self.peer_ctrl = addr
            sock = self.ctrl
        else:
            self.peer_data = addr
            sock = self.data
        # Copy the initiator's token, use our own SSRC (spec, steps 2 and 4).
        sock.sendto(exchange(CMD_ACCEPTED, token, self.ssrc, self.name), addr)
        trace(f'invitation from {addr} on {port} accepted')

    def on_sync(self, packet, addr, port):
        # CK0 carries one timestamp: 8 bytes of header, the count, then 8.
        if len(packet) < 20 or addr[0] != self.peer_ip:
            return
        little = struct.unpack('<I', packet[8:12])[0]
        network = struct.unpack('!I', packet[8:12])[0]
        count = little if little <= 3 else network
        self.count_little = little <= 3
        self.last_rx = time.monotonic()
        if count != 0:
            return  # CK2 closes the exchange; there is nothing to answer
        # CK1: count 1, the initiator's timestamp echoed, then our own time.
        ts1 = struct.unpack('!Q', packet[12:20])[0]
        order = '<I' if self.count_little else '!I'
        reply = (struct.pack('!HHI', SIGNATURE, cmd_id(CMD_SYNC), self.ssrc)
                 + struct.pack(order, 1)
                 + struct.pack('!QQ', ts1, stamp_now()))
        (self.ctrl if port == 'ctrl' else self.data).sendto(reply, addr)
        if self.state != 'open':
            self.state = 'open'
            trace(f'open with {self.peer_ip} ({self.peer_data or self.peer_ctrl})')

    def on_rtp(self, packet, addr):
        if addr[0] != self.peer_ip:
            return
        self.last_rx = time.monotonic()
        if len(packet) < 13:
            return
        # The peer's MIDI arrives here. Nothing in the module can inject MIDI
        # into the Move, so the payload is consumed (and traced) rather than
        # forwarded; taking it keeps the session real.
        if DEBUG:
            seq = struct.unpack('!H', packet[2:4])[0]
            stamp = struct.unpack('!I', packet[4:8])[0]
            trace(f'rtp IN from {addr} seq={seq} ts={stamp} {packet[12:].hex()}')

    def send_midi(self, midi):
        if self.state != 'open' or self.peer_data is None:
            return
        self.data.sendto(midi_packet(self.seq, stamp_now(), self.ssrc, midi), self.peer_data)
        self.seq = (self.seq + 1) & 0xFFFF
        trace(f'send {midi.hex()} seq={self.seq} to peer_data')


USAGE = ('usage: rtp_midi_bridge.py <host|-> [control-port] [name] [listen-port]\n'
         '                              [--socket PATH] [--advertise]\n'
         '       rtp_midi_bridge.py --client PATH [--serve HOST PORT NAME LISTEN]')


def parse_args(argv):
    options = {'socket': None, 'advertise': False, 'client': None, 'serve': None}
    positional = []
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == '--socket' and index + 1 < len(argv):
            options['socket'] = argv[index + 1]
            index += 2
        elif arg == '--client' and index + 1 < len(argv):
            options['client'] = argv[index + 1]
            index += 2
        elif arg == '--serve' and index + 4 < len(argv):
            options['serve'] = argv[index + 1:index + 5]
            index += 5
        elif arg == '--advertise':
            options['advertise'] = True
            index += 1
        else:
            positional.append(arg)
            index += 1
    return options, positional


def main():
    options, positional = parse_args(sys.argv[1:])
    if options['client']:
        return run_client(options['client'], options['serve'])
    if not positional:
        print(USAGE, file=sys.stderr)
        return 2
    host = positional[0]
    if host in ('-', 'none', '0.0.0.0'):
        host = None
    control_port = int(positional[1]) if len(positional) > 1 else 5004
    name = positional[2] if len(positional) > 2 else 'Ableton Move'
    listen_port = 0
    if len(positional) > 3 and positional[3] not in ('-', '0', ''):
        listen_port = int(positional[3])

    sender = Sender(host, control_port, name)
    if host:
        sender.start(time.monotonic())

    pid_file = claim_instance(listen_port)

    responder = None
    if listen_port:
        # A bridge we just asked to leave may still hold the port for a moment.
        deadline = time.monotonic() + 2.0
        while responder is None:
            try:
                responder = Responder(listen_port, name)
            except OSError as error:
                if time.monotonic() >= deadline:
                    print(f'responder: cannot listen on {listen_port}: {error}',
                          file=sys.stderr)
                    break
                time.sleep(0.05)

    # One session, whichever module is on screen: modules attach to it here.
    module_sock = None
    module_inode = 0
    if listen_port and options['socket']:
        try:
            module_sock, module_inode = bind_module_socket(options['socket'])
        except OSError as error:
            print(f'socket: cannot listen on {options["socket"]}: {error}',
                  file=sys.stderr)

    advertiser = None
    if listen_port and options['advertise']:
        advertiser = Advertiser(name, listen_port)

    def deliver(midi):
        if responder is not None and responder.open:
            responder.send_midi(midi)
        else:
            sender.send_midi(midi)

    stdin_fd = sys.stdin.buffer.fileno()
    stdin_open = True
    pending = b''
    sockets = [sender.ctrl, sender.data]
    if responder is not None:
        sockets += [responder.ctrl, responder.data]
    if module_sock is not None:
        sockets.append(module_sock)

    # A module that reloads, crashes or exits closes the pipe; keep the session
    # running and let the next bridge take over instead of dropping the peer.
    stopping = []
    signal.signal(signal.SIGTERM, lambda number, frame: stopping.append(number))
    signal.signal(signal.SIGINT, lambda number, frame: stopping.append(number))

    write_status()
    last_status = time.monotonic()

    # With no module on screen, nothing else ever notices the switch: it is the
    # off button for the session itself. Off means BY to the peer, withdraw the
    # listing, and out - the boot launcher starts a fresh one when it is on.
    last_switch_check = time.monotonic()

    while not stopping:
        now = time.monotonic()
        if now - last_switch_check >= SWITCH_POLL_S:
            last_switch_check = now
            if switch_on() is False:
                print('bridge: WiFi MIDI switched off; ending the session',
                      file=sys.stderr)
                stopping.append('switch')
                break
        sender.tick(now)
        if advertiser is not None:
            advertiser.tick(now)
        if responder is not None:
            responder.tick(now)
            # A peer with an inbound session is already connected: stop
            # inviting it, so it never sees a second session from us.
            sender.suppress(responder.open and host is not None and responder.peer_ip == host)

        # The heartbeat is how the module side knows this session is up.
        if now - last_status >= HEARTBEAT_S:
            last_status = now
            peer = (responder.peer_ip if responder is not None and responder.peer_ip
                    else (sender.host or ''))
            write_status((responder is not None and responder.open) or sender.state == 'open',
                         peer, advertiser.ip if advertiser is not None else local_ip())

        # A short timeout keeps clock-sync replies prompt; Apple's driver is
        # sensitive to how quickly its sync packets are answered.
        watch = [stdin_fd] + sockets if stdin_open else sockets
        readable, _, _ = select.select(watch, [], [], 0.05)
        for sock in readable:
            if sock is stdin_fd:
                continue
            if sock is module_sock:
                data, _ = module_sock.recvfrom(4096)
                for line in data.split(b'\n'):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        deliver(bytes.fromhex(line.decode('ascii')))
                    except ValueError:
                        continue
                continue
            packet, addr = sock.recvfrom(4096)
            if sock is sender.ctrl:
                sender.on_control(packet)
            elif sock is sender.data:
                sender.on_data(packet)
            elif sock is responder.ctrl:
                responder.on_packet(packet, addr, 'ctrl')
            else:
                responder.on_packet(packet, addr, 'data')
        if stdin_fd not in readable:
            continue

        chunk = os.read(stdin_fd, 4096)
        if not chunk:
            # Selecting on a closed pipe would spin.
            stdin_open = False
            pending = b''
            trace('stdin closed; keeping the session alive')
            continue
        pending += chunk
        while b'\n' in pending:
            line, pending = pending.split(b'\n', 1)
            line = line.strip()
            if not line:
                continue
            try:
                deliver(bytes.fromhex(line.decode('ascii')))
            except ValueError:
                continue

    try:
        bye = exchange(CMD_END, sender.token, sender.ssrc)
        if host:
            sender.to_control(bye)
            sender.to_data(bye)
        if responder is not None:
            responder.end(notify=True)
    finally:
        sender.ctrl.close()
        sender.data.close()
        if responder is not None:
            responder.ctrl.close()
            responder.data.close()
        if module_sock is not None:
            module_sock.close()
            release_module_socket(options['socket'], module_inode)
        if advertiser is not None:
            advertiser.stop()
        clear_status()
        release_instance(pid_file)
    return 0


if __name__ == '__main__':
    sys.exit(main())
