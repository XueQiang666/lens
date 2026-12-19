#!/usr/bin/env node
// First-install onboarding acceptance: launch the real Electron shell against a
// fresh temp LENS_HOME (no desktop-settings.json), walk the dedicated wizard
// over CDP, and verify it finishes by showing the main window and persisting the
// onboarding flag.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { listAdapters } from '../src/adapters/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { stopServe } from '../desktop/serve-control.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const CDP_PORT = 9226;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}
function electronEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
function nowStamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function workbuddyLine(time, messageId) {
  const payload = {
    conversation_id: 'onboarding-c1', conversation_request_id: `r-${messageId}`, message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1200', completion_tokens: '300', total_tokens: '1500', ttft_ms: '500', total_cost_ms: '1200',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#onboarding] qua.end: ${JSON.stringify(payload)}`;
}
function cdpTargets(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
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
function logPayload(out, event) {
  const line = out.split('\n').find((item) => item.includes(`"event":"${event}"`));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

const home = mkdtempSync(join(tmpdir(), 'lens-onboarding-'));
const logsDir = join(home, 'logs');
mkdirSync(logsDir, { recursive: true });
const logFile = join(logsDir, '2026-12-20', 'onboarding-probe.log');
mkdirSync(dirname(logFile), { recursive: true });
writeFileSync(logFile, `${workbuddyLine(nowStamp(), 'onboarding-seed')}\n`, 'utf8');
const port = await freePort();
const disabled = Object.fromEntries(listAdapters().filter((adapter) => adapter !== 'workbuddy').map((adapter) => [adapter, { enabled: false }]));
writeFileSync(join(home, 'lens.config.json'), JSON.stringify({
  timezone: 'Asia/Shanghai',
  realtime: { port },
  sources: { ...disabled, workbuddy: { enabled: true, logsDir } },
}, null, 2), 'utf8');

let electron = null;
let onboarding = null;
let dashboard = null;
let electronOut = '';
let electronErr = '';
try {
  electron = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`, `--remote-debugging-port=${CDP_PORT}`], {
    cwd: projectRoot,
    env: electronEnv({ LENS_HOME: home }),
  });
  electron.stdout.on('data', (chunk) => { electronOut += chunk.toString('utf8'); });
  electron.stderr.on('data', (chunk) => { electronErr += chunk.toString('utf8'); });

  const ready = await waitForValue(async () => electronOut.includes('desktop-ready'), 30000);
  const readyPayload = logPayload(electronOut, 'desktop-ready');
  check('ONB-1 fresh install logs onboarding and defers the float',
    Boolean(ready) && readyPayload?.onboarding === true && readyPayload?.mainWindow?.visible === false,
    readyPayload ?? { stderr: electronErr.slice(-300) });

  const targets = await waitForValue(async () => {
    const list = await cdpTargets(CDP_PORT).catch(() => []);
    return list.some((t) => t.type === 'page' && t.url.includes('onboarding.html')) ? list : null;
  }, 20000);
  const onboardingTarget = targets?.find((t) => t.type === 'page' && t.url.includes('onboarding.html'));
  check('ONB-2 a dedicated onboarding window opens first', Boolean(onboardingTarget), { targets: targets?.map((t) => t.url) ?? [] });
  if (!onboardingTarget) throw new Error('onboarding target missing');
  const floatBefore = targets.find((t) => t.type === 'page' && t.url.includes('index.html'));
  check('ONB-2b the always-on-top float is not created during onboarding', !floatBefore, { floatBefore: floatBefore?.url ?? null });

  onboarding = await openProbe(onboardingTarget);
  const s0 = await onboarding.evaluate(`({
    title: document.title,
    steps: [...document.querySelectorAll('#ob-stepper li')].map((li) => li.dataset.step),
    active: document.querySelector('#ob-stepper li.active')?.dataset.step,
    panels: [...document.querySelectorAll('.ob-panel:not([hidden])')].map((s) => s.dataset.step),
    next: document.getElementById('ob-next')?.textContent,
    hasSkip: Boolean(document.getElementById('ob-skip')),
  })`);
  check('ONB-3 welcome step lists all five stages and starts the flow',
    s0?.active === 'welcome' && s0?.panels?.length === 1 && s0?.panels[0] === 'welcome'
      && ['welcome', 'collectors', 'import', 'settings', 'done'].every((step) => s0?.steps?.includes(step))
      && s0?.next === '开始配置' && s0?.hasSkip === true, s0);

  await onboarding.evaluate(`document.getElementById('ob-next').click()`);
  const sources = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      active: document.querySelector('#ob-stepper li.active')?.dataset.step,
      rows: document.querySelectorAll('#ob-collectors .ob-source').length,
      ready: document.getElementById('ob-serve-pill')?.classList.contains('ready'),
      enabled: Number(document.getElementById('ob-enabled-count')?.textContent),
      workbuddy: document.querySelector('#ob-collectors input[data-source="workbuddy"]')?.checked,
    })`);
    return v?.active === 'collectors' && v?.rows > 0 && v?.ready === true && v?.workbuddy === true ? v : null;
  }, 25000);
  check('ONB-4 collector step lists local sources and reports serve ready',
    Boolean(sources) && sources.enabled >= 1, sources);

  await onboarding.evaluate(`document.querySelector('#ob-collectors input[data-source="workbuddy"]').click()`);
  const toggledOff = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      checked: document.querySelector('#ob-collectors input[data-source="workbuddy"]')?.checked,
      enabled: Number(document.getElementById('ob-enabled-count')?.textContent),
    })`);
    return v?.checked === false && v?.enabled === 0 ? v : null;
  }, 8000);
  await onboarding.evaluate(`document.querySelector('#ob-collectors input[data-source="workbuddy"]').click()`);
  const toggledOn = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      checked: document.querySelector('#ob-collectors input[data-source="workbuddy"]')?.checked,
      enabled: Number(document.getElementById('ob-enabled-count')?.textContent),
    })`);
    return v?.checked === true && v?.enabled >= 1 ? v : null;
  }, 8000);
  check('ONB-5 collector switches persist through the loopback API', Boolean(toggledOff) && Boolean(toggledOn), { toggledOff, toggledOn });

  await onboarding.evaluate(`document.getElementById('ob-next').click()`);
  const imported = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      active: document.querySelector('#ob-stepper li.active')?.dataset.step,
      resultHidden: document.getElementById('ob-import-result')?.hidden,
      result: document.getElementById('ob-import-result')?.textContent ?? '',
      next: document.getElementById('ob-next')?.textContent,
      chips: document.querySelectorAll('#ob-import-list .ob-prog-chip').length,
      barNow: document.getElementById('ob-import-bar')?.getAttribute('aria-valuenow'),
    })`);
    return v?.active === 'import' && v?.resultHidden === false && v?.next === '下一步' ? v : null;
  }, 25000);
  check('ONB-6 first import finishes with source progress and a summary',
    Boolean(imported) && imported.result.includes('首轮导入完成') && imported.chips >= 1, imported);

  await onboarding.evaluate(`document.getElementById('ob-next').click()`);
  const prefs = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      active: document.querySelector('#ob-stepper li.active')?.dataset.step,
      autostart: document.getElementById('ob-autostart')?.checked,
      openMain: document.getElementById('ob-open-main')?.checked,
      updateCheck: document.getElementById('ob-update-check')?.checked,
      port: document.getElementById('ob-port')?.textContent,
    })`);
    return v?.active === 'settings' ? v : null;
  }, 8000);
  check('ONB-7 preferences default to showing the main window next launch',
    prefs?.autostart === false && prefs?.openMain === true && prefs?.updateCheck === false && prefs?.port === String(port), prefs);

  await onboarding.evaluate(`document.getElementById('ob-next').click()`);
  const done = await waitForValue(async () => {
    const v = await onboarding.evaluate(`({
      active: document.querySelector('#ob-stepper li.active')?.dataset.step,
      sources: document.getElementById('ob-done-sources')?.textContent,
      rows: document.getElementById('ob-done-rows')?.textContent,
      prefs: document.getElementById('ob-done-prefs')?.textContent,
      next: document.getElementById('ob-next')?.textContent,
    })`);
    return v?.active === 'done' ? v : null;
  }, 8000);
  check('ONB-8 done step summarizes sources, import and preferences',
    done?.sources === '1 个' && done?.next === '进入主界面' && String(done?.prefs).includes('启动主界面 开'), done);

  await onboarding.evaluate(`document.getElementById('ob-next').click()`);
  const finished = await waitForValue(async () => {
    const finishedLine = logPayload(electronOut, 'onboarding-finished');
    const shownLine = logPayload(electronOut, 'main-window-shown');
    return finishedLine && shownLine ? { finishedLine, shownLine } : null;
  }, 15000);
  const settingsFile = join(home, 'desktop-settings.json');
  const saved = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : null;
  check('ONB-9 finishing persists the flag and reveals the main window',
    finished?.finishedLine?.openMainOnStart === true && finished?.shownLine?.visible === true
      && saved?.onboardingDone === true && saved?.openMainOnStart === true,
    { finished, saved: saved && { onboardingDone: saved.onboardingDone, openMainOnStart: saved.openMainOnStart } });

  const afterTargets = await waitForValue(async () => {
    const list = await cdpTargets(CDP_PORT).catch(() => []);
    const hasOnboarding = list.some((t) => t.type === 'page' && t.url.includes('onboarding.html'));
    const hasFloat = list.some((t) => t.type === 'page' && t.url.includes('index.html'));
    const dash = list.find((t) => t.type === 'page' && t.url.includes('dashboard.html'));
    return !hasOnboarding && hasFloat && dash ? { list, dash } : null;
  }, 12000);
  check('ONB-10 onboarding closes, float opens, and the dashboard remains the main window',
    Boolean(afterTargets), { targets: afterTargets?.list?.map((t) => t.url) ?? [] });
  if (afterTargets?.dash) {
    dashboard = await openProbe(afterTargets.dash);
    const settings = await dashboard.evaluate(`window.lens.getSettings()`);
    check('ONB-11 dashboard bridge sees completed onboarding and the saved startup preference',
      settings?.onboardingDone === true && settings?.openMainOnStart === true, settings);
  }
  check('ONB-12 onboarding renderer raised no exceptions', onboarding.exceptions.length === 0, onboarding.exceptions);
} catch (error) {
  check('ONB-X verification ran to completion', false, { error: String(error?.stack ?? error), stderr: electronErr.slice(-500) });
} finally {
  onboarding?.close();
  dashboard?.close();
  if (electron && electron.exitCode === null) {
    killTree(electron.pid);
    await new Promise((resolve) => { electron.once('exit', resolve); setTimeout(resolve, 1500); });
  }
  await stopServe({ port, cliEntry: CLI_PATH }).catch(() => {});
  await wait(300);
  try { rmSync(home, { recursive: true, force: true }); } catch { /* WAL handle may linger briefly on Windows */ }
}

for (const item of results) {
  console.log(`${item.pass ? 'PASS' : 'FAIL'} ${item.name}${item.pass ? '' : ` :: ${JSON.stringify(item.evidence)}`}`);
}
const failed = results.filter((item) => !item.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
