/*
 * WiFi MIDI for every schwung module.
 *
 * One RTP-MIDI session belongs to the Move, not to a module: a daemon in the
 * shared tree binds the port the Bonjour record advertises, keeps the session
 * and the listing alive, and every module feeds it through a Unix datagram
 * socket. Switching modules therefore does not drop the peer - the module that
 * leaves closes its client, the next one posts to the same socket, and hosts
 * like AUM keep their selection checked and their notes flowing.
 *
 * The daemon, the socket and the config belong to the Move and live in the tree
 * this module was installed into; only what a host owns (its tools list, its
 * Config page, its launcher) is installed into every tree that is present. See
 * hostRoots() for why there is more than one.
 *
 * A module adding WiFi MIDI needs three things:
 *
 *     import * as wifiMidi from '<module dir>/wifi_midi.mjs';
 *     wifiMidi.install('<module dir>');          // once, in init(): publishes
 *                                                // the daemon for every module
 *     wifiMidi.tick();                           // once, in tick()
 *     wifiMidi.send(0x90, note, velocity);       // wherever a note leaves
 *
 * and, to configure it, the menu items from wifiMidi.items().
 *
 * The sandbox has no socket API, so a module cannot talk to the daemon itself;
 * the client it starts with std.popen() is the bridge's --client mode, which
 * reads the same newline-terminated hex lines this library writes.
 */

import { createToggle, createValue } from '/data/UserData/schwung/shared/menu_items.mjs';
import * as std from 'std';

/*
 * There can be more than one Schwung tree on a Move. dAVEBOx SA is the
 * standalone host: it ships its own copy of the host binary with its own
 * shared/, config/ and modules/, booted straight from the launcher instead of
 * schwung-entry.sh. A module that only knows one tree is invisible to it - not
 * listed, no Config rows, and nothing to start the session - so the pieces a
 * host owns are installed into every tree that is there.
 *
 * The peer, the socket and this module's own state do NOT multiply: they
 * belong to the Move, and both hosts read them from the tree the module was
 * installed into.
 */
export const STOCK_ROOT = '/data/UserData/schwung';
export const DAVEBOX_ROOT = '/data/UserData/daveboxSA';
/* The tree this module was installed into: the module, the daemon, the config
 * and the heartbeat all live here, whichever host is running. */
export const STATE_ROOT = STOCK_ROOT;

/* Where the shared copy lives, for every module to import. */
export const SHARED_DIR = STATE_ROOT + '/shared/wifi_midi';
export const SHARED_JS = STATE_ROOT + '/shared/wifi_midi.mjs';
/* One config for the whole device, so every module sees the same peer. */
export const CONFIG_PATH = STATE_ROOT + '/config/wifi_midi.json';
export const SOCKET_PATH = '/tmp/schwung-wifi-midi.sock';
/* The port published in the SRV record: the daemon listens here (data +1). */
export const LISTEN_PORT = 5006;
export const DEFAULT_PEER_PORT = 5004;
export const DEFAULT_NAME = 'Ableton-Move';

const BRIDGE_PY = SHARED_DIR + '/rtp_midi_bridge.py';
const ADVERTISE_PY = SHARED_DIR + '/mdns_advertise.py';
/* Started by Schwung's boot script, so the session exists before any module.
 * Publish it with the rest: the module is what installs the shared tree. */
const START_PY = SHARED_DIR + '/start.py';
/* Schwung starts its sidecars from this script before exec'ing MoveOriginal.
 * The session has to exist before any module opens, so install() adds a hook
 * here - once, and only if the script has the exec line it is anchored to. */
const ENTRY_NAME = '/schwung-entry.sh';
const ENTRY_ANCHOR = 'exec env LD_PRELOAD=schwung-shim.so /opt/move/MoveOriginal';
/* A standalone host never runs that script: its session starts from the
 * launcher below, which is the only hook such a host offers. */
const LAUNCH_NAME = '/launch-standalone.sh';
const LAUNCH_ANCHOR = "setsid bash -c '";
const ENTRY_MARK = 'wifi_midi/start.py';
/* A tree that can host modules, judged by the settings page every host ships. */
function isHostRoot(root) {
    if (typeof host_file_exists !== 'function') return root === STOCK_ROOT;
    try {
        return !!host_file_exists(root + '/shared/settings-schema.json');
    } catch (e) {
        return false;
    }
}

/** Every Schwung tree on this Move, the installed one first. */
export function hostRoots() {
    const found = [STOCK_ROOT, DAVEBOX_ROOT].filter(isHostRoot);
    return found.length ? found : [STOCK_ROOT];
}

/*
 * The tree of the host running this module. dAVEBOx exports DBX_DIR to
 * everything it starts, which is the only way a module can tell the two apart:
 * the imports above are absolute and work under either host.
 */
export function currentRoot() {
    let fromEnv = '';
    if (typeof std.getenv === 'function') {
        try { fromEnv = String(std.getenv('DBX_DIR') || '').trim(); } catch (e) { fromEnv = ''; }
    }
    fromEnv = fromEnv.replace(/\/+$/, '');
    const roots = hostRoots();
    return fromEnv && roots.indexOf(fromEnv) >= 0 ? fromEnv : roots[0];
}

/* What a single host owns: its settings page, its switch and its module trees. */
function settingsPath(root) { return root + '/shadow_config.json'; }
function schemaPath(root) { return root + '/shared/settings-schema.json'; }
function chainFxDir(root) { return root + '/modules/midi_fx/wifi-midi'; }
function toolDir(root) { return root + '/modules/tools/wifi-midi'; }

/* The daemon's lock file is in /tmp, which the host's file API does not expose
 * to a module. What a module can read is this heartbeat under /data, so that -
 * not the pid file - is how the UI learns the session is up. Reading the lock
 * file here made every check see a dead session: the status sat on Idle while a
 * healthy daemon was carrying notes, and each check spawned another client. */
const STATUS_PATH = STATE_ROOT + '/config/wifi_midi_status.json';
/* The daemon rewrites the heartbeat every 10 s; allow for a missed round. */
const HEARTBEAT_STALE_S = 30;
const PYTHON = '/usr/bin/python3';
/* Where the module side and the daemon record what they did. The module's
 * console goes to the host's log, which is almost always closed in the field;
 * these files are how a failure is diagnosed after the fact.
 *
 * The library writes its own log through host_write_file, not a shell: the
 * host's host_system_cmd is allowlisted and refuses what this needs, and it
 * failed silently, which is exactly how a broken session went undiagnosed. */
const LIB_LOG = '/data/UserData/schwung/config/wifi_midi.log';
const CLIENT_LOG = '/tmp/wifi_midi_client.log';
/* Touch this file to start the daemon with RTP_DEBUG=1 packet tracing. */
const DEBUG_FLAG = '/data/UserData/schwung/config/wifi_midi_debug';
/* How often to check that the daemon is still there, in UI ticks (~1 s each). */
const OWNER_CHECK_TICKS = 30;
/* After a failed start, wait this long before trying again. */
const RETRY_TICKS = 120;

/* Bump when the module glue changes in a way the log must be able to prove. */
const BUILD_TAG = 'v8';

const HEX = [];
for (let i = 0; i < 256; i++) HEX.push((i < 16 ? '0' : '') + i.toString(16));

/* Schwung's own settings store, of the host that is running. Its web Config
 * page (move.local:7700/config) writes it from the schema group install()
 * adds, so the switch and the peer port can be set with every other device
 * setting instead of inside a module. */
const SCHEMA_GROUP = 'network_midi';

let cfg = null;
let overrides = {};
let applied = { enabled: null, port: null };
let client = null;
let ticks = 0;
let lastCheck = 0;
let retryAt = 0;
/* The host ticks hundreds of times a second, so a session that comes up but
 * dies (or a spawn that does nothing) must not be retried on every tick: that
 * would fork a process storm. Wait out the daemon's own bind retry first. */
let spawnAt = 0;
const SPAWN_BACKOFF_TICKS = 700;

let logLines = 0;
let sentLines = 0;
let lastStatus = '';

/* Append one line to the library log. Bounded, so a long session cannot grow
 * the file without limit. */
function logLine(text) {
    if (typeof host_read_file !== 'function' || typeof host_write_file !== 'function') return;
    /* No line cap: the file is already trimmed to its last 80 lines on every
     * write. A cap here froze the log mid-incident, which hid what happened
     * afterwards - exactly when the log matters. */
    logLines++;
    const safe = String(text).replace(/\s+/g, ' ').slice(0, 180);
    try {
        const old = host_read_file(LIB_LOG) || '';
        const tail = String(old).split('\n').filter(Boolean).slice(-80);
        tail.push(`${logLines} ${safe}`);
        host_write_file(LIB_LOG, tail.join('\n') + '\n');
    } catch (e) { /* logging must never break sending */ }
}

/* What this host actually gives a module. The log has to say, because a
 * missing binding is otherwise indistinguishable from a session that is simply
 * not up yet. */
function capsText() {
    const ip = deviceIp();
    return 'caps popen=' + (typeof std.popen === 'function' ? 'yes' : 'NO')
        + ' sh=' + (typeof host_system_cmd === 'function' ? 'yes' : 'NO')
        + ' rw=' + (typeof host_read_file === 'function' ? 'yes' : 'NO')
        + '/' + (typeof host_write_file === 'function' ? 'yes' : 'NO')
        + ' ip=' + (ip || 'none');
}

/* --- config ---------------------------------------------------------------- */

function defaults() {
    return { enabled: 0, host: '', port: DEFAULT_PEER_PORT, name: DEFAULT_NAME };
}

function readConfigFile() {
    if (typeof host_file_exists !== 'function' || typeof host_read_file !== 'function') {
        return defaults();
    }
    let raw = '';
    try {
        if (!host_file_exists(CONFIG_PATH)) return defaults();
        raw = host_read_file(CONFIG_PATH) || '';
    } catch (e) {
        return defaults();
    }
    const out = defaults();
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            if (parsed.enabled !== undefined) out.enabled = parsed.enabled ? 1 : 0;
            if (typeof parsed.host === 'string') out.host = parsed.host;
            if (typeof parsed.port === 'number') out.port = parsed.port;
            if (typeof parsed.name === 'string' && parsed.name.trim()) out.name = parsed.name.trim();
        }
    } catch (e) {
        /* a half-written file is not a reason to stop sending notes */
    }
    return out;
}

/* What the running host's Config page says. Only the keys it actually sets
 * win, so a Move that never touched that page keeps using this module's own
 * values - and the other host's switch is never consulted, because it is not
 * a setting anybody changed while this host was running. */
function readSchwungSettings() {
    const out = {};
    if (typeof host_file_exists !== 'function' || typeof host_read_file !== 'function') return out;
    const path = settingsPath(currentRoot());
    try {
        if (!host_file_exists(path)) return out;
        const parsed = JSON.parse(host_read_file(path) || '{}');
        if (typeof parsed.wifi_midi_enabled === 'boolean') out.enabled = parsed.wifi_midi_enabled ? 1 : 0;
        const port = Math.round(Number(parsed.wifi_midi_port));
        if (Number.isFinite(port) && port > 0) out.port = Math.min(Math.max(port, 1), 65534);
    } catch (e) {
        /* the manager may be writing the file; keep the last good values */
    }
    return out;
}

function loadAll() {
    const next = readConfigFile();
    overrides = readSchwungSettings();
    if (overrides.enabled !== undefined) next.enabled = overrides.enabled;
    if (overrides.port !== undefined) next.port = overrides.port;
    cfg = next;
    return cfg;
}

/** The live config object; mutate it and call save(). */
export function config() {
    if (!cfg) loadAll();
    return cfg;
}

/** Re-read both files, e.g. after the web page changed a setting. */
export function reload() {
    return loadAll();
}

export function save() {
    if (typeof host_write_file !== 'function') return false;
    try {
        host_write_file(CONFIG_PATH, JSON.stringify(config()));
        return true;
    } catch (e) {
        return false;
    }
}

/*
 * Take over a module's old private WiFi settings the first time the shared
 * config is created, so an upgrade does not lose the peer address.
 */
export function seed(previous) {
    if (typeof host_file_exists !== 'function' || host_file_exists(CONFIG_PATH)) return false;
    if (!previous || typeof previous !== 'object') return false;
    const next = defaults();
    if (previous.enabled) next.enabled = 1;
    if (typeof previous.host === 'string') next.host = previous.host;
    if (typeof previous.port === 'number') next.port = previous.port;
    cfg = next;
    return save();
}

/* --- install --------------------------------------------------------------- */

/* Publish one file through the host's own file API: the shell is allowlisted
 * and would refuse this. Both files are text, and a copy that already matches is
 * left untouched so a module reload does not rewrite 30 KB every time. */
function publishFile(source, target) {
    if (typeof host_read_file !== 'function' || typeof host_write_file !== 'function') return false;
    try {
        const body = host_read_file(source);
        if (typeof body !== 'string' || !body) return false;
        const current = typeof host_file_exists === 'function' && host_file_exists(target)
            ? (host_read_file(target) || '') : '';
        if (current === body) return true;
        return !!host_write_file(target, body);
    } catch (e) {
        return false;
    }
}

/*
 * Put the Network MIDI group on a host's Config page, where every other device
 * setting lives. Additive and idempotent: the group is appended once, and a
 * host update that replaces settings-schema.json gets it back on the next load.
 * Every tree gets it, so the page looks the same under both hosts.
 */
function ensureSchemaGroup(root) {
    if (typeof host_file_exists !== 'function' || typeof host_read_file !== 'function'
        || typeof host_write_file !== 'function') return false;
    const path = schemaPath(root);
    try {
        if (!host_file_exists(path)) return false;
        const schema = JSON.parse(host_read_file(path) || '[]');
        if (!Array.isArray(schema)) return false;
        if (schema.some((group) => group && group.id === SCHEMA_GROUP)) return true;
        schema.push({
            id: SCHEMA_GROUP,
            label: 'Network MIDI',
            items: [
                { key: 'wifi_midi_enabled', label: 'WiFi MIDI', type: 'bool' },
                { key: 'wifi_midi_port', label: 'Peer Port', type: 'int', min: 1024, max: 65534, step: 1 }
            ]
        });
        host_write_file(path, JSON.stringify(schema, null, 2) + '\n');
        return true;
    } catch (e) {
        return false;
    }
}

/*
 * Publish the daemon and this library in the shared tree, so any module can
 * import them. Safe to call on every load: files are compared first, and a
 * module that is already importing this file keeps the copy it loaded.
 */
/* The chain effect is a native dsp.so, and the host's file API is text-only —
 * a binary read comes back mangled — so this copy is one shell command. It is
 * the same popen the daemon restart uses and the only exec install needs. */
function publishChainFx(sourceDir, root) {
    const from = sourceDir + '/midi_fx/wifi-midi';
    const to = chainFxDir(root);
    if (typeof host_file_exists === 'function') {
        try { if (!host_file_exists(from + '/dsp.so')) return 'not packaged'; } catch (e) { /* try anyway */ }
    }
    if (typeof host_ensure_dir === 'function') {
        try { host_ensure_dir(to); } catch (e) { /* already there */ }
    }
    const copied = runShell(`cp -f ${from}/dsp.so ${from}/module.json ${from}/help.json ${to}/`);
    return copied ? 'ok' : 'failed';
}

/*
 * List the module in a host's own tools tree. Schwung scans
 * <root>/modules/tools, so a tree this module was not installed into has to be
 * given a link to it - which is exactly how dAVEBOx gets every other tool.
 */
function ensureToolLink(root, sourceDir) {
    const target = toolDir(root);
    if (target === sourceDir) return 'self';
    if (typeof host_file_exists === 'function') {
        try { if (host_file_exists(target + '/module.json')) return 'present'; } catch (e) { /* make it */ }
    }
    return runShell(`ln -sfn ${sourceDir} ${target}`) ? 'linked' : 'failed';
}

/* The block is plain sh, guarded on the launcher existing, so it does nothing
 * when WiFi MIDI has never been installed and everything when it has. */
function bootHookBlock() {
    return '# Shared WiFi MIDI session: started here rather than in a module, so a\n'
        + '# peer keeps seeing the Move with no module open. The launcher reads the\n'
        + '# Config page switch, does nothing when WiFi MIDI is off, and is safe to\n'
        + '# run on every boot (it only starts a daemon when none answers).\n'
        + 'WIFI_MIDI_START="$SCHWUNG_DIR/shared/wifi_midi/start.py"\n'
        + 'if [ -f "$WIFI_MIDI_START" ]; then\n'
        + '    /usr/bin/python3 "$WIFI_MIDI_START" >>"$SCHWUNG_DIR/wifi_midi-boot.log" 2>&1 &\n'
        + 'fi\n\n';
}

/* The same start for a standalone host, which boots its own tree and never runs
 * the hook above. The block ships as its own file because it is identical in
 * every tree - the launcher derives the tree from the binary it launches, so
 * one copy serves both - and because start.py inserts the very same file at
 * boot, without a module ever loading. */
const HOOK_FILE = 'standalone-hook.sh';

function launchHookBlock(sourceDir) {
    if (typeof host_read_file !== 'function') return '';
    try {
        const body = host_read_file(sourceDir + '/' + HOOK_FILE);
        if (typeof body !== 'string' || !body.trim()) return '';
        return body.replace(/\s*$/, '') + '\n\n';
    } catch (e) {
        return '';
    }
}

/* Add the hook to Schwung's boot script. Idempotent by the marker, and it
 * refuses to touch a script whose exec line it cannot find rather than guessing
 * where the block belongs - this is the file the Move boots through. */
function ensureEntryHook(root) {
    const scriptPath = root + ENTRY_NAME;
    if (typeof host_read_file !== 'function' || typeof host_write_file !== 'function') return 'no file api';
    let script = '';
    try { script = host_read_file(scriptPath) || ''; } catch (e) { return 'no entry script'; }
    if (!script) return 'no entry script';
    if (script.indexOf(ENTRY_MARK) >= 0) return 'present';
    const anchor = script.lastIndexOf(ENTRY_ANCHOR);
    if (anchor < 0) return 'no exec anchor';
    /* Written once, so the host edit can always be undone. */
    try {
        const backup = scriptPath + '.bak';
        if (typeof host_file_exists === 'function' && !host_file_exists(backup)) {
            host_write_file(backup, script);
        }
    } catch (e) { /* the hook matters more than the backup */ }
    const patched = script.slice(0, anchor) + bootHookBlock() + script.slice(anchor);
    try {
        return host_write_file(scriptPath, patched) ? 'added' : 'write failed';
    } catch (e) {
        return 'write failed';
    }
}

/* The standalone host's only hook: the launcher its sessions start through. */
function ensureLaunchHook(sourceDir, root) {
    const scriptPath = root + LAUNCH_NAME;
    if (typeof host_read_file !== 'function' || typeof host_write_file !== 'function') return 'no file api';
    let script = '';
    try { script = host_read_file(scriptPath) || ''; } catch (e) { return 'no launcher'; }
    if (!script) return 'no launcher';
    if (script.indexOf(ENTRY_MARK) >= 0) return 'present';
    const anchor = script.lastIndexOf(LAUNCH_ANCHOR);
    if (anchor < 0) return 'no launch anchor';
    const block = launchHookBlock(sourceDir);
    if (!block) return 'no hook file';
    try {
        const backup = scriptPath + '.bak';
        if (typeof host_file_exists === 'function' && !host_file_exists(backup)) {
            host_write_file(backup, script);
        }
    } catch (e) { /* the hook matters more than the backup */ }
    const patched = script.slice(0, anchor) + block + script.slice(anchor);
    try {
        return host_write_file(scriptPath, patched) ? 'added' : 'write failed';
    } catch (e) {
        return 'write failed';
    }
}

export function install(sourceDir) {
    if (!sourceDir) {
        logLine('install: no source dir');
        return false;
    }
    const roots = hostRoots();
    const schemas = roots.filter((root) => ensureSchemaGroup(root)).length;
    if (typeof host_ensure_dir === 'function') {
        try { host_ensure_dir(SHARED_DIR); } catch (e) { /* already there */ }
    }
    const copied = [
        publishFile(sourceDir + '/rtp_midi_bridge.py', BRIDGE_PY),
        publishFile(sourceDir + '/mdns_advertise.py', ADVERTISE_PY),
        publishFile(sourceDir + '/wifi_midi_start.py', START_PY),
        publishFile(sourceDir + '/' + HOOK_FILE, SHARED_DIR + '/' + HOOK_FILE),
        publishFile(sourceDir + '/wifi_midi.mjs', SHARED_JS)
    ];
    /* The tag says which build the module host actually loaded: a host that
     * caches an imported module keeps running the old file, and that is
     * indistinguishable from a code bug without it. */
    /* The four tracks reach WiFi MIDI through this effect, so a normal install
     * has to put it in the chain's tree as well as publish the daemon - and the
     * chain of every host has its own tree. */
    const chain = roots.map((root) => publishChainFx(sourceDir, root)).join(',');
    const listed = roots.map((root) => ensureToolLink(root, sourceDir)).join(',');
    const boot = roots.map((root) => ensureEntryHook(root) + '/' + ensureLaunchHook(sourceDir, root)).join(',');
    logLine(`install ${copied.filter(Boolean).length}/${copied.length} ${BUILD_TAG} ${capsText()} roots=${roots.length}`
        + ` schema=${schemas} chain=${chain} listed=${listed} boot=${boot}`);
    logLine(beatText());
    return copied.every(Boolean);
}

/* --- daemon + client ------------------------------------------------------- */

function isValidIpv4(host) {
    if (!/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host)) return false;
    return host.split('.').every((part) => Number(part) <= 255);
}

function peerPort() {
    const port = Math.round(Number(config().port));
    if (!Number.isFinite(port)) return DEFAULT_PEER_PORT;
    return Math.min(Math.max(port, 1), 65534);
}

function instanceName() {
    /* The name goes on a command line and into a DNS record: no spaces. */
    const name = String(config().name || DEFAULT_NAME).replace(/\s+/g, '-');
    return name.slice(0, 63) || DEFAULT_NAME;
}

/* The daemon's last heartbeat, or null when there is none to read. Nothing in
 * it is trusted: a half-written or foreign file is simply not a session. */
function heartbeat() {
    if (typeof host_read_file !== 'function') return null;
    try {
        const raw = host_read_file(STATUS_PATH);
        if (!raw) return null;
        const beat = JSON.parse(raw);
        if (!beat || typeof beat !== 'object') return null;
        const pid = Math.round(Number(beat.pid));
        const ts = Math.round(Number(beat.ts));
        if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ts)) return null;
        return { pid, ts, open: !!beat.open,
            peer: typeof beat.peer === 'string' ? beat.peer : '',
            ip: typeof beat.ip === 'string' ? beat.ip : '' };
    } catch (e) {
        return null;
    }
}

function ownerPid() {
    const beat = heartbeat();
    return beat ? beat.pid : 0;
}

/* What this host actually shows of the session, for the log. "No daemon" and
 * "this host will not let me read the heartbeat" look identical from outside
 * and need different fixes, so the log has to say which one it is. */
function beatText() {
    if (typeof host_read_file !== 'function') return 'beat no-read-api';
    let raw;
    try {
        raw = host_read_file(STATUS_PATH);
    } catch (e) {
        return 'beat read threw: ' + e;
    }
    if (raw === null || raw === undefined) return 'beat null';
    const beat = heartbeat();
    if (!beat) return 'beat unparsed len=' + String(raw).length;
    return 'beat pid=' + beat.pid + ' age=' + (Math.round(Date.now() / 1000) - beat.ts)
        + ' open=' + (beat.open ? 1 : 0);
}

/** True while a daemon is rewriting the heartbeat: it holds the session. */
export function isLive() {
    const beat = heartbeat();
    if (!beat) return false;
    /* A clock that stepped backwards only makes the beat look newer. */
    return Math.round(Date.now() / 1000) - beat.ts <= HEARTBEAT_STALE_S;
}

/* The pid worth signalling: only while the heartbeat is fresh. A stale one
 * names a pid that may since have been handed to something else - after a
 * reboot the kernel reuses low pids - so killing it would hit a stranger. */
function livePid() {
    return isLive() ? ownerPid() : 0;
}

function closeClient() {
    if (!client) return;
    try { client.close(); } catch (e) { /* already gone */ }
    client = null;
}

/* The host's popen may or may not use a shell, so every child is started
 * through /bin/sh explicitly: the environment prefix and the stderr redirect
 * have to work either way. */
function shell(command) {
    return `/bin/sh -c '${command}'`;
}

function debugEnabled() {
    if (typeof host_file_exists !== 'function') return false;
    try { return !!host_file_exists(DEBUG_FLAG); } catch (e) { return false; }
}

/* One popen, not two: the client starts the daemon when none is running, so
 * a host that allows a module a single child still gets the shared session. */
function spawnClient() {
    if (typeof std.popen !== 'function') return false;
    const host = isValidIpv4(config().host) ? config().host : '-';
    /* The daemon inherits the root of the host that started it, so its switch
     * poll looks at the page the user can actually see. */
    const command = shell(`WIFI_MIDI_ROOT=${currentRoot()} ${debugEnabled() ? 'RTP_DEBUG=1 ' : ''}`
        + `exec ${PYTHON} ${BRIDGE_PY} `
        + `--client ${SOCKET_PATH} --serve ${host} ${peerPort()} ${instanceName()} ${LISTEN_PORT} `
        + `2>>${CLIENT_LOG}`);
    try {
        client = std.popen(command, 'w');
    } catch (e) {
        client = null;
        logLine(`client spawn threw: ${e}`);
        return false;
    }
    if (!client) {
        logLine('client spawn returned no handle');
        return false;
    }
    logLine(`client up: root=${currentRoot()} host=${host} port=${peerPort()} name=${instanceName()}`);
    return true;
}

/** Bring the session up now (idempotent). */
export function ensure() {
    if (!config().enabled) return false;
    if (ticks < retryAt || ticks < spawnAt) return false;
    /* A host gives no way to ask whether a child is still alive, and a child
     * that has exited leaves its handle non-null. That stale handle used to
     * block every later spawn, so a session that died while the module was
     * only ticking could never come back. The daemon - not this client - owns
     * the peer, so dropping the handle costs nothing. */
    if (!isLive()) closeClient();
    if (!client && !spawnClient()) {
        retryAt = ticks + RETRY_TICKS;
        return false;
    }
    spawnAt = ticks + SPAWN_BACKOFF_TICKS;
    return true;
}

/** Run from the module's tick: follows Schwung's settings and keeps us live. */
export function tick() {
    ticks++;
    /* Between the periodic checks there is nothing to do. In particular this
     * must not spawn a client: the host ticks hundreds of times a second, and
     * a spawn here replaced the client - and its pipe - on every one of them. */
    if (applied.enabled !== null && ticks - lastCheck < OWNER_CHECK_TICKS) {
        return;
    }
    lastCheck = ticks;
    loadAll();
    /* Record every change of the Status row, with what the module can see. */
    const seen = statusText();
    if (seen !== lastStatus) {
        lastStatus = seen;
        logLine(`status ${seen} ${beatText()}`);
    }
    const wantEnabled = !!config().enabled;
    const wantPort = peerPort();
    if (applied.enabled !== wantEnabled || applied.port !== wantPort) {
        logLine(`reconcile enabled=${wantEnabled} port=${wantPort} applied=${applied.enabled}/${applied.port}`);
    }

    if (applied.port !== null && applied.port !== wantPort) {
        /* A new peer port is a new command line: restart the session. */
        applied.port = wantPort;
        if (wantEnabled) {
            restart();
            return;
        }
    }
    if (applied.enabled !== wantEnabled) {
        applied.enabled = wantEnabled;
        if (wantEnabled) start();
        else stop();
        return;
    }
    if (!wantEnabled) return;

    /* The daemon died (or schwung restarted). ensure() decides whether it may
     * start yet and only then drops this module's client, so waiting out the
     * backoff does not leave the pipe dead for no reason. While the session is
     * up, no client is started from here at all: send() attaches one when a
     * note actually needs it. */
    if (!isLive()) ensure();
}

/** Send one MIDI message (status byte with channel, data1, data2). */
export function send(status, data1, data2) {
    if (!config().enabled) return false;
    if (!client) {
        if (!ensure()) return false;
    }
    const line = HEX[status & 0xff] + HEX[data1 & 0x7f] + HEX[data2 & 0x7f] + '\n';
    try {
        client.puts(line);
        client.flush();
        /* Trace a few, not every note: enough to prove the pipe is moving. */
        sentLines++;
        if (sentLines <= 5 || sentLines % 50 === 0) logLine(`sent #${sentLines} ${line.trim()}`);
        return true;
    } catch (e) {
        /* A dead client shows up as a write error; reattach on the next event. */
        logLine(`send failed: ${e}`);
        closeClient();
        return false;
    }
}

/* Run a short command to completion, e.g. to kill the daemon. popen is the
 * only exec the host gives a module; host_system_cmd is allowlisted and would
 * refuse. */
function runShell(command) {
    if (typeof std.popen !== 'function') return false;
    let child = null;
    try {
        child = std.popen(shell(command), 'w');
    } catch (e) {
        logLine(`shell failed: ${e}`);
        return false;
    }
    if (!child) return false;
    try { child.close(); } catch (e) { /* already gone */ }
    return true;
}

/* Remember what the running session was started with, so tick() can tell an
 * edit in either config from the state it is already serving. */
function markApplied() {
    /* Booleans, because tick() compares these to !!enabled. Storing 1 here
     * made every check look like a change, which restarted the session every
     * 30 ticks and left a chain of daemons killing each other on the peer. */
    applied = { enabled: !!config().enabled, port: peerPort() };
}

export function start() {
    config().enabled = 1;
    save();
    retryAt = 0;
    spawnAt = 0;
    markApplied();
    logLine('start');
    return ensure();
}

/** Restart the shared session, e.g. after the peer address changed. */
export function restart() {
    logLine(`restart port=${peerPort()}`);
    closeClient();
    const pid = livePid();
    if (pid > 0) runShell(`kill ${pid} 2>/dev/null`);
    retryAt = 0;
    spawnAt = 0;
    markApplied();
    return ensure();
}

/** Turn WiFi MIDI off everywhere: the session is the daemon's, so kill it. */
export function stop() {
    logLine('stop');
    config().enabled = 0;
    save();
    closeClient();
    markApplied();
    const pid = livePid();
    if (pid > 0) runShell(`kill ${pid} 2>/dev/null`);
}

/*
 * Leave the session to its next user: close this module's pipe, keep the
 * daemon. Called when a module unloads, so a switch to another module (or a
 * reload) does not send the peer BY.
 */
export function detach() {
    logLine('detach');
    closeClient();
}

/* --- status ---------------------------------------------------------------- */

export function deviceIp() {
    if (typeof host_get_device_ip === 'function') {
        try {
            const own = host_get_device_ip() || '';
            if (own) return own;
        } catch (e) { /* fall through to the session */ }
    }
    /* A standalone host (dAVEBOx SA) has no host_get_device_ip. The daemon
     * advertises on an address it has to know anyway, so the heartbeat carries
     * it - and it is the address a peer can actually reach. */
    const beat = heartbeat();
    return beat && beat.ip ? beat.ip : '';
}

export function statusText() {
    if (!config().enabled) return 'Off';
    if (isLive()) return 'Live';
    /* No popen means no daemon, ever: say so instead of a timeless 'Idle'. */
    if (typeof std.popen !== 'function') return 'No exec';
    if (!isValidIpv4(config().host)) return 'Listen';
    /* A heartbeat exists but stopped: the session started and then died, which
     * is a different fault from one that never started. */
    if (ownerPid() > 0) return 'Dead';
    return 'Idle';
}

/* --- menu items ------------------------------------------------------------ */

/*
 * Ready-made rows for a module's own settings page, so every module shows the
 * same shared config. editHost is the module's IP text entry; onChange lets it
 * redraw or save whatever else it keeps.
 *
 * When Schwung's Config page owns the switch or the port, that row is shown
 * read-only here (flagged readOnly) instead of offering a second control that
 * the page would immediately override.
 */
export function items(options = {}) {
    const editHost = options.editHost;
    const onChange = options.onChange;
    const changed = () => { if (typeof onChange === 'function') onChange(); };
    const onOff = () => (config().enabled ? 'On' : 'Off');
    const toggle = overrides.enabled !== undefined
        ? { ...createValue('WiFi MIDI', { get: onOff, set: () => {} }), readOnly: true }
        : createToggle('WiFi MIDI', {
            get: () => (config().enabled ? 1 : 0),
            set: (v) => { if (v) start(); else stop(); changed(); }
        });
    const port = overrides.port !== undefined
        ? { ...createValue('Port', { get: () => config().port, set: () => {} }), readOnly: true }
        : createValue('Port', {
            get: () => config().port,
            set: (v) => {
                config().port = Math.min(Math.max(Math.round(v), 1), 65534);
                save();
                /* The peer port is a command line argument: restart to apply. */
                restart();
                changed();
            },
            min: 1,
            max: 65534,
            step: 1
        });
    return [
        toggle,
        createValue('Host', {
            get: () => config().host || '(none)',
            set: () => { if (typeof editHost === 'function') editHost(); }
        }),
        port,
        createValue('Status', { get: () => statusText(), set: () => {} }),
        createValue('Move IP', { get: () => deviceIp() || '(no wifi)', set: () => {} })
    ];
}
