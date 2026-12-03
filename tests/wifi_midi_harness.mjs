/*
 * Runs src/wifi_midi.mjs with fake host_* hooks, so the glue that only exists
 * on the Move (config file, popen, pid check) can be checked on the Mac.
 *
 * The fake host mirrors the device: host_system_cmd does NOT exist (the real
 * one is allowlisted and refuses these commands), so anything the library needs
 * must go through read/write/popen.
 */
const LIB = process.argv[2];
const files = new Map();
const popens = [];
let alive = new Set();
let nextPid = 4000;

globalThis.host_file_exists = (path) => {
  if (path.startsWith('/proc/')) {
    const pid = Number(path.split('/')[2]);
    return alive.has(pid);
  }
  return files.has(path);
};
globalThis.host_read_file = (path) => (files.has(path) ? files.get(path) : null);
globalThis.host_write_file = (path, text) => { files.set(path, text); return true; };
globalThis.host_ensure_dir = (path) => { files.set(path + '/.dir', ''); return true; };
globalThis.host_get_device_ip = () => '192.168.4.79';

const STATUS = '/data/UserData/schwung/config/wifi_midi_status.json';
const beatPid = () => {
  try { return JSON.parse(files.get(STATUS)).pid; } catch (e) { return 0; }
};
function daemonDies() { alive.clear(); files.delete(STATUS); }
function beat(pid, ageSeconds = 0) {
  files.set(STATUS, JSON.stringify({
    pid, ts: Math.floor(Date.now() / 1000) - ageSeconds, open: true, peer: '192.168.4.74'
  }));
}

/* The environment a host gives its modules. dAVEBOx exports DBX_DIR, and that
 * is the only way the library can tell the two Schwung trees apart. */
const env = {};

const std = {
  getenv(key) { return env[key]; },
  popen(command) {
    const child = {
      command,
      lines: [],
      puts(line) { this.lines.push(line); },
      flush() {},
      close() { this.closed = true; }
    };
    const kill = command.match(/kill (\d+)/);
    if (kill) {
      const pid = Number(kill[1]);
      alive.delete(pid);
      /* A killed daemon stops rewriting its heartbeat, so it goes away with it. */
      if (beatPid() === pid) files.delete(STATUS);
    }
    /* The client starts the daemon when none is running, so a client popen is
     * also what makes the heartbeat appear. */
    if (command.includes('--client')) {
      const pid = nextPid++;
      alive.add(pid);
      beat(pid);
    }
    popens.push(child);
    return child;
  }
};
globalThis.__std = std;

const source = await Bun.file(LIB).text();
const patched = source
  .replace(/^import \{ createToggle, createValue \}.*$/m,
    'const createToggle=(label,o)=>({label,type:"toggle",...o}); const createValue=(label,o)=>({label,type:"value",...o});')
  .replace(/^import \* as std from 'std';$/m, 'const std = globalThis.__std;')
  .replace(/^export /gm, '')
  + '\nreturn { config, install, seed, tick, send, start, stop, detach, ensure, restart, statusText, items, isLive, save, currentRoot, hostRoots };';

const api = new Function('globalThis', patched)(globalThis);

const failures = [];
function check(name, ok, detail = '') {
  if (ok) console.log(`   ok  ${name}`);
  else { console.log(`   FAIL ${name} ${detail}`); failures.push(name); }
}

const SOURCE = '/data/UserData/schwung/modules/tools/wifi-midi';
const SHARED = '/data/UserData/schwung/shared/wifi_midi';
const LIB_LOG = '/data/UserData/schwung/config/wifi_midi.log';

/* What the module directory ships, as far as the library is concerned. The
 * launcher hook is the real file: the checks below run it. */
for (const name of ['rtp_midi_bridge.py', 'mdns_advertise.py', 'wifi_midi_start.py', 'wifi_midi.mjs']) {
  files.set(`${SOURCE}/${name}`, `# ${name} source\n`);
}
const HOOK_SOURCE = await Bun.file(new URL('../src/standalone-hook.sh', import.meta.url)).text();
files.set(`${SOURCE}/standalone-hook.sh`, HOOK_SOURCE);
for (const name of ['dsp.so', 'module.json', 'help.json']) {
  files.set(`${SOURCE}/midi_fx/wifi-midi/${name}`, `# ${name}\n`);
}
/* Schwung's boot script, as shipped: one exec line, which the hook anchors to. */
const ENTRY = '/data/UserData/schwung/schwung-entry.sh';
const ENTRY_ORIGINAL = '#!/bin/sh\nSCHWUNG_DIR="/data/UserData/schwung"\n\n'
  + 'exec env LD_PRELOAD=schwung-shim.so /opt/move/MoveOriginal\n';
files.set(ENTRY, ENTRY_ORIGINAL);


console.log('scenario: shared library glue');

check('the fake host has no host_system_cmd, like the device', typeof host_system_cmd === 'undefined');
api.install(SOURCE);
check('install publishes the bridge', files.get(`${SHARED}/rtp_midi_bridge.py`) === '# rtp_midi_bridge.py source\n',
  JSON.stringify([...files.keys()]));
check('install publishes the advertiser and the library',
  files.has(`${SHARED}/mdns_advertise.py`) && files.has('/data/UserData/schwung/shared/wifi_midi.mjs'));
const firstLog = files.get(LIB_LOG) || '';
check('the library log is written through the file API', firstLog.includes('install 5/5'), JSON.stringify(firstLog));
check('install publishes the boot launcher next to the daemon', files.has(`${SHARED}/start.py`), JSON.stringify([...files.keys()]));
check('install publishes the launcher hook with the daemon',
  files.get(`${SHARED}/standalone-hook.sh`) === HOOK_SOURCE, JSON.stringify([...files.keys()]));
check('install copies the chain effect into the chain tree',
  popens.some((p) => String(p.command).includes('midi_fx/wifi-midi')),
  JSON.stringify(popens.map((p) => p.command)));
const hooked = files.get(ENTRY) || '';
check('install adds the boot hook', hooked.includes('wifi_midi/start.py'), hooked);
check('the hook sits before the exec line',
  hooked.indexOf('wifi_midi/start.py') < hooked.indexOf('exec env LD_PRELOAD'), hooked);
check('the exec line is still there exactly once',
  (hooked.match(/exec env LD_PRELOAD/g) || []).length === 1, hooked);
check('the untouched script was backed up',
  files.get(`${ENTRY}.bak`) === ENTRY_ORIGINAL, files.get(`${ENTRY}.bak`));
api.install(SOURCE);
check('installing again leaves the entry script byte-identical', files.get(ENTRY) === hooked, files.get(ENTRY));
check('installing again does not duplicate the hook',
  (files.get(ENTRY).match(/wifi_midi\/start\.py/g) || []).length === 1, files.get(ENTRY));
/* A script whose exec line was rewritten must be left alone. */
check('a script with no anchor is left alone',
  (files.set(ENTRY, '#!/bin/sh\necho hi\n'), api.install(SOURCE), files.get(ENTRY) === '#!/bin/sh\necho hi\n'), files.get(ENTRY));
files.set(ENTRY, hooked);

check('the log records what the host actually provides',
  firstLog.includes('caps popen=yes') && firstLog.includes('sh=NO') && firstLog.includes('ip=192.168.4.79'), firstLog);

api.seed({ enabled: 1, host: '192.168.4.74', port: 5004 });
const saved = JSON.parse(files.get('/data/UserData/schwung/config/wifi_midi.json'));
check('seed writes the shared config', saved.host === '192.168.4.74' && saved.port === 5004 && saved.enabled === 1,
  JSON.stringify(saved));
check('seed does not overwrite an existing config',
  (api.seed({ host: '10.0.0.1' }), JSON.parse(files.get('/data/UserData/schwung/config/wifi_midi.json')).host === '192.168.4.74'));

/* install() also spawns one shell copy (the chain effect), so the tick
 * assertion counts only what tick adds. */
const spawnsBeforeTick = popens.length;
api.tick();
const clients = () => popens.filter((c) => c.command.includes('--client'));
check('tick starts one child, and it is the client', popens.length === spawnsBeforeTick + 1 && clients().length === 1,
  JSON.stringify(popens.map((p) => p.command)));
check('the child carries the peer, port, name and socket',
  clients()[0].command.includes('--client /tmp/schwung-wifi-midi.sock --serve 192.168.4.74 5004 Ableton-Move 5006'),
  clients()[0].command);
check('status reads Live', api.statusText() === 'Live', api.statusText());

api.send(0x90, 60, 100);
check('send writes a hex MIDI line to the client', clients().pop().lines[0] === '903c64\n',
  JSON.stringify(clients().pop().lines));
check('the log traces the first message', (files.get(LIB_LOG) || '').includes('sent #1 903c64'),
  files.get(LIB_LOG));

/* The daemon dies behind our back. Its client's writes then fail, so the
 * module has to drop that client and start a fresh one - but not on the very
 * next tick: the host ticks hundreds of times a second. */
daemonDies();
check('a dead session reads as not live', api.isLive() === false);
clients().pop().puts = () => { throw new Error('EPIPE'); };
check('send reports the failure instead of claiming delivery', api.send(0x90, 60, 100) === false);
const beforeStorm = clients().length;
for (let i = 0; i < 20; i++) api.tick();
check('a dead session does not respawn on every tick', clients().length === beforeStorm,
  `${beforeStorm} -> ${clients().length}`);
for (let i = 0; i < 800; i++) api.tick();
check('the session comes back once the backoff has passed', clients().length === beforeStorm + 1,
  `${beforeStorm} -> ${clients().length}`);
check('the replacement still carries the peer settings',
  clients().pop().command.includes('--serve 192.168.4.74 5004 Ableton-Move 5006'));

/* The daemon dies while the module is only ticking. Nothing writes to the
 * client, so nothing reports the broken pipe: the dead child's handle is still
 * non-null and the host cannot say otherwise. This is the state that left the
 * Move showing Idle forever. */
files.set(LIB_LOG, '');
daemonDies();
/* The host cannot read /tmp, so a pid file there must never be mistaken for a
 * live session: that mismatch is what pinned the Move on Idle. */
files.set('/tmp/rtp_midi_bridge_5006.pid', '4242');
alive.add(4242);
check('a /tmp pid file is not a live session', api.isLive() === false, api.statusText());
files.delete('/tmp/rtp_midi_bridge_5006.pid');
alive.delete(4242);
const beforeIdleDeath = clients().length;
for (let i = 0; i < 900; i++) api.tick();
check('a session that dies while idle comes back on its own',
  clients().length === beforeIdleDeath + 1,
  `${beforeIdleDeath} -> ${clients().length} log=${files.get(LIB_LOG)}`);
check('and reports Live again', api.statusText() === 'Live', api.statusText());

/* A live session must not be restarted by the periodic check: that chain of
 * restarts is what made daemons take over from each other on the peer. */
files.set(LIB_LOG, '');
const beforeQuiet = clients().length;
for (let i = 0; i < 900; i++) api.tick();
check('a live session is not restarted by the periodic check', clients().length === beforeQuiet,
  `${beforeQuiet} -> ${clients().length}`);
check('and the log stays quiet while nothing changes',
  !(files.get(LIB_LOG) || '').includes('reconcile') && !(files.get(LIB_LOG) || '').includes('start'),
  files.get(LIB_LOG));

/* Note tracing has to keep working long after the first few messages. */
files.set(LIB_LOG, '');
for (let i = 0; i < 420; i++) api.send(0x90, 60, 100);
check('the log still records notes after hundreds of messages',
  (files.get(LIB_LOG) || '').includes('sent #400'), files.get(LIB_LOG));
check('and stays bounded', (files.get(LIB_LOG) || '').split('\n').filter(Boolean).length <= 82,
  String((files.get(LIB_LOG) || '').split('\n').filter(Boolean).length));

/* A client is attached lazily, so an idle module with a live session costs no
 * process: the periodic check must not start one, and a note still gets one. */
const beforeLazy = clients().length;
api.detach();
for (let i = 0; i < 900; i++) api.tick();
check('a live session starts no client from the periodic check', clients().length === beforeLazy,
  `${beforeLazy} -> ${clients().length}`);
const sentLazily = api.send(0x90, 60, 100);
check('but a note attaches one when it needs it',
  sentLazily === true && clients().length === beforeLazy + 1 && clients().pop().lines.pop() === '903c64\n',
  `${beforeLazy} -> ${clients().length}`);

/* A stale heartbeat names a pid a reboot may have reused: stopping must not
 * signal it. */
const stranger = 7777;
alive.add(stranger);
beat(stranger, 600);
api.stop();
check('stop does not kill a pid from a stale heartbeat', alive.has(stranger),
  JSON.stringify([...alive]));
check('stop does not even try', !popens.some((p) => p.command.includes(`kill ${stranger}`)));

/* A fresh heartbeat, by contrast, is exactly what may be stopped. */
api.start();
const liveAgain = beatPid();
alive.add(liveAgain);
api.restart();
check('restart kills a pid from a fresh heartbeat', liveAgain > 0 && !alive.has(liveAgain),
  `${liveAgain} in ${JSON.stringify([...alive])}`);

/* Turning it off kills the daemon and leaves the shared config off. */
const pidsBefore = [...alive];
api.stop();
check('stop kills the daemon through popen', popens.some((p) => /\/bin\/sh -c 'kill \d+/.test(p.command)),
  JSON.stringify(popens.slice(-1).map((p) => p.command)));
check('the daemon is really gone', pidsBefore.length > 0 && !api.isLive());
check('stop clears enabled', JSON.parse(files.get('/data/UserData/schwung/config/wifi_midi.json')).enabled === 0);
check('status reads Off', api.statusText() === 'Off', api.statusText());
check('send is a no-op while off', api.send(0x90, 60, 100) === false);

/* Port change has to restart the session on the new port. */
api.config().enabled = 1;
api.config().port = 5005;
const rows = api.items({ editHost: () => {} });
check('items exposes the five rows', rows.length === 5 && rows[0].label === 'WiFi MIDI' && rows[3].label === 'Status',
  JSON.stringify(rows.map((r) => r.label)));
const portRow = rows.find((r) => r.label === 'Port');
const beforePort = clients().length;
portRow.set(5005);
check('port change restarts on the new peer port',
  clients().length > beforePort && clients().pop().command.includes('--serve 192.168.4.74 5005 Ableton-Move 5006'),
  clients().pop().command);

/* The Schwung Config page owns the switch and the port when it sets them. */
files.set('/data/UserData/schwung/shared/settings-schema.json', '[]');
api.install(SOURCE);
const schema = JSON.parse(files.get('/data/UserData/schwung/shared/settings-schema.json'));
check('install adds the Network MIDI group to the schema',
  Array.isArray(schema) && schema.some((g) => g.id === 'network_midi'
    && g.items.some((i) => i.key === 'wifi_midi_enabled' && i.type === 'bool')), JSON.stringify(schema));

files.set('/data/UserData/schwung/shadow_config.json', JSON.stringify({ wifi_midi_enabled: true, wifi_midi_port: 5004 }));
const before = clients().length;
for (let i = 0; i < 31; i++) api.tick();
check('a port from Schwung restarts the session on it',
  clients().length > before && clients().pop().command.includes('--serve 192.168.4.74 5004 Ableton-Move 5006'),
  clients().pop().command);
const governed = api.items();
check('Schwung owns the switch and the port rows',
  governed[0].readOnly === true && governed[2].readOnly === true,
  JSON.stringify(governed.map((r) => [r.label, !!r.readOnly])));
check('the Host row stays editable', !governed[1].readOnly);

files.set('/data/UserData/schwung/shadow_config.json', JSON.stringify({ wifi_midi_enabled: false, wifi_midi_port: 5004 }));
for (let i = 0; i < 31; i++) api.tick();
check('turning it off in Schwung stops the daemon', !api.isLive());
files.set('/data/UserData/schwung/shadow_config.json', JSON.stringify({ wifi_midi_enabled: true, wifi_midi_port: 5004 }));
for (let i = 0; i < 31; i++) api.tick();
check('turning it back on in Schwung brings the session up', api.isLive());

/* A host without popen cannot ever hold a session; the Status row says so
 * instead of showing 'Idle' forever. */
const savedPopen = std.popen;
delete std.popen;
daemonDies();
check('a host without popen reports No exec', api.statusText() === 'No exec', api.statusText());
const beforeNoExec = clients().length;
for (let i = 0; i < 40; i++) api.tick();
check('a host without popen does not pretend to spawn', clients().length === beforeNoExec);
std.popen = savedPopen;

/* A pid that was claimed and then died reads differently from one that never
 * started: 'Dead' says the session came up and stopped. */
beat(9999, 600);
check('a dead session reports Dead', api.statusText() === 'Dead', api.statusText());
check('the log stayed bounded', (files.get(LIB_LOG) || '').split('\n').filter(Boolean).length <= 82,
  String((files.get(LIB_LOG) || '').split('\n').filter(Boolean).length));

/* --- dAVEBOx SA: a second Schwung tree on the same Move --------------------- */
/* The standalone host ships its own tree, boots its own launcher and reads its
 * own Config page. It must get the module listed, a hook that starts the
 * session, and its own switch - while the session itself stays one. */
console.log('scenario: dAVEBOx SA (standalone host)');

const DBX = '/data/UserData/daveboxSA';
const DBX_SCHEMA = `${DBX}/shared/settings-schema.json`;
const DBX_SETTINGS = `${DBX}/shadow_config.json`;
const DBX_LAUNCH = `${DBX}/launch-standalone.sh`;
const DBX_LAUNCH_ORIGINAL = '#!/bin/bash\nBINARY="$1"\nif [ -z "$BINARY" ]; then\n    exit 1\nfi\n\n'
  + "setsid bash -c 'echo \"$BINARY\"' _ \"$BINARY\" &\n";

const STOCK_LAUNCH = '/data/UserData/schwung/launch-standalone.sh';

files.set(DBX_SCHEMA, '[]');
files.set(DBX_LAUNCH, DBX_LAUNCH_ORIGINAL);
files.set(STOCK_LAUNCH, DBX_LAUNCH_ORIGINAL);
env.DBX_DIR = DBX;
files.set('/data/UserData/schwung/shadow_config.json', JSON.stringify({ wifi_midi_enabled: true, wifi_midi_port: 5004 }));

check('both Schwung trees are recognised as hosts',
  api.hostRoots().join(',') === `/data/UserData/schwung,${DBX}`, api.hostRoots().join(','));
check('the running host is the standalone tree', api.currentRoot() === DBX, api.currentRoot());
/* The rows follow the last settings read, which the periodic check does. */
for (let i = 0; i < 31; i++) api.tick();
check("the other tree's switch is not this host's setting", api.items()[0].readOnly !== true,
  JSON.stringify(api.items().map((r) => [r.label, !!r.readOnly])));

/* dAVEBOx has no host_get_device_ip: the address the daemon advertises on is
 * what the Move IP row shows there. */
const savedDeviceIp = globalThis.host_get_device_ip;
delete globalThis.host_get_device_ip;
files.set(STATUS, JSON.stringify({
  pid: 4242, ts: Math.floor(Date.now() / 1000), open: true, peer: '192.168.4.74', ip: '192.168.4.79'
}));
check('the Move IP comes from the heartbeat when the host has no device IP',
  api.items().find((r) => r.label === 'Move IP').get() === '192.168.4.79',
  JSON.stringify(api.items().map((r) => [r.label, r.get()])));
globalThis.host_get_device_ip = savedDeviceIp;

const spawnsBeforeDbx = popens.length;
api.install(SOURCE);
const dbxSchema = JSON.parse(files.get(DBX_SCHEMA));
check('the Network MIDI rows are added to the standalone Config page',
  dbxSchema.some((g) => g.id === 'network_midi' && g.items.some((i) => i.key === 'wifi_midi_enabled')),
  JSON.stringify(dbxSchema));
check('the tool is listed in the standalone tree',
  popens.some((p) => p.command.includes(`ln -sfn ${SOURCE} ${DBX}/modules/tools/wifi-midi`)),
  JSON.stringify(popens.slice(spawnsBeforeDbx).map((p) => p.command)));
check('the chain effect is published into the standalone chain tree',
  popens.some((p) => p.command.includes(`${DBX}/modules/midi_fx/wifi-midi`)
    && p.command.includes('cp -f')),
  JSON.stringify(popens.slice(spawnsBeforeDbx).map((p) => p.command)));
const dbxLaunch = files.get(DBX_LAUNCH) || '';
/* The inserted block, so the checks below can run the text that ships. */
const hookText = (script) => script.slice(script.indexOf('# Shared WiFi MIDI'),
  script.indexOf("setsid bash -c '"));
const hookRoot = (script, bin) => Bun.spawnSync(['/bin/sh', '-c',
  hookText(script) + '\nprintf "%s\\n" "$WIFI_MIDI_ROOT"\n', '_', bin]).stdout.toString().trim();

check('the standalone launcher starts the session', dbxLaunch.includes('wifi_midi/start.py'), dbxLaunch);
check('the launch hook runs before the launcher detaches',
  dbxLaunch.indexOf('wifi_midi/start.py') < dbxLaunch.indexOf("setsid bash -c '"), dbxLaunch);
check('both trees get the same hook, because the launcher is shared',
  hookText(files.get(STOCK_LAUNCH)) === hookText(dbxLaunch), hookText(dbxLaunch));
check('the hook takes its tree from the binary being launched',
  hookRoot(dbxLaunch, `${DBX}/standalone`) === DBX, hookRoot(dbxLaunch, `${DBX}/standalone`));
check('a stock binary gets the stock tree',
  hookRoot(dbxLaunch, '/data/UserData/schwung/modules/tools/davebox-sa/standalone') === '/data/UserData/schwung',
  hookRoot(dbxLaunch, '/data/UserData/schwung/modules/tools/davebox-sa/standalone'));
check("a binary under neither tree belongs to the daemon's own tree",
  hookRoot(dbxLaunch, '/data/UserData/RemoteFM1/standalone') === '/data/UserData/schwung',
  hookRoot(dbxLaunch, '/data/UserData/RemoteFM1/standalone'));
check('the hook assigns the tree only from the launched binary',
  !/^WIFI_MIDI_ROOT="/m.test(hookText(dbxLaunch)) && hookText(dbxLaunch).includes('WIFI_MIDI_BIN'),
  hookText(dbxLaunch));
check('the standalone launcher is backed up first',
  files.get(`${DBX_LAUNCH}.bak`) === DBX_LAUNCH_ORIGINAL, files.get(`${DBX_LAUNCH}.bak`));
api.install(SOURCE);
check('installing again leaves one hook in the standalone launcher',
  (files.get(DBX_LAUNCH).match(/wifi_midi\/start\.py/g) || []).length === 1, files.get(DBX_LAUNCH));
check('and the stock boot script keeps exactly one',
  (files.get(ENTRY).match(/wifi_midi\/start\.py/g) || []).length === 1, files.get(ENTRY));

/* The session is the device's, so the heartbeat stays in the tree the module
 * was installed into and a module in the other tree reads the same one. */
api.start();
/* Attach a fresh client: the one from before the tree switch is gone, and the
 * new one has to carry the tree it ran in. start() clears the spawn backoff. */
api.detach();
api.start();
check('the client carries the running host root',
  clients().pop().command.includes(`WIFI_MIDI_ROOT=${DBX}`), clients().pop().command);
check('the shared heartbeat is what the standalone host reads',
  api.statusText() === 'Live', api.statusText());

/* The standalone Config page owns the standalone host's switch. */
files.set(DBX_SETTINGS, JSON.stringify({ wifi_midi_enabled: false, wifi_midi_port: 5004 }));
for (let i = 0; i < 31; i++) api.tick();
check('turning it off on the standalone Config page stops the session', !api.isLive());
check("and the rows then follow the host's own page", api.items()[0].readOnly === true,
  JSON.stringify(api.items().map((r) => [r.label, !!r.readOnly])));
files.set(DBX_SETTINGS, JSON.stringify({ wifi_midi_enabled: true, wifi_midi_port: 5004 }));
for (let i = 0; i < 31; i++) api.tick();
check('turning it back on brings the session up again', api.isLive());

if (failures.length) {
  console.log('FAILED: ' + failures.join(', '));
  process.exit(1);
}
console.log('all library checks passed');
