import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  carriedServeFlags,
  isLensServeCommandLine,
  parseLsofPids,
  parseNetstatListeners,
  resolveCliEntry,
  restartServe,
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

test('desktop wires the restart button through preload to a guarded main handler', () => {
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(preload, /restartServe: \(\) => ipcRenderer\.invoke\('restart-serve'\)/);
  assert.match(main, /ipcMain\.handle\('restart-serve'/);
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

test('packaged builds unpack the CLI so system node can run it', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.build.asarUnpack));
  assert.ok(pkg.build.asarUnpack.includes('src/**'));
  assert.ok(pkg.build.asarUnpack.includes('pricing/**'));
});

test('A-7 restart carries --db/--config/--memory-db from the old serve command line', async () => {
  const { io, state } = makeIo({
    netstat: NETSTAT,
    commandLine: '"C:\\Program Files\\nodejs\\node.exe" D:\\lens\\src\\cli.mjs serve --port 8787 --db "D:\\my data\\usage.db" --config=D:\\lens\\lens.config.json --memory-db "D:\\my data\\memory.db"',
    child: fakeChild(4242),
  });
  const result = await restartServe({ ...baseOptions, io });
  assert.equal(result.ok, true);
  const args = state.spawns[0].args;
  const dbAt = args.indexOf('--db');
  assert.ok(dbAt > 0, '--db must be carried over');
  assert.equal(args[dbAt + 1], 'D:\\my data\\usage.db');
  assert.ok(args.includes('--config') && args[args.indexOf('--config') + 1] === 'D:\\lens\\lens.config.json', '--config=Value form is carried over');
  assert.ok(args.includes('--memory-db') && args[args.indexOf('--memory-db') + 1] === 'D:\\my data\\memory.db');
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
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --memory-db=D:\\m\\mem.db'), { '--memory-db': 'D:\\m\\mem.db' });
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --buffer 100'), {}, 'unknown flags are not carried');
  assert.deepEqual(carriedServeFlags('node src/cli.mjs serve --db'), {}, 'dangling flag without a value is ignored');
});
