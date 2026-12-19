#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { readServeAuth } from '../src/realtime/auth-token.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

async function waitFor(predicate, timeoutMs, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await wait(stepMs);
  }
  return false;
}

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}

// SEC-02: anonymous /health only returns `{ ok: true }`, so the feed count needs
// the boot token from the local credential file.
function getJson(port, path, token) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(JSON.parse(body)));
    });
    request.on('error', reject);
  });
}

// M6-A: launch the Electron shell against a live local serve, capture the ready
// diagnostic, assert window configuration, autostart default AND that the
// renderer really connects (SSE clients > 0, no preload errors). Visual traits
// (transparency rendering, click-through feel, multi-DPI layout) stay manual.
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m6-'));
const dbPath = join(home, 'lens.db');
const env = { ...process.env, LENS_HOME: home };
let serve = null;
let child = null;
let stdout = '';
let stderr = '';
try {
  spawnSync(process.execPath, [CLI_PATH, 'init', '--json', '--db', dbPath], { env, encoding: 'utf8' });
  spawnSync(process.execPath, [CLI_PATH, 'ingest', '--source', 'fixture', '--json', '--db', dbPath], { env, encoding: 'utf8' });
  serve = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--source', 'fixture', '--db', dbPath], { env });
  let serveOut = '';
  serve.stdout.on('data', (chunk) => (serveOut += chunk.toString('utf8')));
  const serveReady = await waitFor(() => /port: \d+/.test(serveOut), 15000);
  const port = serveReady ? Number(serveOut.match(/port: (\d+)/)[1]) : 0;
  const token = port > 0 ? readServeAuth(home, { port })?.token ?? null : null;
  writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: true, port, onboardingDone: true }), 'utf8');

  // The WorkBuddy host exports ELECTRON_RUN_AS_NODE=1 for its own utility
  // process, and every child inherits it. Under that flag Electron runs as
  // plain Node: `electron` resolves to the npm package's path shim, so
  // `import { BrowserWindow } from 'electron'` dies with "does not provide an
  // export named 'BrowserWindow'" before the app ever starts. Strip it for the
  // GUI launch only; the CLI children below genuinely want plain Node.
  const electronEnv = { ...env };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  // An isolated profile: the default userData dir belongs to the user's running
  // Lens window, whose single-instance lock would make this launch exit 0
  // before printing `desktop-ready` (and whose cache files we must not touch).
  child = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`], { cwd: projectRoot, env: electronEnv });
  child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
  const ready = await waitFor(() => stdout.includes('desktop-ready'), 30000);
  const line = stdout.split('\n').find((l) => l.includes('desktop-ready'));
  let diag = null;
  try {
    diag = line ? JSON.parse(line) : null;
  } catch {
    diag = null;
  }
  check('M6-1 Electron shell starts without crashing', ready && Boolean(diag) && child.exitCode === null, { ready, exitCode: child.exitCode, stderrTail: stderr.slice(-300) });
  check('M6-2 window is frameless/transparent/always-on-top/focusable-for-interaction', Boolean(diag) && diag.window.alwaysOnTop === true && diag.window.transparent === true && diag.window.focusable === true && diag.window.frame === false, { window: diag?.window });
  check('M6-3 autostart defaults to off', Boolean(diag) && diag.autostart === false, { autostart: diag?.autostart });

  // M6-6 (live regression guard): the shell must actually have a live feed.
  // Since M20 the socket lives in the main process (renderers have none), so a
  // single /events client plus a clean preload is the positive signal.
  // This catches the preload ESM class of bugs that window-property checks miss.
  const connected = port > 0 && await waitFor(async () => {
    try {
      const h = await getJson(port, '/health', token);
      return h.clients === 1;
    } catch {
      return false;
    }
  }, 20000);
  const health = port > 0 ? await getJson(port, '/health', token).catch(() => null) : null;
  const noPreloadError = !/Cannot use import statement|window\.lens|getPort/.test(stderr);
  check('M6-6 shell holds one live feed (main-process SSE, no preload errors)', connected && noPreloadError, { port, clients: health?.clients, noPreloadError, stderrTail: stderr.slice(-300) });
} finally {
  if (child && child.pid) killTree(child.pid);
  if (serve && serve.pid) killTree(serve.pid);
  await wait(300);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows may briefly lock SQLite WAL files; leftover temp dir is harmless.
  }
}

// M6-B: static privacy/separation checks on the renderer and main process.
const renderer = readFileSync(join(projectRoot, 'desktop', 'renderer', 'renderer.js'), 'utf8');
const main = readFileSync(join(projectRoot, 'desktop', 'main.mjs'), 'utf8');
const bodyLeak = /message\.content|promptPreview|firstPrompt|\.thinking|toolUseResult/.test(renderer);
const collectorCoupled = /from\s+['"].*collector/.test(main);
check('M6-4 renderer shows only numbers/model names, no message bodies', !bodyLeak, { bodyLeak });
check('M6-5 desktop shell decoupled from collector (separate process)', !collectorCoupled, { collectorCoupled });

const manualVerification = ['transparency rendering', 'click-through toggle feel', 'no focus steal on show', '100%/150% DPI layout'];

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results, manualVerification }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);