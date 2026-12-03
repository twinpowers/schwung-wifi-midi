#!/usr/bin/env python3
"""mDNS/DNS-SD responder that advertises an _apple-midi._udp service.

AUM, Audio MIDI Setup and other CoreMIDI hosts list network MIDI peers from
Bonjour, and the Move has no avahi or dns-sd, so this publishes the records by
hand:

    PTR  _apple-midi._udp.local -> <instance>._apple-midi._udp.local
    SRV  <instance>........... -> <host>.local:<port>
    TXT  <instance>........... (empty)
    A    <host>.local          -> <ip>

The port in the SRV record is the one rtp_midi_bridge.py listens on, so a host
that selects us in its network MIDI list reaches a real responder.

    python3 -m mdns_advertise Ableton-Move 5006 move 192.168.4.76

Runs until stdin closes, so the caller controls its lifetime by holding the pipe.
"""
import select
import signal
import socket
import struct
import sys
import time

GROUP = '224.0.0.251'
PORT = 5353
TYPE_A, TYPE_PTR, TYPE_TXT, TYPE_SRV, TYPE_ANY = 1, 12, 16, 33, 255
TTL = 4500
ANNOUNCE_INTERVAL_S = 30.0


def enc(name):
    out = b''
    for label in name.rstrip('.').split('.'):
        if label:
            out += bytes([len(label)]) + label.encode('utf-8')
    return out + b'\x00'


def read_name(data, off):
    labels = []
    jumped = False
    end = off
    while True:
        if off >= len(data):
            return '.'.join(labels), end
        length = data[off]
        if length == 0:
            off += 1
            if not jumped:
                end = off
            return '.'.join(labels), end
        if length & 0xC0 == 0xC0:
            pointer = struct.unpack('!H', data[off:off + 2])[0] & 0x3FFF
            if not jumped:
                end = off + 2
            off = pointer
            jumped = True
            continue
        labels.append(data[off + 1:off + 1 + length].decode('utf-8', 'replace'))
        off += 1 + length
        if not jumped:
            end = off


def parse_questions(data):
    if len(data) < 12:
        return []
    count = struct.unpack('!H', data[4:6])[0]
    off = 12
    questions = []
    for _ in range(count):
        name, off = read_name(data, off)
        if off + 4 > len(data):
            break
        qtype, qclass = struct.unpack('!HH', data[off:off + 4])
        off += 4
        questions.append((name.lower(), qtype, qclass))
    return questions


class Advertiser:
    def __init__(self, instance, port, host, ip, iface_ip=None):
        self.service = '_apple-midi._udp.local'
        self.instance = f'{instance}.{self.service}'
        self.host = f'{host}.local'
        self.port = port
        self.ip = ip
        # The address used to join the multicast group must be one of ours.
        self.iface = iface_ip or ip

        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except (AttributeError, OSError):
            pass
        self.sock.bind(('', PORT))
        mreq = struct.pack('4s4s', socket.inet_aton(GROUP), socket.inet_aton(self.iface))
        self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        self.sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(self.iface))

    def records(self, ttl=TTL):
        # Every record needs its owner name in front of type/class/ttl/rdata.
        ptr_data = enc(self.instance)
        ptr = (enc(self.service)
               + struct.pack('!HHIH', TYPE_PTR, 1, ttl, len(ptr_data)) + ptr_data)
        srv_data = struct.pack('!HHH', 0, 0, self.port) + enc(self.host)
        srv = (enc(self.instance)
               + struct.pack('!HHIH', TYPE_SRV, 0x8001, ttl, len(srv_data)) + srv_data)
        txt = (enc(self.instance)
               + struct.pack('!HHIH', TYPE_TXT, 0x8001, ttl, 1) + b'\x00')
        a_data = socket.inet_aton(self.ip)
        a = (enc(self.host)
             + struct.pack('!HHIH', TYPE_A, 0x8001, ttl, len(a_data)) + a_data)
        return ptr, srv, txt, a

    def goodbye(self):
        """Withdraw the records now, instead of letting the TTL run out.

        RFC 6762 goodbye: the same records with TTL 0. Without this, stopping
        only means nobody answers further queries - hosts keep showing the Move
        in their network MIDI list for the rest of the TTL (75 minutes here).
        Sent twice, because a lost goodbye is a listing that lingers anyway.
        """
        try:
            ptr, srv, txt, a = self.records(ttl=0)
            header = struct.pack('!HHHHHH', 0, 0x8400, 0, 1, 0, 3)
            packet = header + ptr + srv + txt + a
            for _ in range(2):
                self.sock.sendto(packet, (GROUP, PORT))
                time.sleep(0.1)
        except OSError:
            pass   # the network went away first; nothing to withdraw

    def answer(self, questions):
        ptr, srv, txt, a = self.records()
        answers, additionals = [], []
        asked = False
        for name, qtype, _ in questions:
            if name == self.service and qtype in (TYPE_PTR, TYPE_ANY):
                answers.append(ptr)
                additionals += [srv, txt, a]
                asked = True
            elif name == self.instance and qtype in (TYPE_SRV, TYPE_ANY):
                answers.append(srv)
                additionals += [a]
                asked = True
            elif name == self.instance and qtype in (TYPE_TXT, TYPE_ANY):
                answers.append(txt)
                asked = True
            elif name == self.host and qtype in (TYPE_A, TYPE_ANY):
                answers.append(a)
                asked = True
        if not asked:
            return None
        header = struct.pack('!HHHHHH', 0, 0x8400, 0, len(answers), 0, len(additionals))
        return header + b''.join(answers) + b''.join(additionals)

    def announce(self):
        ptr, srv, txt, a = self.records()
        header = struct.pack('!HHHHHH', 0, 0x8400, 0, 1, 0, 3)
        self.sock.sendto(header + ptr + srv + txt + a, (GROUP, PORT))

    def run(self):
        print(f'advertising {self.instance} -> {self.host}:{self.port} ({self.ip})', flush=True)
        for _ in range(3):
            self.announce()
            time.sleep(1)
        last = time.time()
        while True:
            if time.time() - last > ANNOUNCE_INTERVAL_S:
                self.announce()
                last = time.time()
            readable, _, _ = select.select([self.sock, sys.stdin], [], [], 1.0)
            if not readable:
                continue
            if sys.stdin in readable:
                # The module closes our stdin to stop advertising.
                if not sys.stdin.readline():
                    self.goodbye()
                    return
                continue
            data, addr = self.sock.recvfrom(9000)
            if len(data) < 12:
                continue
            flags = struct.unpack('!H', data[2:4])[0]
            if flags & 0x8000:
                continue  # a response, not a question
            reply = self.answer(parse_questions(data))
            if not reply:
                continue
            if addr[1] != PORT:
                self.sock.sendto(reply, addr)   # legacy unicast query
            else:
                self.sock.sendto(reply, (GROUP, PORT))


if __name__ == '__main__':
    args = sys.argv[1:]
    if not args:
        print('usage: mdns_advertise.py <instance> [port] [host-label] [ip]',
              file=sys.stderr)
        sys.exit(2)
    instance = args[0]
    port = int(args[1]) if len(args) > 1 else 5006
    host = args[2] if len(args) > 2 else 'move'
    ip = args[3] if len(args) > 3 else '192.168.4.76'
    iface = args[4] if len(args) > 4 else None
    advertiser = Advertiser(instance, port, host, ip, iface)

    # The bridge closes our stdin and then terminates us; both paths have to
    # leave the listing withdrawn rather than merely unanswered.
    def bye(signum, frame):
        advertiser.goodbye()
        sys.exit(0)

    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    advertiser.run()
