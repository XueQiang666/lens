import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  carriedServeFlags,
  ensureServe,
  isLensServeCommandLine,
  parseLsofPids,
  parseNetstatListeners,
  resolveCliEntry,
  restartServe,
  stopServe,
} from '../desktop/serve-control.mjs';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));

const NETSTAT = `
  TCP    127.0.0.1:8787         0.0.0.0:0              LISTENING       35932
  TCP    127.0.0.1:8788         0.0.0.0:0              LISTENING       1234
  TCP    127.0.0.1:8787         127.0.0.1:50000        ESTABLISHED     999
  TCP    [::]:8787              [::]:0                 LISTENING       35932
  UDP    0.0.0.0:8787           *:*                                    4321
`;

function fakeChild(pid = 222, error = null) {
  return {
    // spawn() leaves pid undefined when the binary cannot be started.
    pid: error ? undefined : pid,
    unref() {},
    once(event, cb) {
      if (error && event === 'error') queueMicrotask(() => cb(new Error(error)));
    },
  };
}

function makeIo(overrides = {}) {
  const state = { killed: [], spawns: [] };
  const io = {
    platform: 'win32',
    exec(file, args, cb) {
      if (file === 'netstat') return cb(null, overrides.netstat ?? '');
      if (file === 'powershell.exe') return cb(null, overrides.commandLine ?? '');
      return cb(new Error(`unexpected exec ${file}`));
    },
    kill(pid) { state.killed.push(pid); },
    spawn(bin, args, options) {
      state.spawns.push({ bin, args, options });
      return overrides.child ?? fakeChild();
    },
    sleep: async () => {},
    requestHealth: async () => overrides.health ?? { ok: true, json: { ok: true } },
    portOpen: async () => overrides.portOpen ?? false,
    ...overrides.io,
  };
  return { io, state };
}

const baseOptions = {
  port: 8787,
  appPath: root,
  packaged: false,
  nodeBinary: 'node',
  startTimeoutMs: 50,
  stopTimeoutMs: 50,
};

test('netstat parsing keeps only LISTENING tcp rows on the target port', () => {
  assert.deepEqual(parseNetstatListeners(NETSTAT, 8787), [35932]);
  assert.deepEqual(parseNetstatListeners(NETSTAT, 9999), []);
  assert.deepEqual(parseNetstatListeners('', 8787), []);
});

test('lsof parsing keeps numeric pids only', () => {
  assert.deepEqual(parseLsofPids('123\n\n 456 \nwarning: x\n'), [123, 456]);
});

test('kill guard accepts only the lens serve subcommand', () => {
  assert.equal(isLensServeCommandLine('node src/cli.mjs serve'), true);
  assert.equal(isLensServeCommandLine('"C:\\Program Files\\nodejs\\node.exe" D:\\lens\\src\\cli.mjs serve --port 8787'), true);
  assert.equal(isLensServeCommandLine('node src/cli.mjs ingest'), false);
  assert.equal(isLensServeCommandLine('node --test test/foo.test.mjs'), false);
  assert.equal(isLensServeCommandLine('node C:\\other\\cli.mjs serve', { cliEntry: 'D:\\lens\\src\\cli.mjs' }), false);
  assert.equal(isLensServeCommandLine('node D:\\lens\\src\\cli.mjs serve', { cliEntry: 'D:\\lens\\src\\cli.mjs' }), true);
  assert.equal(isLensServeCommandLine('C:\\other\\app.exe'), false);
  assert.equal(isLensServeCommandLine(''), false);
});

test('cli entry resolves from the repo in dev and the unpacked asar in a build', () => {
  assert.equal(resolveCliEntry({ packaged: false, appPath: root }), join(root, 'src', 'cli.mjs'));
  assert.equal(
    resolveCliEntry({ packaged: true, appPath: 'C:/app/resources/app.asar', resourcesPath: 'C:/app/resources' }),
    join('C:/app/resources', 'app.asar.unpacked', 'src', 'cli.mjs'),
  );
});

test('stopServe stops only a verified lens listener and never spawns a replacement', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT, commandLine: 'node src/cli.mjs serve --port 8787 --db "D:\\custom\\usage.db" --config=D:\\custom\\lens.json' });
  const result = await stopServe({ port: 8787, io, cliEntry: join(root, 'src', 'cli.mjs') });
  assert.equal(result.ok, true);
  assert.equal(result.stopped, true);
  assert.equal(result.previousPid, 35932);
  assert.deepEqual(result.carriedFlags, { '--db': 'D:\\custom\\usage.db', '--config': 'D:\\custom\\lens.json' });
  assert.deepEqual(state.killed, [35932]);
  assert.equal(state.spawns.length, 0);
});

test('stopServe refuses a foreign listener and is a no-op when nothing listens', async () => {
  const foreign = makeIo({ netstat: NETSTAT, commandLine: 'C:\\other\\listener.exe --port 8787' });
  const refused = await stopServe({ port: 8787, io: foreign.io });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /被其他进程占用/);
  assert.deepEqual(foreign.state.killed, []);

  const empty = makeIo({ netstat: '' });
  const idle = await stopServe({ port: 8787, io: empty.io });
  assert.equal(idle.ok, true);
  assert.equal(idle.stopped, false);
  assert.deepEqual(empty.state.killed, []);
});

test('restart stops the verified listener and spawns a detached replacement', async () => {
  const { io, state } = makeIo({
    netstat: NETSTAT,
    commandLine: 'node src/cli.mjs serve --port 8787',
    child: fakeChild(4242),
  });
  const result = await restartServe({ ...baseOptions, io });

  assert.equal(result.ok, true);
  assert.equal(result.pid, 4242);
  assert.equal(result.previousPid, 35932);
  assert.equal(result.started, false);
  assert.equal(result.port, 8787);
  assert.deepEqual(state.killed, [35932]);
  assert.equal(state.spawns.length, 1);
  assert.equal(state.spawns[0].bin, 'node');
  assert.deepEqual(state.spawns[0].args, [join(root, 'src', 'cli.mjs'), 'serve', '--port', '8787']);
  assert.equal(state.spawns[0].options.detached, true);
  assert.equal(state.spawns[0].options.stdio, 'ignore');
});

test('restart refuses to kill a foreign process on the port', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT, commandLine: 'C:\\other\\listener.exe --port 8787' });
  const result = await restartServe({ ...baseOptions, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /被其他进程占用/);
  assert.deepEqual(state.killed, []);
  assert.equal(state.spawns.length, 0);
});

test('restart doubles as a start when nothing listens', async () => {
  const { io, state } = makeIo({ netstat: '', child: fakeChild(777) });
  const result = await restartServe({ ...baseOptions, io });

  assert.equal(result.ok, true);
  assert.equal(result.started, true);
  assert.equal(result.previousPid, null);
  assert.equal(result.pid, 777);
  assert.deepEqual(state.killed, []);
});

test('restart uses carried db/config flags when no old listener remains', async () => {
  const { io, state } = makeIo({ netstat: '', child: fakeChild(88) });
  const result = await restartServe({ ...baseOptions, io, carriedFlags: { '--db': 'D:\\custom\\usage.db', '--config': 'D:\\custom\\lens.json' } });
  assert.equal(result.ok, true);
  const args = state.spawns[0].args;
  assert.equal(args[args.indexOf('--db') + 1], 'D:\\custom\\usage.db');
  assert.equal(args[args.indexOf('--config') + 1], 'D:\\custom\\lens.json');
});

test('restart reports a missing node binary instead of waiting for health', async () => {
  const { io } = makeIo({ netstat: '', child: fakeChild(1, 'spawn node ENOENT') });
  const result = await restartServe({ ...baseOptions, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /ENOENT/);
});

test('restart reports a timeout when the new process never becomes healthy', async () => {
  const { io } = makeIo({ netstat: '', child: fakeChild(9), health: { ok: false, json: null } });
  const result = await restartServe({ ...baseOptions, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /没有就绪/);
  assert.equal(result.pid, 9);
});

test('restart rejects an invalid port before touching any process', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT });
  const result = await restartServe({ ...baseOptions, port: 70000, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /端口无效/);
  assert.deepEqual(state.killed, []);
});

test('concurrent clicks share one restart', async () => {
  const { io, state } = makeIo({ netstat: '', child: fakeChild(31) });
  const first = restartServe({ ...baseOptions, io });
  const second = restartServe({ ...baseOptions, io });
  assert.equal(first, second, 'the in-flight promise is reused');
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(state.spawns.length, 1);
});

test('concurrent stop and restart clicks share one process operation', async () => {
  const { io, state } = makeIo({ netstat: '', child: fakeChild(41) });
  const first = stopServe({ port: 8787, io });
  const second = restartServe({ ...baseOptions, io });
  assert.equal(first, second, 'stop and restart share the same in-flight promise');
  const [stopped, shared] = await Promise.all([first, second]);
  assert.equal(stopped.ok, true);
  assert.deepEqual(shared, stopped);
  assert.equal(state.spawns.length, 0);
});

test('desktop wires the restart button through preload to a guarded main handler', () => {
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(preload, /restartServe: \(\) => ipcRenderer\.invoke\('restart-serve'\)/);
  assert.match(preload, /stopServe: \(\) => ipcRenderer\.invoke\('stop-serve'\)/);
  assert.match(main, /\bhandle\('restart-serve'/);
  assert.match(main, /\bhandle\('stop-serve'/);
  assert.match(main, /if \(!trustedSender\(event\)\)/, 'handler must reject untrusted senders');

  assert.ok(html.includes('id="serve-restart"'), 'collectors panel must carry the button');
  assert.ok(html.includes('id="serve-restart-note"'), 'button needs an inline status');
  assert.match(js, /window\.lens\.restartServe\(\)/);
  assert.match(js, /\$\('serve-restart'\)\.addEventListener/);

  assert.ok(html.includes('id="restart-serve"'), 'the settings view must offer the same action');
  assert.match(js, /window\.lens\.restartServe\(\)/);

  // The renderer stays network-free: the action goes over IPC, not HTTP.
  assert.match(html, /connect-src 'none'/);
  assert.ok(!/fetch\(/.test(js), 'renderer must not fetch');
});

test('packaged builds unpack everything plain node has to import', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.build.asarUnpack));
  assert.ok(pkg.build.asarUnpack.includes('src/**'));
  assert.ok(pkg.build.asarUnpack.includes('pricing/**'));
  // ELECTRON_RUN_AS_NODE is plain node: it cannot resolve a package out of
  // app.asar. Unpacking only the SDK left its dependency `zod` inside the
  // archive and `serve` died on ERR_MODULE_NOT_FOUND (0.1.189 field report).
  assert.ok(pkg.build.asarUnpack.includes('node_modules/**'), 'every serve dependency must sit outside the archive');
  // src/cli.mjs reads `../package.json` for its version; unpacking src alone put
  // that file inside the archive and the packaged serve exited on ENOENT.
  assert.ok(pkg.build.asarUnpack.includes('package.json'), 'the version file must sit next to the unpacked src');
});

test('A-7 restart carries --db/--config from the old serve command line', async () => {
  const { io, state } = makeIo({
    netstat: NETSTAT,
    commandLine: `"C:\\Program Files\\nodejs\\node.exe" "${join(root, 'src', 'cli.mjs')}" serve --port 8787 --db "D:\\my data\\usage.db" --config=D:\\lens\\lens.config.json`,
    child: fakeChild(4242),
  });
  const result = await restartServe({ ...baseOptions, io });
  assert.equal(result.ok, true);
  const args = state.spawns[0].args;
  const dbAt = args.indexOf('--db');
  assert.ok(dbAt > 0, '--db must be carried over');
  assert.equal(args[dbAt + 1], 'D:\\my data\\usage.db');
  assert.ok(args.includes('--config') && args[args.indexOf('--config') + 1] === 'D:\\lens\\lens.config.json', '--config=Value form is carried over');
  assert.deepEqual(args.slice(0, 4), [join(root, 'src', 'cli.mjs'), 'serve', '--port', '8787'], '--port stays first');
});

test('A-7 restart without carried flags keeps the plain spawn args', async () => {
  const { io, state } = makeIo({
    netstat: NETSTAT,
    commandLine: 'node src/cli.mjs serve --port 8787',
    child: fakeChild(4242),
  });
  await restartServe({ ...baseOptions, io });
  assert.deepEqual(state.spawns[0].args, [join(root, 'src', 'cli.mjs'), 'serve', '--port', '8787']);
});

test('A-7 carried flag extraction handles quotes, = form and non-carried flags', () => {
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --db "C:\\a b\\u.db" --port 9000'), { '--db': 'C:\\a b\\u.db' });
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --buffer 100'), {}, 'unknown flags are not carried');
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --db'), {}, 'dangling flag without a value is ignored');
});

test('ensure leaves a healthy serve alone', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT, commandLine: 'node src/cli.mjs serve --port 8787' });
  const result = await ensureServe({ ...baseOptions, io });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(result.started, false);
  assert.equal(result.pid, 35932);
  assert.deepEqual(state.killed, [], 'a working collector is never restarted by a cold start');
  assert.equal(state.spawns.length, 0);
});

test('ensure starts a serve when nothing listens', async () => {
  const { io, state } = makeIo({ netstat: '', child: fakeChild(777) });
  const result = await ensureServe({ ...baseOptions, io });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, false);
  assert.equal(result.started, true);
  assert.equal(result.pid, 777);
  assert.equal(state.spawns.length, 1);
  assert.equal(state.spawns[0].options.detached, true);
});

test('ensure refuses a foreign listener without killing it', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT, commandLine: 'C:\\other\\listener.exe --port 8787' });
  const result = await ensureServe({ ...baseOptions, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /被其他进程占用/);
  assert.deepEqual(state.killed, []);
  assert.equal(state.spawns.length, 0);
});

test('ensure replaces a serve that stopped answering', async () => {
  let probes = 0;
  const { io, state } = makeIo({
    netstat: NETSTAT,
    commandLine: 'node src/cli.mjs serve --port 8787',
    child: fakeChild(4242),
    io: { requestHealth: async () => (++probes === 1 ? { ok: false, json: null } : { ok: true, json: { ok: true } }) },
  });
  const result = await ensureServe({ ...baseOptions, io });

  assert.equal(result.ok, true, 'a stalled collector is replaced, not reported as running');
  assert.equal(result.alreadyRunning, false);
  assert.deepEqual(state.killed, [35932]);
  assert.equal(state.spawns.length, 1);
});

test('ensure rejects an invalid port before touching any process', async () => {
  const { io, state } = makeIo({ netstat: NETSTAT });
  const result = await ensureServe({ ...baseOptions, port: 70000, io });

  assert.equal(result.ok, false);
  assert.match(result.error, /端口无效/);
  assert.deepEqual(state.killed, []);
  assert.equal(state.spawns.length, 0);
});

// The autostart entry is the shell alone, so the fix has to be wired into the
// startup sequence itself — a unit test on ensureServe alone would stay green if
// nobody ever called it.
test('the shell ensures a collector is listening on cold start', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const ready = /app\.whenReady\(\)\.then\(\(\) => \{([\s\S]*?)\n\}\);/.exec(main);
  assert.ok(ready, 'startup block found');
  assert.match(ready[1], /if \(!singleInstanceLock\) return;/, 'only one shell may spawn the collector');
  assert.match(ready[1], /ensureCollectorOnStartup\(\);/, 'cold start must bring the collector up');

  const fn = /function ensureCollectorOnStartup\(\) \{([\s\S]*?)\n\}/.exec(main);
  assert.ok(fn, 'ensureCollectorOnStartup is defined');
  assert.match(fn[1], /ensureServe\(serveLaunchOptions\(\)\)/);
  assert.match(fn[1], /event: 'serve-ensure'/, 'the outcome stays in the desktop log');
  assert.match(main, /const result = await restartServe\(serveLaunchOptions\(\)\);/, 'restart shares the launch shape');
});

test('serve stdout and stderr land in the configured log file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-serve-log-'));
  const logFile = join(dir, 'serve.log');
  const seen = [];
  const { io } = makeIo({
    netstat: '',
    io: {
      spawn(bin, args, options) {
        seen.push(options);
        return fakeChild(999);
      },
    },
  });
  const result = await ensureServe({ ...baseOptions, io, logFile });

  assert.equal(result.ok, true);
  assert.ok(existsSync(logFile), 'the log file exists before the child starts');
  assert.equal(seen[0].stdio[0], 'ignore', 'stdin stays closed');
  assert.equal(typeof seen[0].stdio[1], 'number', 'stdout goes to the log fd');
  assert.equal(seen[0].stdio[1], seen[0].stdio[2], 'stderr shares the same fd');
});
