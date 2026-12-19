#!/usr/bin/env node
// M18 acceptance: threshold alerts end to end. Spawns a real serve on a temp
// home with a controlled WorkBuddy log root, captures SSE alert/mute frames
// with an independent client, recomputes history against read-only SQL, and
// launches a second Electron (CDP 9223) to verify the alerts view, the mute
// switch and the float badge in the real windows. Tray balloon wiring is
// covered by the static desktop audit (native balloons are not CDP-visible).
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { listAdapters } from '../src/adapters/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const results = [];
let authToken = null;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
function cli(args, env) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}
const cliJson = (args, env) => {
  const out = cli([...args, '--json'], env);
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return JSON.parse(out.stdout);
};
function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${authToken}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}
function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${authToken}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(data);
  });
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

function nowStamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function quaLine(time, messageId, finishFlag = 'done') {
  const payload = {
    conversation_id: 'c1', conversation_request_id: `r-${messageId}`, message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1000', completion_tokens: '100', total_tokens: '1100', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: finishFlag, finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#m18] qua.end: ${JSON.stringify(payload)}`;
}

function startServe(home, dbPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--db', dbPath, '--port', '0', '--interval', '200', '--idle-interval', '500', '--json'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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

// Independent SSE frame capture.
function captureFrames(port) {
  const frames = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/events', headers: { Authorization: `Bearer ${authToken}` } }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'usage';
        let data = '';
        for (const line of raw.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (event === 'alert' || event === 'mute') {
          try { frames.push({ event, data: JSON.parse(data) }); } catch { /* ignore */ }
        }
      }
    });
  });
  req.on('error', () => {});
  return { frames, close: () => req.destroy() };
}

const home = mkdtempSync(join(tmpdir(), 'lens-m18-'));
const dbPath = join(home, 'lens.db');
const logsDir = join(home, 'logs');
const logFile = join(logsDir, '2026-11-20', 'alert-probe__m18.log');
const env = { LENS_HOME: home };
mkdirSync(dirname(logFile), { recursive: true });
writeFileSync(logFile, '', 'utf8');
const disabled = Object.fromEntries(listAdapters().filter((id) => id !== 'workbuddy').map((id) => [id, { enabled: false }]));
writeFileSync(join(home, 'lens.config.json'), JSON.stringify({
  timezone: 'Asia/Shanghai',
  sources: { ...disabled, workbuddy: { enabled: true, logsDir } },
  alerts: { requestTokens: 1000, ttftMs: 500, cooldownMinutes: 60, dailyTokenBudget: { workbuddy: 1000 } },
}, null, 2), 'utf8');

let serve = null;
let capture = null;
let electron = null;
try {
  cliJson(['init'], env);
  serve = await startServe(home, dbPath, env);
  const { port } = serve;
  authToken = readServeAuth(home, { port })?.token ?? null;
  if (!authToken) throw new Error('serve auth credential missing');
  capture = captureFrames(port);
  await wait(800);

  // M18-1: defaults exposed and configured thresholds persisted + served.
  const initial = JSON.parse((await get(port, '/api/alerts')).body);
  check('M18-1 defaults exposed and configured thresholds served', initial.defaults.requestTokens === 100000 && initial.defaults.ttftMs === 30000
    && initial.thresholds.requestTokens === 1000 && initial.thresholds.ttftMs === 500 && initial.thresholds.dailyTokenBudget.workbuddy === 1000 && initial.muted === false, {
    defaults: initial.defaults, thresholds: initial.thresholds,
  });

  // M18-2: one over-threshold request fires request_tokens + ttft + daily_budget.
  appendFileSync(logFile, quaLine(nowStamp(), 'm1') + '\n', 'utf8');
  const gotThree = await waitFor(() => capture.frames.filter((f) => f.event === 'alert').length >= 3, 8000);
  const firstAlerts = capture.frames.filter((f) => f.event === 'alert');
  const kinds = firstAlerts.map((f) => f.data.kind).sort();
  check('M18-2 over-threshold request fires token/ttft/daily-budget alerts over SSE', gotThree
    && JSON.stringify(kinds) === JSON.stringify(['daily_budget', 'request_tokens', 'ttft'])
    && firstAlerts.every((f) => f.data.id > 0 && f.data.muted === false && f.data.source === 'workbuddy'), {
    kinds, frames: firstAlerts.length,
  });

  // M18-3: cooldown + once-per-day budget suppress the second over-threshold request.
  const before = capture.frames.filter((f) => f.event === 'alert').length;
  appendFileSync(logFile, quaLine(nowStamp(), 'm2') + '\n', 'utf8');
  await wait(1200);
  const afterCooldown = capture.frames.filter((f) => f.event === 'alert').length;
  check('M18-3 cooldown and daily dedup suppress repeats', afterCooldown === before, { before, after: afterCooldown });

  // M18-4: error rate fires on a burst of interrupted requests (M14 signals).
  let burst = '';
  for (let i = 0; i < 12; i += 1) burst += quaLine(nowStamp(), `b${i}`, 'interrupt') + '\n';
  appendFileSync(logFile, burst, 'utf8');
  const gotRate = await waitFor(() => capture.frames.some((f) => f.event === 'alert' && f.data.kind === 'error_rate'), 8000);
  const rateAlert = capture.frames.find((f) => f.event === 'alert' && f.data.kind === 'error_rate');
  check('M18-4 error-rate alert fires from non-completed statuses', gotRate && rateAlert.data.value > 0.2 && rateAlert.data.message.includes('错误率'), {
    value: rateAlert?.data.value, threshold: rateAlert?.data.threshold,
  });

  // M18-5: mute persists, broadcasts, and history keeps recording (restart with cooldown 0).
  const muteRes = await post(port, '/api/alerts/mute', { muted: true });
  const muteFrame = await waitFor(() => capture.frames.some((f) => f.event === 'mute' && f.data.muted === true), 4000);
  const persistedMuted = JSON.parse(readFileSync(join(home, 'lens.config.json'), 'utf8')).alerts.muted === true;
  const badMute = await post(port, '/api/alerts/mute', { muted: 'yes' });
  serve.child.kill();
  await new Promise((resolve) => serve.child.on('exit', resolve));
  capture.close();
  await wait(400);
  cliJson(['alerts', 'set', 'cooldownMinutes', '0'], env);
  serve = await startServe(home, dbPath, env);
  authToken = readServeAuth(home, { port: serve.port })?.token ?? null;
  if (!authToken) throw new Error('rotated serve auth credential missing');
  capture = captureFrames(serve.port);
  await wait(800);
  const historyBefore = JSON.parse((await get(serve.port, '/api/alerts')).body).alerts.length;
  appendFileSync(logFile, quaLine(nowStamp(), 'm15') + '\n', 'utf8');
  const mutedAlert = await waitFor(() => capture.frames.some((f) => f.event === 'alert' && f.data.muted === true), 8000);
  const historyAfter = JSON.parse((await get(serve.port, '/api/alerts')).body).alerts.length;
  check('M18-5 mute persists/broadcasts, rejects bad input, history records while muted', muteRes.status === 200 && muteFrame && persistedMuted
    && badMute.status === 400 && mutedAlert && historyAfter > historyBefore, {
    muteStatus: muteRes.status, muteFrame, persistedMuted, badMute: badMute.status, historyBefore, historyAfter,
  });

  // M18-6: history API equals independent read-only SQL; kind filter works.
  const roDb = new DatabaseSync(dbPath, { readOnly: true });
  const sqlAlerts = roDb.prepare('SELECT * FROM alert ORDER BY id DESC').all();
  const sqlKinds = roDb.prepare('SELECT kind, COUNT(*) c FROM alert GROUP BY kind').all();
  roDb.close();
  const apiHistory = JSON.parse((await get(serve.port, '/api/alerts?limit=500')).body).alerts;
  const ttftOnly = JSON.parse((await get(serve.port, '/api/alerts?kind=ttft')).body).alerts;
  const sqlTtft = sqlKinds.find((k) => k.kind === 'ttft')?.c ?? 0;
  check('M18-6 alert history API matches independent SQL and filters by kind', apiHistory.length === sqlAlerts.length
    && apiHistory.every((a, i) => a.id === sqlAlerts[i].id && a.kind === sqlAlerts[i].kind && a.message === sqlAlerts[i].message)
    && ttftOnly.length === sqlTtft && ttftOnly.every((a) => a.kind === 'ttft'), {
    api: apiHistory.length, sql: sqlAlerts.length, kinds: sqlKinds, ttftFiltered: ttftOnly.length,
  });

  // M18-7: CLI threshold validation and persistence round-trip.
  const badKey = cli(['alerts', 'set', 'bogus', '1'], env);
  const badRate = cli(['alerts', 'set', 'errorRate', '5'], env);
  const goodSet = cliJson(['alerts', 'set', 'requestTokens', '2000'], env);
  const persisted = JSON.parse(readFileSync(join(home, 'lens.config.json'), 'utf8'));
  check('M18-7 CLI rejects unknown keys and out-of-range rates, persists valid sets', badKey.status !== 0 && badRate.status !== 0
    && goodSet.ok === true && persisted.alerts.requestTokens === 2000 && persisted.alerts.dailyTokenBudget.workbuddy === 1000, {
    badKey: badKey.status, badRate: badRate.status, persisted: persisted.alerts,
  });

  // M18-8: real windows — alerts view, mute switch and float badge via CDP.
  writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: true, port: serve.port, portExplicit: true, onboardingDone: true }), 'utf8');
  let electronOut = '';
  const electronEnv = { ...process.env, LENS_HOME: home };
  // A host shell may carry ELECTRON_RUN_AS_NODE=1, which turns Electron into a
  // plain Node process and never shows a window (D172).
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  // Isolated profile: the default userData dir belongs to the user's running
  // Lens window, whose single-instance lock exits before `desktop-ready`.
  electron = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`, '--remote-debugging-port=9223'], { cwd: projectRoot, env: electronEnv });
  electron.stdout.on('data', (c) => { electronOut += c; });
  electron.stderr.on('data', (c) => { electronOut += c; });
  const ready = await waitFor(() => electronOut.includes('desktop-ready'), 30000);
  await wait(2500);
  const ui = await probeUi(serve.port);
  check('M18-8 Electron alerts view + mute switch + float badge live', ready && ui.ok, {
    ...ui, ready, electronOutput: electronOut.slice(-1200),
  });
} finally {
  if (electron?.pid) killTree(electron.pid);
  capture?.close();
  if (serve?.child) {
    serve.child.kill();
    await new Promise((resolve) => serve.child.on('exit', resolve));
  }
  await wait(500);
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (error) { process.stderr.write(`cleanup warning: ${error.message}\n`); }
}

// CDP probe against the temp Electron (port 9223).
async function probeUi(servePort) {
  const report = { ok: false };
  try {
    const list = await (await fetch('http://127.0.0.1:9223/json/list')).json();
    const dash = list.find((t) => t.type === 'page' && t.url.includes('dashboard.html'));
    const float = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    if (!dash || !float) return { ...report, error: 'targets missing' };
    const exceptions = [];
    const probe = async (target, steps) => {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      let id = 0;
      const pending = new Map();
      const send = (method, params = {}) => new Promise((res) => {
        const mid = ++id;
        // Bounded round-trip: a dead renderer must fail the check, not hang
        // the whole run on an evaluate whose reply never arrives.
        const timer = setTimeout(() => { pending.delete(mid); res(undefined); }, 15000);
        pending.set(mid, (value) => { clearTimeout(timer); res(value); });
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result ?? msg.error); pending.delete(msg.id); }
        if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description ?? 'exception');
      };
      await new Promise((res) => { ws.onopen = res; });
      await send('Runtime.enable');
      const evaluate = async (expression) => {
        const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        return out?.result?.value;
      };
      const out = await steps(evaluate);
      ws.close();
      return out;
    };
    report.dashboard = await probe(dash, async (evaluate) => {
      const ready = await waitFor(async () => {
        const value = await evaluate(`document.getElementById('ov-hero-value')?.textContent ?? ''`);
        return value !== '' && value !== '—';
      }, 15000);
      if (!ready) return { error: 'dashboard renderer not ready' };
      await evaluate(`document.querySelector('.nav-item[data-view="quality"]').click()`);
      await waitFor(async () => await evaluate(`!document.getElementById('view-quality').classList.contains('hidden')`), 5000);
      await evaluate(`document.querySelector('[data-qtab="alerts"]').click()`);
      await waitFor(async () => await evaluate(`document.getElementById('alerts-history').querySelectorAll('tbody tr').length > 0`), 8000);
      const before = await evaluate(`(() => ({
        rows: document.getElementById('alerts-history').querySelectorAll('tbody tr').length,
        thresholdRows: document.getElementById('alerts-thresholds').querySelectorAll('tbody tr').length,
        muteChecked: document.getElementById('alerts-mute').getAttribute('aria-checked'),
        summary: document.getElementById('alerts-summary').textContent,
      }))()`);
      await evaluate(`document.getElementById('alerts-mute').click()`);
      await wait(1200);
      const after = await evaluate(`document.getElementById('alerts-mute').getAttribute('aria-checked')`);
      // Leave the alerts page: while it is open the main window marks new
      // alerts read on purpose, so the float badge could never light up here.
      await evaluate(`document.querySelector('.nav-item[data-view="overview"]').click()`);
      await wait(600);
      return { before, after };
    });
    // Unmuted now: append one more over-threshold request; the float badge must light up.
    appendFileSync(logFile, quaLine(nowStamp(), 'm16') + '\n', 'utf8');
    await wait(2000);
    report.float = await probe(float, async (evaluate) => {
      await waitFor(async () => await evaluate(`!document.getElementById('alert-badge').hidden`), 8000);
      return evaluate(`(() => ({
        badgeHidden: document.getElementById('alert-badge').hidden,
        badgeText: document.getElementById('alert-badge').textContent,
      }))()`);
    });
    report.exceptions = exceptions;
    report.ok = report.dashboard?.before?.rows >= 5
      && report.dashboard?.before?.thresholdRows >= 7
      && report.dashboard?.before?.muteChecked === 'true'
      && report.dashboard?.after === 'false'
      && report.float?.badgeHidden === false
      && Number(report.float?.badgeText) >= 1
      && exceptions.length === 0;
    return report;
  } catch (error) {
    return { ...report, error: error.message };
  }
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);