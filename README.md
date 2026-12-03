# WiFi MIDI for Schwung

RTP-MIDI (AppleMIDI) for the whole Move. The Move publishes itself as
**Ableton-Move** over Bonjour, a host like AUM or macOS Audio MIDI Setup picks it
from its network MIDI list, and notes from the Signal Chain tracks arrive there
over WiFi — including with no module open.

## Prerequisites

- [Schwung](https://github.com/charlesvestal/schwung) installed on your Ableton Move
- Python 3 (already in the Move firmware)
- Docker, but only if you build the chain effect yourself

## Installation

Through the Schwung module store (`move.local:7700/modules`), or manually:

```bash
./scripts/build.sh   # needs Docker: cross-builds the chain effect for the Move
./scripts/install.sh # needs SSH to the Move
```

### After installing: four steps, all on the Move

The package carries the daemon, the boot hook and the Signal Chain effect, but a
module cannot write into Schwung's trees until it runs. So:

1. **Open WiFi MIDI once** (Tools menu, Shift + Step13). That first load
   publishes the daemon into `shared/wifi_midi/`, copies the chain effect into
   `modules/midi_fx/wifi-midi/`, adds the boot hook to `schwung-entry.sh`, and
   puts the **Network MIDI** group on the Config page. The module's log says
   what happened: `chain=ok listed=self,linked boot=present/added`.
2. **Switch WiFi MIDI on.** Config page → **Network MIDI** → **WiFi MIDI**. It
   ships **off**, so nothing listens or advertises until this is on; **Peer
   Port** defaults to 5004.
3. **Add the effect to the tracks.** Signal Chain never shows a module the notes
   a Move track plays, so add **WiFi MIDI** as a MIDI FX in each slot you want
   sent — a slot takes up to two MIDI FX, and each of the four slots is set on
   its own.
4. **Connect the peer.** Pick `Ableton-Move` in AUM's network MIDI hosts, or in
   Audio MIDI Setup's Directory. **Host** is only for software that cannot
   connect itself; leave it empty otherwise.

Reboot once if you want the session to exist with no module open — from then on
Schwung's entry script starts it at boot, which is the point of step 1's hook.

## The page

| Row | What it does |
|-----|--------------|
| WiFi MIDI | the session on/off (the same switch as the Config page) |
| Peer Port | the port the peer connects to |
| Host | peer IP, for software that cannot connect itself |
| Status | what the daemon is doing right now |
| Move IP | this Move's address, read-only |

The rows come from the shared library, so a module that embeds the WiFi MIDI
page sees the same switch and the same peer address.

## One session, owned by the Move

A daemon in `/data/UserData/schwung/shared/wifi_midi/` owns the published port,
the session and the Bonjour listing. Modules attach to it as clients over a Unix
datagram socket, so closing, reloading or crashing a module does not drop the
peer.

| Path | Purpose |
|------|---------|
| `shared/wifi_midi/rtp_midi_bridge.py` | the daemon, and its `--client` mode |
| `shared/wifi_midi/mdns_advertise.py` | the Bonjour record, run by the daemon |
| `shared/wifi_midi/start.py` | the boot launcher, and what provisions the other tree |
| `shared/wifi_midi/standalone-hook.sh` | the launcher hook both trees insert |
| `shared/wifi_midi.mjs` | module-side library (`wifiMidi.*`) |
| `config/wifi_midi.json` | `enabled`, `host`, `port`, `name` |
| `config/wifi_midi_status.json` | the daemon's heartbeat: pid, time, session state, peer, our IP |
| `wifi_midi-boot.log` | one line per boot where the session started |
| `/tmp/schwung-wifi-midi.sock` | where modules post MIDI, `hex\n` per line |

The switch (`wifi_midi_enabled`) and the peer port (`wifi_midi_port`) live on
Schwung's Config page; everything else stays in `wifi_midi.json`.

Only one daemon runs at a time: a `flock` on `/tmp/rtp_midi_bridge_<port>.pid`
decides which process owns the session, and a takeover kills the previous
owner only when its heartbeat is still fresh.

### Starting it at boot

Schwung's entry script runs `shared/wifi_midi/start.py`, which reads both config
files and starts nothing when WiFi MIDI is off. `install()` adds that hook on a
normal install — once, anchored on the script's single `exec env LD_PRELOAD=…
MoveOriginal` line, with the untouched script kept as `schwung-entry.sh.bak`. If
the anchor is missing it changes nothing and the module log says
`boot=no exec anchor`; a Schwung update that replaces the script is healed on the
next module load. The block itself:

```sh
WIFI_MIDI_START="$SCHWUNG_DIR/shared/wifi_midi/start.py"
if [ -f "$WIFI_MIDI_START" ]; then
    /usr/bin/python3 "$WIFI_MIDI_START" >>"$SCHWUNG_DIR/wifi_midi-boot.log" 2>&1 &
fi
```

### dAVEBOx SA (the standalone host)

dAVEBOx runs its own Schwung tree (`/data/UserData/daveboxSA`): its own host
binary, its own `shared/`, `config/` and `modules/`, booted from its launcher
instead of `schwung-entry.sh`. A module that only knows one tree is invisible
there, so a normal install also sets the same package up in that tree:

| What | Where |
|------|-------|
| the tool | a link at `daveboxSA/modules/tools/wifi-midi` |
| the Config rows | `daveboxSA/shared/settings-schema.json` |
| the chain effect | `daveboxSA/modules/midi_fx/wifi-midi/` |
| the start hook | `daveboxSA/launch-standalone.sh` (backup kept as `.bak`) |

The session itself is still one: the daemon, `/tmp/schwung-wifi-midi.sock` and
`config/wifi_midi.json` stay in the tree the module was installed into, and the
heartbeat is written into every tree present so a module in either host reads
the same session. Only the switch is per host — each tree's Config page governs
the host that is running — and the client carries its tree with it
(`WIFI_MIDI_ROOT`), so the daemon polls the page the user can actually see.

There is no boot script to hook in a standalone host, so the hook goes into the
launcher its sessions start through, at top level, before it detaches. The
launcher is shared — stock runs it to start dAVEBOx as well — so the block ships
as one file (`src/standalone-hook.sh`, installed next to the daemon) and **reads
the tree from the binary it was asked to launch**, not from the script it sits
in:

```sh
WIFI_MIDI_BIN="${1:-}"
case "$WIFI_MIDI_BIN" in
    /data/UserData/daveboxSA/*) WIFI_MIDI_ROOT="/data/UserData/daveboxSA" ;;
    *)                          WIFI_MIDI_ROOT="/data/UserData/schwung" ;;
esac
WIFI_MIDI_START="/data/UserData/schwung/shared/wifi_midi/start.py"
if [ -f "$WIFI_MIDI_START" ]; then
    WIFI_MIDI_ROOT="$WIFI_MIDI_ROOT" /usr/bin/python3 "$WIFI_MIDI_START" >>"/data/UserData/schwung/wifi_midi-launch.log" 2>&1 &
fi
```

#### What a fresh store install needs

A store install cannot set dAVEBOx up by itself. Verified on a Move:

- the store unpacks into `/data/UserData/schwung/modules/…` even when it runs
  inside dAVEBOx — both trees ship the same `store_utils.mjs`, and it pins
  `MODULES_DIR` to the stock path;
- dAVEBOx lists only `daveboxSA/modules/tools/`, whose entries are symlinks its
  own `layout-install.sh` makes when dAVEBOx itself is installed or updated, not
  on every launch (`bootstrap.sh` keeps an existing install as it is);
- `post_install` in `release.json` is parsed by the store and then never run —
  not by `store_utils.mjs`, not by the host, not by `schwung-manager`.

So the entry has to be made by something that runs without the module being
opened, and that is `start.py`, the boot launcher: on every boot it now
provisions each other tree first — the tools link and the launcher hook — and
only then looks at the switch. The sequence is:

1. install from the store, in either host → files land in the stock tree;
2. the next stock boot → `start.py` links the module into dAVEBOx and hooks
   that launcher;
3. open dAVEBOx → the tool is in the list, and its start hook brings the session
   up with it.

The one gap: that boot hook is written by `install()` when the module is opened.
On a Move that has never run it, the module shows up after one load in either
host, or after a dAVEBOx install/update (whose layout relinks stock's tools).
Once the hook is in place, no module has to be opened for the other tree to be
set up — it heals itself on every boot after that.

### Switching it off ends the session

With no module on screen, nothing else would ever notice the switch, so the
daemon watches it itself: every two seconds it re-reads `wifi_midi_enabled`
(then `wifi_midi.json`) and, when it reads **off**, it sends `BY` to the peer,
withdraws the Bonjour listing with a TTL-0 goodbye (hosts drop `Ableton-Move`
from their list at once rather than when the record expires), clears its
heartbeat and exits — usually within a couple of seconds of the tap. Turning it
back on does not start a session by itself; the next boot, or the next module
that wants one, does.

## The four Signal Chain tracks

A module never sees the notes a Move track plays — the track plays into the
slot's synth — so covering the four tracks needs something *inside* the chain,
and inside a chain everything is native. So this package ships a native MIDI FX,
`wifi-midi`: the chain loads it like `midi-out`, it passes MIDI through
untouched, and it posts each message to the daemon socket. The channel byte is
the track's own, so each track arrives on its own channel. Up to two MIDI FX fit
in a slot and all four slots can send at once.

`dist/` is gitignored; the effect is built for aarch64 against the Move's glibc
2.35 (Ubuntu 22.04 in Docker) because nothing on the device can compile:

```bash
./src/native/wifi-midi/build.sh
```

## How it works

The module sandbox has no socket API, so the daemon does the network work: it
answers the AppleMIDI invitation, the second invitation on the data port and the
clock-sync exchanges, then sends RTP-MIDI packets timestamped on the session
clock (iOS discards events dated at zero). `mdns_advertise.py` publishes the
`_apple-midi._udp` record itself — the Move has no Avahi or dns-sd. No recovery
journal is sent, so a lossy link is not repaired; that is fine on a home network.

Connecting takes a few seconds and notes played during the handshake are
dropped. Leave one connection in place rather than reconnecting repeatedly:
Apple's driver keeps a participant per peer and can ignore a new one from the
same device until the previous entry expires.

## Where it has to live

`ui.js` imports the library from its own directory, as every schwung module
imports its own helpers (an absolute path is the only kind the module loader
resolves). So the package must sit at `modules/tools/wifi-midi` — the release
feed says so with `install_path`, and `scripts/install.sh` uses that path.
Installed anywhere else, the module fails to load rather than half-working.

## Repository layout

```
src/                 the module: page, shared library, daemon, launcher
src/native/wifi-midi build + C source of the chain effect
scripts/             build and install
store/               the module-catalog entry this repo is published under
release.json         what the Schwung store reads to find the latest package
```

## Other modules

Any module that wants to send over the same session imports the published
library:

```js
import * as wifiMidi from '/data/UserData/schwung/shared/wifi_midi.mjs';

wifiMidi.tick();                      // in tick()
wifiMidi.send(0x90, note, velocity);  // wherever a note leaves
const rows = wifiMidi.items();        // ready-made settings rows
```

`install()` belongs to this module — it publishes the daemon, the boot hook, the
Config rows and the chain effect.
