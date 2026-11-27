#!/usr/bin/env node
// UI acceptance: a real Electron renderer over CDP against a temp serve.
// Why this seam: ticket 01 is about what the user sees after an action fails on
// a view whose filter bar is hidden. Source guards can prove the code shape,
// not the visible outcome, so the first UI invariant lives here.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { listAdapters } from '../src/adapters/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { assertRenderHealth } from './render-health.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const CDP_PORT = 9225;
const results = [];
const warnings = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}
// Windows releases handles after the process object exits; cleaning the temp
// home before that gives EPERM on the SQLite WAL. Wait for exit, then a beat.
function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    child.once('exit', finish);
    killTree(child.pid);
    setTimeout(finish, 2000);
  });
}
function cli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args, '--json'], { encoding: 'utf8', env: { ...process.env, ...env } });
}
// The WorkBuddy host exports ELECTRON_RUN_AS_NODE=1 for its own utility
// processes. Inherited, Electron boots as plain Node and main.mjs fails on
// `import { app } from 'electron'`; strip it so this script behaves the same
// inside the IDE and in a normal shell.
function electronEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
function nowStamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function quaLine(time, messageId) {
  const payload = {
    conversation_id: 'c1', conversation_request_id: `r-${messageId}`, message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1000', completion_tokens: '100', total_tokens: '1100', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#ui] qua.end: ${JSON.stringify(payload)}`;
}
function startServe(home, dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--db', dbPath, '--port', '0', '--interval', '200', '--idle-interval', '500', '--json'], { env: { ...process.env, LENS_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`serve startup timeout: ${stderr || stdout}`)); }, 20000);
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdout.on('data', (c) => {
      stdout += c;
      try {
        const hello = JSON.parse(stdout.trim());
        if (hello?.ok && hello.port) { clearTimeout(timer); resolve({ child, port: hello.port }); }
      } catch { /* wait for the complete banner */ }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`serve exited early (${code}): ${stderr || stdout}`)); });
  });
}
function cdpTargets(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    }).on('error', reject);
  });
}
async function waitForValue(fn, timeoutMs, stepMs = 200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await wait(stepMs);
  }
  return null;
}
async function openProbe(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const exceptions = [];
  const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    const timer = setTimeout(() => { pending.delete(mid); resolve(undefined); }, 15000);
    pending.set(mid, (value) => { clearTimeout(timer); resolve(value); });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result ?? msg.error); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description ?? 'exception');
  };
  await new Promise((resolve) => { ws.onopen = resolve; });
  ws.onclose = () => { for (const resolve of pending.values()) resolve(undefined); pending.clear(); };
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out?.exceptionDetails) exceptions.push(out.exceptionDetails.text ?? 'evaluate failed');
    return out?.result?.value;
  };
  return { evaluate, exceptions, close: () => ws.close() };
}

const home = mkdtempSync(join(tmpdir(), 'lens-ui-'));
const dbPath = join(home, 'lens.db');
const logsDir = join(home, 'logs');
mkdirSync(logsDir, { recursive: true });
mkdirSync(join(home, 'backups'), { recursive: true });
const logFile = join(logsDir, '2026-11-20', 'ui-probe__ui.log');
mkdirSync(dirname(logFile), { recursive: true });
writeFileSync(logFile, quaLine(nowStamp(), 'ui-seed') + '\n', 'utf8');

const disabled = Object.fromEntries(listAdapters().filter((adapter) => adapter !== 'workbuddy').map((adapter) => [adapter, { enabled: false }]));
writeFileSync(join(home, 'lens.config.json'), JSON.stringify({
  timezone: 'Asia/Shanghai',
  sources: { ...disabled, workbuddy: { enabled: true, logsDir } },
}, null, 2), 'utf8');

let serve = null;
let electron = null;
let probe = null;
try {
  const init = cli(['init', '--db', dbPath], { LENS_HOME: home });
  const ingest = cli(['ingest', '--source', 'workbuddy', '--db', dbPath], { LENS_HOME: home });
  check('UI-0 seeded temp home', init.status === 0 && ingest.status === 0, { init: init.status, ingest: ingest.status });

  serve = await startServe(home, dbPath);
  const { port } = serve;
  check('UI-0b temp serve is listening', Boolean(readServeAuth(home, { port })?.token), { port });
  writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: false, port, floatMode: 'detailed' }), 'utf8');

  let electronOut = '';
  let electronErr = '';
  electron = spawn(electronPath, ['.', `--remote-debugging-port=${CDP_PORT}`], { cwd: projectRoot, env: electronEnv({ LENS_HOME: home }) });
  electron.stdout.on('data', (c) => { electronOut += c; });
  electron.stderr.on('data', (c) => { electronErr += c; });
  const ready = await waitForValue(async () => electronOut.includes('desktop-ready'), 30000);
  const targets = ready ? await cdpTargets(CDP_PORT).catch(() => []) : [];
  const dash = targets.find((t) => t.type === 'page' && t.url.includes('dashboard.html'));
  check('UI-1 Electron shell boots with the dashboard renderer', Boolean(ready) && Boolean(dash), { ready: Boolean(ready), targets: targets.length, stderr: electronErr.slice(0, 200) });
  if (!dash) throw new Error('dashboard target missing');

  probe = await openProbe(dash);
  const { evaluate } = probe;
  await waitForValue(async () => evaluate(`document.getElementById('ov-hero-value')?.textContent !== '—'`), 15000);

  const liveHost = await evaluate(`(() => { const n = document.getElementById('notices'); return n ? n.getAttribute('role') + '|' + n.getAttribute('aria-live') : ''; })()`);
  check('UI-2 notice host is an always-present live region', liveHost === 'status|polite', { liveHost });

  await evaluate(`document.querySelector('[data-view="collectors"]')?.click()`);
  const gridReady = await waitForValue(async () => (await evaluate(`document.querySelectorAll('.mgr-card').length`)) > 0, 15000);
  const filterHidden = await evaluate(`document.getElementById('filterbar')?.classList.contains('hidden')`);
  check('UI-3 collector view renders cards and hides the filter bar', Boolean(gridReady) && filterHidden === true, { gridReady, filterHidden });

  // Success path: a confirmation must clear itself, not pile up.
  await evaluate(`document.querySelector('.switch[data-source="workbuddy"]')?.click()`);
  const infoText = await waitForValue(async () => {
    const text = await evaluate(`document.querySelector('#notices [data-level="info"] .notice-text')?.textContent ?? ''`);
    return String(text).includes('采集器') ? text : '';
  }, 5000);
  check('UI-4 a successful toggle confirms itself', Boolean(infoText), { infoText });
  await wait(7000);
  const infoLeft = await evaluate(`document.querySelectorAll('#notices [data-level="info"]').length`);
  check('UI-5 the confirmation clears itself after the info timeout', infoLeft === 0, { infoLeft });

  killTree(serve.child.pid);
  serve = null;
  await wait(800);

  const startedAt = Date.now();
  const clicked = await evaluate(`(() => { const sw = document.querySelector('.switch[data-source="workbuddy"]'); if (!sw) return false; sw.click(); return true; })()`);
  const noticeText = await waitForValue(async () => {
    const text = await evaluate(`document.querySelector('#notices [data-level="error"] .notice-text')?.textContent ?? ''`);
    return String(text).includes('失败') ? text : '';
  }, 15000);
  const elapsedMs = Date.now() - startedAt;
  const filterNote = await evaluate(`document.getElementById('filter-note')?.textContent ?? ''`);
  const inlineError = await evaluate(`document.querySelector('.switch[data-source="workbuddy"]')?.closest('.mgr-card')?.querySelector('.col-err')?.textContent ?? ''`);
  check('UI-6 a failed toggle surfaces a visible error within one second', Boolean(clicked) && Boolean(noticeText) && elapsedMs < 1000, { clicked, noticeText, elapsedMs });
  check('UI-7 the failure is not written into the hidden filter note', !String(filterNote).includes('切换'), { filterNote });
  check('UI-8 the clicked card carries the error in place', String(inlineError).includes('失败'), { inlineError });

  await evaluate(`document.querySelector('.switch[data-source="workbuddy"]')?.click()`);
  await wait(900);
  const noticeCount = await evaluate(`document.querySelectorAll('#notices [data-level="error"]').length`);
  check('UI-9 repeating the failure refreshes one notice instead of stacking', noticeCount === 1, { noticeCount });

  await wait(6500);
  const errorTexts = await evaluate(`[...document.querySelectorAll('#notices [data-level="error"] .notice-text')].map((n) => n.textContent)`);
  const stillThere = Array.isArray(errorTexts) && errorTexts.some((text) => String(text).includes('切换 WorkBuddy 采集器失败'));
  check('UI-10 an error notice persists past the info timeout', stillThere, { errorTexts });

  const viewReport = await evaluate(`(() => {
    const view = document.getElementById('view-collectors');
    const main = document.getElementById('main');
    return { collectors: {
      text: (view?.innerText ?? '').trim().length,
      height: view?.offsetHeight ?? 0,
      overflow: Boolean(main && main.scrollWidth > main.clientWidth + 1),
    } };
  })()`);
  const health = assertRenderHealth({ viewReport, exceptions: probe.exceptions, consoleErrors: [] });
  check('UI-11 the collector view renders without horizontal overflow', health.ok, health);
  check('UI-12 the renderer raised no exception', probe.exceptions.length === 0, { exceptions: probe.exceptions.slice(0, 3) });
} catch (error) {
  check('UI-run completed without a harness failure', false, { error: String(error?.message ?? error) });
} finally {
  probe?.close();
  await stopChild(electron);
  await stopChild(serve?.child);
  await wait(500);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    // A locked temp dir must be reported, never allowed to hide the verdict.
    warnings.push(`temp home cleanup skipped: ${String(error?.message ?? error)}`);
  }
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results, warnings }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
