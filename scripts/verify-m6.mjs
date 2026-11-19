#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

async function waitFor(predicate, timeoutMs, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await wait(stepMs);
  }
  return false;
}

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}

// M6-A: launch the Electron shell, capture the ready diagnostic, assert window
// configuration and autostart default. Visual traits (transparency rendering,
// click-through feel, multi-DPI layout) require manual verification.
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m6-'));
let child = null;
let stdout = '';
let stderr = '';
try {
  child = spawn(electronPath, ['.'], { cwd: projectRoot, env: { ...process.env, LENS_HOME: home } });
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
  check('M6-2 window is frameless/transparent/always-on-top/non-focusable', Boolean(diag) && diag.window.alwaysOnTop === true && diag.window.transparent === true && diag.window.focusable === false && diag.window.frame === false, { window: diag?.window });
  check('M6-3 autostart defaults to off', Boolean(diag) && diag.autostart === false, { autostart: diag?.autostart });
} finally {
  if (child && child.pid) killTree(child.pid);
  await wait(300);
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
