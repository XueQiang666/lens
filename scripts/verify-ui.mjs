#!/usr/bin/env node
// UI acceptance: a real Electron renderer over CDP against a temp serve.
// Why this seam: ticket 01 is about what the user sees after an action fails on
// a view whose filter bar is hidden; ticket 02 is about whether the docked strip
// really lets clicks through and really takes a drag from the readout. Source
// guards can prove the code shape, not the visible outcome.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { listAdapters } from '../src/adapters/index.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { assertRenderHealth } from './render-health.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const CDP_PORT = 9225;
const DEVICE_SCALE = Number(process.env.LENS_UI_SCALE ?? 1);
if (!Number.isFinite(DEVICE_SCALE) || DEVICE_SCALE < 1 || DEVICE_SCALE > 4) throw new Error('LENS_UI_SCALE must be between 1 and 4');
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
// 12,345 input / 2,345 output: past the 10,000 threshold, so an abbreviated
// table cell would read "1.2万" instead of the row's own number.
function quaLine(time, messageId) {
  const payload = {
    conversation_id: 'c1', conversation_request_id: `r-${messageId}`, message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '12345', completion_tokens: '2345', total_tokens: '14690', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#ui] qua.end: ${JSON.stringify(payload)}`;
}
function startServe(home, dbPath, port = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--db', dbPath, '--port', String(port), '--interval', '200', '--idle-interval', '500', '--json'], { env: { ...process.env, LENS_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return { evaluate, send, exceptions, close: () => ws.close() };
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
let floatProbe = null;
try {
  const init = cli(['init', '--db', dbPath], { LENS_HOME: home });
  const ingest = cli(['ingest', '--source', 'workbuddy', '--db', dbPath], { LENS_HOME: home });
  check('UI-0 seeded temp home', init.status === 0 && ingest.status === 0, { init: init.status, ingest: ingest.status });

  serve = await startServe(home, dbPath);
  const { port } = serve;
  check('UI-0b temp serve is listening', Boolean(readServeAuth(home, { port })?.token), { port });
  writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: false, port, floatMode: 'detailed', onboardingDone: true }), 'utf8');

  let electronOut = '';
  let electronErr = '';
  electron = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`, `--force-device-scale-factor=${DEVICE_SCALE}`, `--remote-debugging-port=${CDP_PORT}`], { cwd: projectRoot, env: electronEnv({ LENS_HOME: home }) });
  electron.stdout.on('data', (c) => { electronOut += c; });
  electron.stderr.on('data', (c) => { electronErr += c; });
  const ready = await waitForValue(async () => electronOut.includes('desktop-ready'), 30000);
  const targets = ready ? await cdpTargets(CDP_PORT).catch(() => []) : [];
  const dash = targets.find((t) => t.type === 'page' && t.url.includes('dashboard.html'));
  check('UI-1 Electron shell boots with the dashboard renderer', Boolean(ready) && Boolean(dash), { ready: Boolean(ready), targets: targets.length, stderr: electronErr.slice(0, 200) });
  if (!dash) throw new Error('dashboard target missing');

  probe = await openProbe(dash);
  const { evaluate } = probe;
  // The CDP target exists before the document finishes parsing; probing then
  // yields a null #notices and a hero read that silently passes on `undefined`.
  const domReady = await waitForValue(async () => (await evaluate(`document.readyState`)) === 'complete', 20000);
  check('UI-2 the dashboard document finished loading', Boolean(domReady), { domReady: Boolean(domReady) });
  const dpiState = await evaluate(`({ dpi: window.devicePixelRatio, width: innerWidth, height: innerHeight, overflowX: document.documentElement.scrollWidth - innerWidth })`);
  check('UI-2b the real Electron window honors the requested device scale without horizontal overflow',
    dpiState?.dpi >= DEVICE_SCALE && dpiState.overflowX <= 1,
    { requestedScale: DEVICE_SCALE, ...dpiState });
  // Sampled here, before a single click: later checks open the main window on
  // purpose (settings, the alert landing), so the cold-start fact only exists
  // in the first seconds after boot.
  const coldVisibility = await evaluate(`document.visibilityState`);
  await waitForValue(async () => evaluate(`document.getElementById('ov-hero-value')?.textContent ?? '—'`).then((text) => text !== '—'), 15000);

  const liveHost = await evaluate(`(() => { const n = document.getElementById('notices'); return n ? n.getAttribute('role') + '|' + n.getAttribute('aria-live') : ''; })()`);
  check('UI-3 notice host is an always-present live region', liveHost === 'status|polite', { liveHost });

  await evaluate(`document.querySelector('[data-view="collectors"]')?.click()`);
  const gridReady = await waitForValue(async () => (await evaluate(`document.querySelectorAll('.mgr-card').length`)) > 0, 15000);
  const filterHidden = await evaluate(`document.getElementById('filterbar')?.classList.contains('hidden')`);
  check('UI-4 collector view renders cards and hides the filter bar', Boolean(gridReady) && filterHidden === true, { gridReady, filterHidden });

  // Success path: a confirmation must clear itself, not pile up.
  await evaluate(`document.querySelector('.switch[data-source="workbuddy"]')?.click()`);
  const infoText = await waitForValue(async () => {
    const text = await evaluate(`document.querySelector('#notices [data-level="info"] .notice-text')?.textContent ?? ''`);
    return String(text).includes('采集器') ? text : '';
  }, 5000);
  check('UI-5 a successful toggle confirms itself', Boolean(infoText), { infoText });
  // Not dismissed on the spot, gone on its own soon after: poll instead of
  // pinning one wall-clock wait, which drifts under a loaded CI machine.
  await wait(3000);
  const infoEarly = await evaluate(`document.querySelectorAll('#notices [data-level="info"]').length`);
  const infoCleared = await waitForValue(async () => (await evaluate(`document.querySelectorAll('#notices [data-level="info"]').length`)) === 0, 9000, 150);
  check('UI-6 the confirmation clears itself after the info timeout', infoEarly === 1 && Boolean(infoCleared), { infoEarly, cleared: Boolean(infoCleared) });

  // ---- ticket 03: record tables are exact, readings stay abbreviated ----
  const heroReading = await evaluate(`document.getElementById('ov-hero-value')?.textContent ?? ''`);
  check('UI-7 the overview hero still abbreviates its reading', String(heroReading).endsWith('万'), { heroReading });

  await evaluate(`document.querySelector('[data-view="dist"]')?.click()`);
  const sourceRow = await waitForValue(async () => {
    const rows = await evaluate(`[...document.querySelectorAll('#source-table tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent.trim()))`);
    return Array.isArray(rows) ? rows.find((cells) => String(cells[0]).includes('WorkBuddy')) ?? null : null;
  }, 15000);
  check('UI-8 the source table prints exact token counts',
    sourceRow?.[2] === '12,345' && sourceRow?.[4] === '2,345' && sourceRow?.[5] === '14,690',
    { sourceRow });

  const rowClicked = await evaluate(`(() => {
    const row = [...document.querySelectorAll('#source-table tbody tr')].find((tr) => tr.children[0]?.textContent.includes('WorkBuddy'));
    if (!row) return false;
    row.click();
    return true;
  })()`);
  const drillCells = await waitForValue(async () => {
    const cells = await evaluate(`[...document.querySelectorAll('#drill-table tbody tr td')].map((td) => td.textContent.trim())`);
    return Array.isArray(cells) && cells.length ? cells : null;
  }, 15000);
  const drillJoined = (drillCells ?? []).join(' | ');
  check('UI-9 the drill table prints the same exact numbers as the row it came from',
    Boolean(rowClicked) && drillCells?.[4] === '12,345' && drillCells?.[6] === '2,345' && drillCells?.[7] === '14,690' && !/[万亿]/.test(drillJoined),
    { rowClicked, drillCells: (drillCells ?? []).slice(0, 8) });

  const drillSummary = await evaluate(`document.getElementById('drill-summary')?.textContent ?? ''`);
  check('UI-10 the drill summary reads exactly like the table under it',
    String(drillSummary).includes('输入 12,345') && String(drillSummary).includes('总 14,690'),
    { drillSummary });

  await evaluate(`document.getElementById('drill-back')?.click()`);
  await evaluate(`document.querySelector('[data-view="collectors"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('.mgr-card').length`)) > 0, 10000);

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
  check('UI-11 a failed toggle surfaces a visible error within one second', Boolean(clicked) && Boolean(noticeText) && elapsedMs < 1000, { clicked, noticeText, elapsedMs });
  check('UI-12 the failure is not written into the hidden filter note', !String(filterNote).includes('切换'), { filterNote });
  check('UI-13 the clicked card carries the error in place', String(inlineError).includes('失败'), { inlineError });

  await evaluate(`document.querySelector('.switch[data-source="workbuddy"]')?.click()`);
  await wait(900);
  const noticeCount = await evaluate(`document.querySelectorAll('#notices [data-level="error"]').length`);
  check('UI-14 repeating the failure refreshes one notice instead of stacking', noticeCount === 1, { noticeCount });

  await wait(6500);
  const errorTexts = await evaluate(`[...document.querySelectorAll('#notices [data-level="error"] .notice-text')].map((n) => n.textContent)`);
  const stillThere = Array.isArray(errorTexts) && errorTexts.some((text) => String(text).includes('切换 WorkBuddy 采集器失败'));
  check('UI-15 an error notice persists past the info timeout', stillThere, { errorTexts });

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
  check('UI-16 the collector view renders without horizontal overflow', health.ok, health);
  check('UI-17 the renderer raised no exception', probe.exceptions.length === 0, { exceptions: probe.exceptions.slice(0, 3) });

  // ---- ticket 02: the docked strip -----------------------------------------
  await evaluate(`window.lens.openDashboard('float')`);
  const floatTarget = await waitForValue(async () => {
    const list = await cdpTargets(CDP_PORT).catch(() => []);
    return list.find((target) => target.type === 'page' && String(target.url).includes('renderer/index.html'));
  }, 15000);
  check('UI-18 the float window is its own CDP target', Boolean(floatTarget), { found: Boolean(floatTarget) });
  if (!floatTarget) throw new Error('float target missing');
  floatProbe = await openProbe(floatTarget);
  const fEval = floatProbe.evaluate;
  const pointer = () => evaluate(`window.lens.getFloatPointerState()`);

  // Baseline preference is off, so anything that turns the ignore flag on in
  // the next step is the dock override, not the saved setting.
  await evaluate(`window.lens.setClickThrough(false)`);
  const baseState = await waitForValue(async () => {
    const state = await pointer();
    return state?.docked === false && state?.ignore === false ? state : null;
  }, 5000);
  check('UI-19 the undocked float stays interactive', Boolean(baseState), baseState);

  await evaluate(`document.getElementById('open-settings')?.click()`);
  await waitForValue(async () => evaluate(`Boolean(document.querySelector('[data-floatmode="dock"]'))`), 10000);
  await wait(300);
  await evaluate(`document.querySelector('[data-floatmode="dock"]')?.click()`);
  const dockState = await waitForValue(async () => {
    const state = await pointer();
    return state?.docked === true ? state : null;
  }, 10000);
  check('UI-20 dock mode forces the float to ignore the pointer', dockState?.ignore === true && dockState?.storedClickThrough === false, dockState);

  const row = await waitForValue(async () => {
    const value = await evaluate(`(() => { const b = document.getElementById('clickthrough'); return { checked: b?.checked, disabled: b?.disabled, desc: document.getElementById('clickthrough-desc')?.textContent ?? '' }; })()`);
    return value?.disabled === true ? value : null;
  }, 5000);
  check('UI-21 settings shows pass-through as on and locked while docked', row?.checked === true && row?.desc.includes('吸附') && row?.desc.includes('关'), row);

  const hint = await fEval(`(() => { const el = document.getElementById('dock-hint'); if (!el) return null; return { display: getComputedStyle(el).display, text: el.textContent.replace(/\\s+/g, ' ').trim() }; })()`);
  check('UI-22 the dock strip carries a visible pass-through hint', Boolean(hint) && hint.display !== 'none' && hint.text.includes('穿透中'), hint);

  // The hint shares the strip with the readout: it must not push the request
  // count under the control cluster (which is absolutely positioned on top).
  const dockLayout = await fEval(`(() => {
    const app = document.getElementById('app');
    const sub = document.getElementById('th-sub').getBoundingClientRect();
    const controls = document.querySelector('.f-controls').getBoundingClientRect();
    return { overflow: app.scrollWidth - app.clientWidth, subRight: Math.round(sub.right), controlsLeft: Math.round(controls.left) };
  })()`);
  check('UI-23 the dock strip still fits its readout beside the hint', dockLayout.overflow <= 1 && dockLayout.subRight <= dockLayout.controlsLeft - 4, dockLayout);

  const point = await fEval(`(() => { const r = document.getElementById('f-body').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await floatProbe.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0 });
  const hoverState = await waitForValue(async () => {
    const state = await pointer();
    return state?.ignore === false ? state : null;
  }, 5000);
  check('UI-24 hovering the readout reclaims the pointer', Boolean(hoverState) && hoverState.docked === true, hoverState);

  await floatProbe.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  const dragging = await waitForValue(async () => (await fEval(`document.body.classList.contains('dragging')`)) === true, 3000);
  await floatProbe.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  check('UI-25 a press on the readout starts a window move', dragging === true, { dragging });

  const buttonDrag = await fEval(`(() => {
    document.body.classList.remove('dragging');
    document.getElementById('btn-hide').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    return document.body.classList.contains('dragging');
  })()`);
  check('UI-26 pressing a strip button does not start a drag', buttonDrag === false, { buttonDrag });

  // The mode menu is ~130px tall and the strip is 52px, so the button has to
  // leave dock before it can offer anything. Clicking it must therefore be the
  // way out, not a menu clipped by the window edge.
  await fEval(`document.getElementById('btn-mode').click()`);
  const offDockByMenu = await waitForValue(async () => {
    const value = await fEval(`({ dock: document.body.classList.contains('dock'), menu: document.getElementById('mode-menu').hidden === false })`);
    return value?.dock === false && value?.menu === true ? value : null;
  }, 8000);
  check('UI-26b the dock strip leaves for the mode menu it cannot fit', Boolean(offDockByMenu), offDockByMenu);
  await fEval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  // Back into the strip: the checks below leave it through the settings row.
  await evaluate(`document.querySelector('[data-floatmode="dock"]')?.click()`);
  await waitForValue(async () => (await pointer())?.docked === true, 10000);

  await evaluate(`document.querySelector('[data-floatmode="detailed"]')?.click()`);
  // Wait for both halves of "left the strip": the body class flips first, the
  // ignore flag follows one main-process round trip later. Reading once on the
  // class change reports ignore=true for a window that is already interactive.
  const leftState = await waitForValue(async () => {
    const state = await pointer();
    return state?.docked === false && state?.ignore === false ? state : null;
  }, 10000);
  check('UI-27 leaving dock restores the stored pass-through preference', leftState?.docked === false && leftState?.storedClickThrough === false, leftState);

  // 重复的同向请求必须是空操作：连着退出两次不能把窗口重置回保存的矩形，
  // 那正是两条入口交错时用户看到的“位置凭空跳走”。高度不参与比较——退出
  // 吸附本来就会按内容重新贴一次高度，位置和宽度才是用户眼里的“原位”。
  const beforeDock = await evaluate(`window.lens.getFloatBounds()`);
  await evaluate(`document.querySelector('[data-floatmode="dock"]')?.click()`);
  await waitForValue(async () => (await pointer())?.docked === true, 10000);
  await evaluate(`document.querySelector('[data-floatmode="detailed"]')?.click()`);
  await evaluate(`document.querySelector('[data-floatmode="detailed"]')?.click()`);
  const backAgain = await waitForValue(async () => {
    const state = await pointer();
    return state?.docked === false && state?.ignore === false ? state : null;
  }, 10000);
  const afterBounds = await evaluate(`window.lens.getFloatBounds()`);
  const samePlace = Boolean(beforeDock && afterBounds)
    && Math.abs(afterBounds.x - beforeDock.x) <= 1 && Math.abs(afterBounds.y - beforeDock.y) <= 1
    && Math.abs(afterBounds.width - beforeDock.width) <= 1;
  check('UI-27b leaving the strip twice keeps the float where it was', Boolean(backAgain) && samePlace, { backAgain, beforeDock, afterBounds });

  const rowBack = await waitForValue(async () => {
    const value = await evaluate(`(() => { const b = document.getElementById('clickthrough'); return { checked: b?.checked, disabled: b?.disabled }; })()`);
    return value?.disabled === false ? value : null;
  }, 5000);
  check('UI-28 the settings row unlocks after leaving dock', rowBack?.checked === false, rowBack);

  const hintGone = await fEval(`getComputedStyle(document.getElementById('dock-hint')).display`);
  check('UI-29 the dock hint disappears outside dock mode', hintGone === 'none', { hintGone });
  check('UI-30 the float renderer raised no exception', floatProbe.exceptions.length === 0, { exceptions: floatProbe.exceptions.slice(0, 3) });

  // ---- ticket 04: live / stale / offline on the float ----------------------
  // Serve died before the dock checks; bring it back on the same port so the
  // float can be watched through a full live → offline → live cycle.
  serve = await startServe(home, dbPath, port);
  const liveAgain = await waitForValue(async () => (await fEval(`document.body.dataset.stream`)) === 'live', 20000);
  check('UI-31 the float returns to live once serve is reachable again', Boolean(liveAgain), { liveAgain: Boolean(liveAgain) });

  const liveUi = await fEval(`(() => ({
    status: document.getElementById('status').textContent,
    timeHidden: document.getElementById('last-update').hidden,
    timeText: document.getElementById('last-update').textContent,
  }))()`);
  check('UI-32 a live float hides the last-update line', liveUi?.timeHidden === true && ['活跃', '空闲', '在线'].includes(liveUi?.status), liveUi);

  // 40% visibility: the text must not fade with the panel. Read the three
  // values that produce the paint (theme panel, text, mask alpha) and compute
  // the ratio against a white and a black wallpaper.
  const contrastAt40 = async (theme) => {
    await fEval(`window.lens.setFloatSettings({ opacity: 40, theme: '${theme}' })`);
    await wait(250);
    return fEval(`(() => {
      const hex = (value) => { const n = parseInt(String(value).trim().slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
      const lum = (c) => { const v = c.map((x) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
      const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      const cs = getComputedStyle(document.body);
      const panel = hex(cs.getPropertyValue('--panel'));
      const text = hex(cs.getPropertyValue('--text'));
      const alpha = Number(cs.getPropertyValue('--panel-alpha'));
      const over = (wall) => panel.map((v, i) => Math.round(v * alpha + wall[i] * (1 - alpha)));
      return {
        theme: document.body.dataset.theme,
        alpha: Number(alpha.toFixed(3)),
        appOpacity: getComputedStyle(document.getElementById('app')).opacity,
        bgImage: getComputedStyle(document.querySelector('.float')).backgroundImage.slice(0, 160),
        white: Number(ratio(text, over([255, 255, 255])).toFixed(2)),
        black: Number(ratio(text, over([0, 0, 0])).toFixed(2)),
      };
    })()`);
  };
  const onDark = await contrastAt40('void');
  const onLight = await contrastAt40('sugar');
  check('UI-33 40% visibility keeps the text opaque and the dark theme readable',
    onDark?.appOpacity === '1' && onDark?.white >= 4.5 && onDark?.black >= 4.5,
    { onDark, onLight });
  // A theme-less declaration freezes the first theme's colours into the variable
  // (var() inside a custom property resolves where it is declared), so the two
  // themes must paint different fills or the panel is stuck on one palette.
  check('UI-34 the mask is applied to each theme\'s own fill, not a frozen one',
    Boolean(onLight?.bgImage) && onLight.bgImage !== onDark?.bgImage
      && onLight?.white >= 4.5 && onLight?.black >= 4.5 && onLight?.alpha <= 0.72,
    { onLight, painted: { dark: onDark?.bgImage, light: onLight?.bgImage } });

  await fEval(`window.lens.setFloatSettings({ theme: 'void' })`);
  const beforeKill = Date.now();
  killTree(serve.child.pid);
  serve = null;
  const offlineAt = await waitForValue(async () => (await fEval(`document.body.dataset.stream`)) === 'offline', 20000, 120);
  const offlineMs = Date.now() - beforeKill;
  check('UI-35 the float reports offline within ten seconds of serve dying', Boolean(offlineAt) && offlineMs < 10000, { offlineMs });

  const offlineUi = await fEval(`(() => {
    const time = document.getElementById('last-update');
    const body = document.getElementById('f-body');
    const sweep = getComputedStyle(document.querySelector('.th-sweep'));
    return {
      status: document.getElementById('status').textContent,
      timeHidden: time.hidden,
      timeText: time.textContent,
      bodyOpacity: getComputedStyle(body).opacity,
      sweepAnimation: sweep.animationName,
    };
  })()`);
  check('UI-36 an offline float says so and shows when the reading was taken',
    offlineUi?.status === '离线' && offlineUi?.timeHidden === false && /最后更新 \d{2}:\d{2}/.test(String(offlineUi?.timeText)),
    offlineUi);
  check('UI-37 offline dims the readings and parks the heartbeat animations',
    offlineUi?.bodyOpacity === '0.62' && offlineUi?.sweepAnimation === 'none', offlineUi);

  // Freezing must be behavioural, not just a paused CSS animation: a beat fires
  // every 3s, so an unchanged trace across 4s proves nothing is being invented.
  const ecgBefore = await fEval(`document.getElementById('ecg-trace').getAttribute('d')`);
  const deltaBefore = await fEval(`document.getElementById('th-delta').textContent`);
  await wait(4000);
  const ecgAfter = await fEval(`document.getElementById('ecg-trace').getAttribute('d')`);
  const deltaAfter = await fEval(`document.getElementById('th-delta').textContent`);
  check('UI-38 the heartbeat and the delta badge stay frozen while offline',
    Boolean(ecgBefore) && ecgBefore === ecgAfter && deltaBefore === deltaAfter,
    { same: ecgBefore === ecgAfter && deltaBefore === deltaAfter, ecg: String(ecgBefore).slice(0, 40), deltaBefore, deltaAfter });

  await fEval(`window.lens.setFloatSettings({ mode: 'compact' })`);
  await wait(400);
  const compactSignal = await fEval(`(() => ({
    stream: document.body.dataset.stream,
    status: getComputedStyle(document.getElementById('status')).display,
    time: getComputedStyle(document.getElementById('last-update')).display,
  }))()`);
  check('UI-39 compact mode keeps the offline signal visible', compactSignal?.stream === 'offline' && compactSignal?.status !== 'none' && compactSignal?.time !== 'none', compactSignal);

  await fEval(`window.lens.setFloatSettings({ mode: 'dock' })`);
  await wait(600);
  const dockSignal = await fEval(`(() => {
    const dot = getComputedStyle(document.getElementById('status'), '::before');
    return {
      stream: document.body.dataset.stream,
      status: getComputedStyle(document.getElementById('status')).display,
      statusText: document.getElementById('status').textContent,
      time: getComputedStyle(document.getElementById('last-update')).display,
      timeText: document.getElementById('last-update').textContent,
      dotWidth: dot.width,
      dotColor: dot.backgroundColor,
    };
  })()`);
  check('UI-40 the docked strip shows the state dot and the last-update time',
    dockSignal?.status !== 'none' && dockSignal?.time !== 'none' && dockSignal?.dotWidth === '6px'
      && dockSignal?.statusText === '离线' && /最后更新 \d{2}:\d{2}/.test(String(dockSignal?.timeText)),
    dockSignal);

  // Three sources and three live sessions for the ticket-05 layout. Serve is
  // down here, so the rows land in the database and the next process loads them
  // (a live serve caches its totals and would not see a side write).
  {
    const db = openDatabase(dbPath);
    const at = Date.now();
    insertEvents(db, [
      { source: 'workbuddy', event_id: 'ui-s1', session_id: 'ui-session-alpha', project_key: 'lens', ts_utc: new Date(at - 3000).toISOString(), input_tokens: 1200, output_tokens: 300, model_display: 'hy4flash-free', status: 'completed' },
      { source: 'qoder', event_id: 'ui-s2', session_id: 'ui-session-beta', project_key: 'novel', ts_utc: new Date(at - 2000).toISOString(), input_tokens: 700, output_tokens: 120, model_display: 'qoder-pro', status: 'completed' },
      { source: 'claude-code', event_id: 'ui-s3', session_id: 'ui-session-gamma', project_key: 'harness', ts_utc: new Date(at - 1000).toISOString(), input_tokens: 400, output_tokens: 90, model_display: 'sonnet', status: 'completed' },
    ]);
    db.close();
  }
  serve = await startServe(home, dbPath, port);
  const recovered = await waitForValue(async () => (await fEval(`document.body.dataset.stream`)) === 'live', 20000);
  const recoveredUi = await fEval(`(() => ({
    status: document.getElementById('status').textContent,
    timeHidden: document.getElementById('last-update').hidden,
    bodyOpacity: getComputedStyle(document.getElementById('f-body')).opacity,
  }))()`);
  check('UI-41 recovery returns the strip to live and clears the stale markers',
    Boolean(recovered) && recoveredUi?.timeHidden === true && recoveredUi?.bodyOpacity === '1' && ['活跃', '空闲', '在线'].includes(recoveredUi?.status),
    { recovered: Boolean(recovered), recoveredUi });

  await fEval(`window.lens.setFloatSettings({ mode: 'detailed', opacity: 100 })`);
  await wait(300);
  const fullPaint = await fEval(`getComputedStyle(document.querySelector('.float')).backgroundImage.slice(0, 160)`);
  check('UI-42 the mask actually drives the painted fill, not just the variable',
    Boolean(fullPaint) && fullPaint !== onDark?.bgImage, { at40: onDark?.bgImage, at100: fullPaint });
  check('UI-43 the float renderer raised no exception during the outage', floatProbe.exceptions.length === 0, { exceptions: floatProbe.exceptions.slice(0, 3) });

  // ---- ticket 05: the height follows the content --------------------------
  const lists = () => fEval(`(() => ({
    rows: { sources: document.querySelectorAll('#today .src-row').length, sessions: document.querySelectorAll('#sessions .sess-row').length },
    chips: [...document.querySelectorAll('[data-more]')].map((b) => ({ kind: b.dataset.more, text: b.textContent.trim(), hidden: b.hidden })),
    height: innerHeight,
    overflow: (() => { const b = document.getElementById('f-body'); return b.scrollHeight - b.clientHeight; })(),
  }))()`);
  const chipOf = (state, kind) => (state?.chips ?? []).find((c) => c.kind === kind) ?? {};

  const collapsed = await waitForValue(async () => {
    const value = await lists();
    return value?.rows.sources === 2 && value?.rows.sessions === 2 ? value : null;
  }, 10000);
  check('UI-44 both lists open with two rows and a +N chip',
    Boolean(collapsed) && /^\+\d+$/.test(String(chipOf(collapsed, 'sources').text))
      && /^\+\d+$/.test(String(chipOf(collapsed, 'sessions').text))
      && chipOf(collapsed, 'sources').hidden === false,
    collapsed);

  // Default geometry, measured rather than assumed: the window may already have
  // fitted itself, so what matters is that the fitted height is <= 380 and that
  // nothing scrolls at it (a taller window can only show more).
  await fEval(`window.lens.setFloatBounds({ width: 320, height: 380 })`);
  await wait(400);
  const atDefault = await lists();
  check('UI-45 three sources and three sessions fit the default 320x380',
    atDefault?.height <= 380 && atDefault?.overflow <= 1 && atDefault?.rows.sources === 2,
    atDefault);

  const heightBeforeExpand = atDefault?.height ?? 0;
  await fEval(`document.querySelector('[data-more="sources"]').click()`);
  await wait(600);
  const opened = await lists();
  check('UI-46 expanding a list shows every row and still does not scroll',
    opened?.rows.sources >= 3 && chipOf(opened, 'sources').text === '收起'
      && chipOf(opened, 'sources').hidden === false && opened?.overflow <= 1,
    opened);

  await fEval(`document.querySelector('[data-more="sources"]').click()`);
  await wait(600);
  const closed = await lists();
  check('UI-47 collapsing restores two rows and gives the height back',
    closed?.rows.sources === 2 && /^\+\d+$/.test(String(chipOf(closed, 'sources').text))
      && closed?.height <= heightBeforeExpand + 1,
    { before: heightBeforeExpand, after: closed?.height, closed });

  // A real grip press (the renderer reads the OS cursor, so the move is zero):
  // the window is now the user's to size and the auto fit must stop touching it.
  await fEval(`document.querySelector('.grip-se').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`);
  await wait(300);
  await fEval(`window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
  await wait(400);
  await fEval(`window.lens.setFloatBounds({ width: 720, height: 680 })`);
  await wait(1600);
  const held = await fEval(`(() => {
    const app = document.getElementById('app');
    return { height: innerHeight, width: innerWidth, overflowX: app.scrollWidth - app.clientWidth, overflowY: (() => { const b = document.getElementById('f-body'); return b.scrollHeight - b.clientHeight; })() };
  })()`);
  check('UI-48 a manual grip resize ends the automatic height for this session',
    held?.height === 680 && held?.overflowY <= 1, held);
  const floatHealth = assertRenderHealth({
    viewReport: { float: { text: (await fEval(`document.getElementById('app').innerText.trim().length`)) ?? 0, height: held?.height ?? 0, overflow: held?.overflowX > 1 } },
    exceptions: floatProbe.exceptions, consoleErrors: [],
  });
  check('UI-49 the widest size renders without horizontal overflow', floatHealth.ok && held?.overflowX <= 1, { held, floatHealth });

  // Minimum height: the header, the hero reading and the footer must all be
  // whole — the sections under them may scroll, the frame itself may not clip.
  await fEval(`window.lens.setFloatBounds({ width: 320, height: 160 })`);
  await wait(500);
  const atMin = await fEval(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }; };
    return {
      height: innerHeight,
      header: box(document.getElementById('f-drag')),
      hero: box(document.getElementById('today-hero')),
      body: box(document.getElementById('f-body')),
      foot: box(document.querySelector('.f-foot')),
    };
  })()`);
  check('UI-50 the minimum height keeps the header, the hero and the footer whole',
    atMin?.height === 160 && atMin.hero.height > 0
      && atMin.hero.top >= atMin.header.bottom - 1 && atMin.hero.bottom <= atMin.body.bottom + 1
      && atMin.hero.bottom <= atMin.foot.top + 1 && atMin.foot.bottom <= atMin.height,
    atMin);

  // ---- ticket 06: mode menu and alert landing ------------------------------
  await fEval(`window.lens.setFloatSettings({ mode: 'detailed' })`);
  await wait(300);
  const modeUi = await fEval(`(() => {
    document.getElementById('btn-mode').click();
    const menu = document.getElementById('mode-menu');
    return {
      hidden: menu.hidden,
      items: [...menu.querySelectorAll('[data-mode]')].map((b) => ({ mode: b.dataset.mode, checked: b.getAttribute('aria-checked') })),
      collectorsInMenu: Boolean(menu.querySelector('#btn-collectors')),
      buttons: document.querySelectorAll('.f-btn').length,
    };
  })()`);
  check('UI-51 the float header has four buttons and a mode menu holding three modes plus collectors',
    modeUi?.hidden === false && modeUi?.items?.length === 3
      && modeUi.items.some((item) => item.mode === 'detailed' && item.checked === 'true')
      && modeUi?.collectorsInMenu === true && modeUi?.buttons === 4,
    modeUi);

  await fEval(`document.querySelector('[data-mode="compact"]').click()`);
  const compactByMenu = await waitForValue(async () => (await fEval(`document.body.classList.contains('compact')`)) === true, 5000);
  const menuClosed = await fEval(`document.getElementById('mode-menu').hidden`);
  check('UI-52 switching mode from the float itself takes two clicks and closes the menu',
    Boolean(compactByMenu) && menuClosed === true, { compactByMenu: Boolean(compactByMenu), menuClosed });
  await fEval(`window.lens.setFloatSettings({ mode: 'detailed' })`);
  await wait(250);

  // Electron reports visibilityState "visible" for a window created with
  // show:false, so the page cannot prove it is unshown (the main-process log in
  // UI-54 does that). What only a genuinely warmed background window can show is
  // this: a live stream, established before anyone asked to see it.
  const streamAtBoot = await waitForValue(async () => {
    const state = await evaluate(`window.lens.getStreamState()`);
    return state?.connected === true ? state : null;
  }, 20000);
  check('UI-53 cold start warms the dashboard stream before it is ever shown',
    Boolean(streamAtBoot), streamAtBoot ?? { coldVisibility });
  check('UI-54 the startup log agrees the main window was not shown',
    (() => {
      try {
        const line = electronOut.split('\n').find((l) => l.includes('"desktop-ready"'));
        const payload = JSON.parse(line);
        return payload.mainWindow.visible === false && payload.openMainOnStart === false;
      } catch { return false; }
    })(), { readyLine: electronOut.split('\n').find((l) => l.includes('"desktop-ready"'))?.slice(0, 240) });

  // The badge belongs to the float window (the dashboard's own counter is
  // #alerts-nav-badge), so both the setup and the click go through fEval. The
  // handler starts with setAlertBadge(0): text → '0', hidden → true. That is how
  // the handoff is observed — the contextBridge object is frozen, so it cannot
  // be spied on directly.
  await fEval(`(() => {
    const badge = document.getElementById('alert-badge');
    badge.textContent = '7';
    badge.hidden = false;
  })()`);
  await evaluate(`window.lens.onNavigate((view) => { window.__navSeen = (window.__navSeen || []).concat(view); })`);
  const bridgeShape = await fEval(`({ open: typeof window.lens.openDashboard, ack: typeof window.lens.ackAlerts })`);
  await fEval(`document.getElementById('alert-badge').click()`);
  const afterClick = await waitForValue(async () => {
    const value = await fEval(`({
      hidden: document.getElementById('alert-badge').hidden,
      text: document.getElementById('alert-badge').textContent,
    })`);
    return value?.hidden === true && value.text === '0' ? value : null;
  }, 6000);
  check('UI-55 the float alert badge runs its handler and hands off to the bridge',
    bridgeShape?.open === 'function' && bridgeShape?.ack === 'function' && Boolean(afterClick),
    { bridgeShape, afterClick });
  // Keep the last sample so a timeout reports what the window actually showed
  // instead of a bare null.
  let alertSeen = null;
  const alertLanding = await waitForValue(async () => {
    alertSeen = await evaluate(`({
      alertsView: document.getElementById('view-quality')?.classList.contains('hidden') === false,
      alertsTab: document.getElementById('tab-quality-alerts')?.classList.contains('hidden') === false,
      nav: document.querySelector('.nav-item[data-view="quality"]')?.classList.contains('active') === true,
      badgeHidden: document.getElementById('alerts-nav-badge')?.hidden,
      visible: document.visibilityState,
      view: document.querySelector('.view:not(.hidden)')?.id ?? null,
      navSeen: window.__navSeen ?? [],
    })`);
    return alertSeen?.alertsView && alertSeen.alertsTab && alertSeen.nav ? alertSeen : null;
  }, 12000);
  check('UI-55b the alert view arrives with its tab, nav item and cleared badge',
    Boolean(alertLanding) && alertLanding.badgeHidden === true && alertLanding.visible === 'visible',
    alertLanding ?? alertSeen);
  const sharedUnread = await evaluate(`window.lens.getAlertUnread()`);
  const floatBadgeHidden = await fEval(`document.getElementById('alert-badge').hidden`);
  check('UI-56 acknowledging in one window clears the unread count for both',
    sharedUnread === 0 && floatBadgeHidden === true, { sharedUnread, floatBadgeHidden });

  // ---- ticket 08: nav, tabs, caliber scope --------------------------------
  await evaluate(`document.querySelector('[data-view="dist"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('#source-table tbody tr').length`)) > 0, 12000);
  const tabSemantics = await evaluate(`(() => {
    const dims = document.getElementById('dist-dims');
    return {
      cls: dims.className,
      role: dims.getAttribute('role'),
      firstRole: dims.querySelector('[data-distdim]')?.getAttribute('role'),
      selected: dims.querySelector('[data-distdim="source"]')?.getAttribute('aria-selected'),
      pressed: [...document.querySelectorAll('[data-metric]')].map((b) => b.getAttribute('aria-pressed')),
    };
  })()`);
  check('UI-57 pane switches are tabs and metric switches carry aria-pressed',
    tabSemantics.cls.includes('view-tabs') && tabSemantics.role === 'tablist'
      && tabSemantics.firstRole === 'tab' && tabSemantics.selected === 'true'
      && tabSemantics.pressed.every((value) => value === 'true' || value === 'false'),
    tabSemantics);

  // The caliber paints the overview, so it has to be flipped while the overview
  // is mounted — otherwise a correct switch is judged by off-screen DOM that
  // the next visit would repaint anyway.
  await evaluate(`document.querySelector('[data-view="overview"]')?.click()`);
  await waitForValue(async () => String(await evaluate(`document.getElementById('ov-trend-title')?.textContent ?? ''`)).includes('请求数'), 12000);
  const caliberInBar = await evaluate(`document.getElementById('ov-chart-metric')?.closest('#filterbar') !== null`);
  await evaluate(`document.querySelector('[data-ovmetric="total_tokens"]')?.click()`);
  const caliberApplied = await waitForValue(async () => {
    const value = await evaluate(`({
      inBar: document.getElementById('ov-chart-metric')?.closest('#filterbar') !== null,
      trend: document.getElementById('ov-trend-title')?.textContent,
      source: document.getElementById('ov-source-sub')?.textContent,
      model: document.getElementById('ov-model-sub')?.textContent,
      heat: document.getElementById('ov-heatmap-grid')?.dataset.metric,
    })`);
    return [value.trend, value.source, value.model].every((text) => String(text).includes('总 token'))
      && value.heat === 'total_tokens' ? value : null;
  }, 12000);
  check('UI-58 the chart caliber sits in the filter bar and drives all four panels',
    caliberInBar === true && Boolean(caliberApplied) && caliberApplied.inBar === true,
    caliberApplied);

  // Back to the distribution face: the drill checks below need its table.
  await evaluate(`document.querySelector('[data-view="dist"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('#source-table tbody tr.clickable').length`)) > 0, 12000);

  const drilled = await evaluate(`(() => {
    const row = document.querySelector('#source-table tbody tr.clickable');
    if (!row) return false;
    row.click();
    return true;
  })()`);
  const drillTrail = await waitForValue(async () => {
    const value = await evaluate(`({
      crumb: document.getElementById('drill-crumb')?.textContent,
      nav: document.querySelector('.nav-item[data-view="dist"]')?.classList.contains('active'),
      crumbs: [...document.querySelectorAll('#drill-crumb [aria-current="page"]')].map((n) => n.textContent),
    })`);
    return value?.crumb?.includes('请求明细') ? value : null;
  }, 12000);
  check('UI-59 the drill keeps its source nav lit and shows a breadcrumb',
    Boolean(drilled) && Boolean(drillTrail) && drillTrail.nav === true
      && drillTrail.crumb.includes('分布') && drillTrail.crumb.includes('编辑器')
      && drillTrail.crumb.includes('请求明细') && drillTrail.crumbs[0] === '请求明细',
    drillTrail);

  // Keyboard down-drill: focus the same kind of row and press Enter.
  await evaluate(`document.getElementById('drill-back')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('#source-table tbody tr.clickable').length`)) > 0, 12000);
  const rowReachable = await evaluate(`(() => {
    const row = document.querySelector('#source-table tbody tr.clickable');
    if (!row) return null;
    row.focus();
    return { tabindex: row.getAttribute('tabindex'), role: row.getAttribute('role'), focused: document.activeElement === row };
  })()`);
  const keyDrilled = await evaluate(`(() => {
    const row = document.querySelector('#source-table tbody tr.clickable');
    row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return Boolean(row);
  })()`);
  const keyLanded = await waitForValue(async () => (await evaluate(`document.getElementById('view-drill')?.classList.contains('hidden') === false`)) === true, 8000);
  check('UI-60 a clickable row is tabbable and Enter opens the drill',
    rowReachable?.tabindex === '0' && rowReachable?.role === 'link' && rowReachable?.focused === true
      && keyDrilled === true && Boolean(keyLanded), { rowReachable, keyDrilled, keyLanded: Boolean(keyLanded) });

  const semantics = await evaluate(`(() => {
    const tables = [...document.querySelectorAll('#view-drill table')];
    const ths = [...document.querySelectorAll('#view-drill th')];
    const chart = document.querySelector('#ov-trend-chart');
    const headings = [...document.querySelectorAll('#view-overview .panel-title')].filter((el) => el.getAttribute('role') === 'heading');
    return {
      ths: ths.length,
      scoped: ths.filter((th) => th.getAttribute('scope') === 'col').length,
      names: tables.map((t) => t.getAttribute('aria-label')).filter(Boolean),
      chartRole: chart?.getAttribute('role'),
      chartLabel: chart?.getAttribute('aria-label'),
      headings: headings.length,
    };
  })()`);
  check('UI-61 headers are scoped, the table is named, charts are described and titles are headings',
    semantics.ths > 0 && semantics.scoped === semantics.ths && semantics.names.length >= 1
      && semantics.chartRole === 'img' && String(semantics.chartLabel).length > 8
      && semantics.headings >= 1, semantics);

  await evaluate(`document.getElementById('drill-back')?.click()`);
  await evaluate(`document.querySelector('[data-view="dist"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('#source-table tbody tr').length`)) > 0, 10000);

  // ---- ticket 10: progress, timestamp, first-run guide --------------------
  const progressSeen = await evaluate(`(() => {
    document.querySelector('[data-view="collectors"]')?.click();
    const bar = document.getElementById('progress');
    return { hidden: bar?.hidden, busy: document.getElementById('main')?.getAttribute('aria-busy') };
  })()`);
  await wait(400);
  const progressGone = await evaluate(`document.getElementById('progress')?.hidden === true`);
  check('UI-62 a view switch raises the progress bar and clears it after the fetch',
    progressSeen?.hidden === false && progressSeen?.busy === 'true' && progressGone === true,
    { progressSeen, progressGone });

  await evaluate(`document.querySelector('[data-view="overview"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.getElementById('view-overview')?.classList.contains('hidden')`)) === false, 8000);
  await wait(400);
  const throughText = await evaluate(`document.getElementById('data-through')?.textContent`);
  check('UI-63 the footer says when the numbers were taken',
    /数据截至 \d{2}:\d{2}:\d{2}/.test(String(throughText)), { throughText });

  // The footer is the last row of the content column. While it was a third
  // child of the row-layout #app it became a full-height strip pinned to the
  // window's right edge: the time read vertically and #main lost that width.
  const footerBox = await evaluate(`(() => {
    const footer = document.getElementById('data-through');
    const main = document.getElementById('main');
    if (!footer || !main) return null;
    const f = footer.getBoundingClientRect();
    const m = main.getBoundingClientRect();
    return {
      footer: { x: Math.round(f.x), y: Math.round(f.y), w: Math.round(f.width), h: Math.round(f.height) },
      main: { x: Math.round(m.x), y: Math.round(m.y), w: Math.round(m.width), h: Math.round(m.height) },
      innerWidth, innerHeight,
    };
  })()`);
  check('UI-63b the data timestamp is a footer row under the main column, not a column beside it',
    Boolean(footerBox)
      && footerBox.footer.w >= footerBox.main.w - 2
      && footerBox.footer.h < 60
      && footerBox.footer.y >= footerBox.main.y + footerBox.main.h - 2
      && footerBox.footer.x <= footerBox.main.x + 2,
    footerBox);

  const guideHiddenWithData = await evaluate(`document.getElementById('ov-guide')?.hidden`);
  check('UI-64 a populated library hides the onboarding card', guideHiddenWithData === true, { guideHiddenWithData });
  // The live library is populated; park auto refresh so the synthetic guide
  // snapshots below are not overwritten by a real refresh tick mid-check.
  await evaluate(`(() => { const box = document.getElementById('f-autorefresh'); if (box.checked) box.click(); })()`);
  await wait(300);

  const importSnapshot = {
    summary: {
      enabled: 3, requests: 0,
      collector: {
        ticking: true, ticks: 0, progress: {
          startedAt: '2026-12-19T10:00:00.000Z', sourcesTotal: 3, sourcesDone: 1,
          currentSource: 'qoder', rowsNew: 120, bytesRead: 8192,
          completed: [{ id: 'codearts', rowsNew: 120, bytesRead: 8192, error: null }],
        },
      },
    },
    risks: { firstRun: true, backup: { enabled: false } },
    collectors: [
      { id: 'codearts', label: '华为码道', enabled: true, status: 'ok', requests: 0, activitySessions: 0, totalTokens: 0, lastRun: null, lastOkAt: null },
      { id: 'qoder', label: 'Qoder', enabled: true, status: 'ok', requests: 0, activitySessions: 0, totalTokens: 0, lastRun: null, lastOkAt: null },
      { id: 'mint', label: 'Mint', enabled: true, status: 'ok', requests: 0, activitySessions: 0, totalTokens: 0, lastRun: null, lastOkAt: null },
    ],
  };
  await evaluate(`(() => {
    applyGuideSnapshot(${JSON.stringify(importSnapshot)}, false);
    stopGuidePoll();
  })()`);
  await wait(200);
  const importCard = await evaluate(`(() => {
    const host = document.getElementById('ov-guide');
    const segs = [...host.querySelectorAll('.gc-seg')].map((s) => s.className.replace('gc-seg ', ''));
    const chips = [...host.querySelectorAll('.gc-chip')].map((c) => ({
      source: c.dataset.source, cls: c.className, text: c.textContent.replace(/\\s+/g, ' ').trim(),
    }));
    return {
      hidden: host.hidden, mode: host.dataset.gcMode, cls: host.className,
      text: host.innerText.replace(/\\s+/g, ' '), segs, chips,
      valueNow: host.querySelector('[data-gc="segbar"]')?.getAttribute('aria-valuenow'),
      valueMax: host.querySelector('[data-gc="segbar"]')?.getAttribute('aria-valuemax'),
      hasProgressbar: host.querySelector('[role="progressbar"]') !== null,
    };
  })()`);
  check('UI-65 the importing card shows source-level progress, current source and per-source chips',
    importCard.hidden === false && importCard.mode === 'importing'
      && importCard.text.includes('正在读取本机用量日志')
      && importCard.text.includes('已处理 1 / 3 个来源')
      && importCard.text.includes('正在读取 Qoder')
      && importCard.text.includes('已入库 120 条')
      && importCard.hasProgressbar === true
      && importCard.valueNow === '1' && importCard.valueMax === '3'
      && JSON.stringify(importCard.segs) === JSON.stringify(['done', 'active', 'pending'])
      && importCard.chips.length === 3
      && importCard.chips[0].cls.includes('is-done') && importCard.chips[0].text.includes('已导入 120 条')
      && importCard.chips[1].cls.includes('is-active') && importCard.chips[1].text.includes('读取中')
      && importCard.chips[2].cls.includes('is-pending') && importCard.chips[2].text.includes('等待'),
    { ...importCard, text: String(importCard.text).slice(0, 200) });

  const importCollapsed = await evaluate(`(() => {
    document.querySelector('#ov-guide [data-guide="collapse"]')?.click();
    stopGuidePoll();
    const host = document.getElementById('ov-guide');
    const fill = host.querySelector('[data-gc="stripfill"]');
    return {
      mode: host.dataset.gcMode, isStrip: host.classList.contains('gc-strip'),
      text: host.innerText.replace(/\\s+/g, ' '), width: fill ? fill.style.width : '',
      expand: host.querySelector('[data-guide="expand"]') !== null,
    };
  })()`);
  check('UI-65b background import collapses to a slim strip and can expand again',
    importCollapsed.isStrip === true && importCollapsed.text.includes('正在导入 1 / 3')
      && importCollapsed.text.includes('已读 8.0KB') && importCollapsed.width === '33%' && importCollapsed.expand === true,
    importCollapsed);
  await evaluate(`(() => {
    document.querySelector('#ov-guide [data-guide="expand"]')?.click();
    stopGuidePoll();
  })()`);
  const importExpanded = await evaluate(`document.getElementById('ov-guide')?.dataset.gcMode`);
  check('UI-65c expanding the strip restores the full importing card', importExpanded === 'importing', { importExpanded });

  const doneSnapshot = {
    summary: { enabled: 3, requests: 130, collector: { ticking: false, ticks: 1, progress: null } },
    risks: { firstRun: true, backup: { enabled: false, snapshotCount: 0 } },
    collectors: [
      { id: 'codearts', label: '华为码道', enabled: true, status: 'ok', requests: 120, activitySessions: 0, totalTokens: 9000, lastRun: '2026-12-19T10:00:00.000Z', lastOkAt: '2026-12-19T10:00:00.000Z' },
      { id: 'qoder', label: 'Qoder', enabled: true, status: 'partial', coverageDetail: '1 个会话缺少用量字段', requests: 10, activitySessions: 0, totalTokens: 500, lastRun: '2026-12-19T10:00:00.000Z', lastOkAt: '2026-12-19T10:00:00.000Z' },
      { id: 'doubaowork', label: '豆包工作 · 转录粗估', enabled: false, status: 'idle', requests: 0, activitySessions: 0, totalTokens: 0, lastRun: null, lastOkAt: null },
    ],
  };
  await evaluate(`(() => {
    applyGuideSnapshot(${JSON.stringify(doneSnapshot)}, false);
    stopGuidePoll();
  })()`);
  await wait(250);
  const doneCard = await evaluate(`(() => {
    const host = document.getElementById('ov-guide');
    const buttons = [...host.querySelectorAll('[data-guide]')].map((b) => b.dataset.guide + (b.dataset.source ? ':' + b.dataset.source : ''));
    return {
      hidden: host.hidden, mode: host.dataset.gcMode,
      text: host.innerText.replace(/\\s+/g, ' '),
      buttons,
      hasAutostartSwitch: host.querySelector('[data-guide="autostart"][role="switch"]') !== null,
    };
  })()`);
  check('UI-65d the finished import shows summary, issues, tips and next actions',
    doneCard.hidden === false && doneCard.mode === 'done'
      && doneCard.text.includes('本机用量库已建立')
      && doneCard.text.includes('已导入 130 条请求')
      && doneCard.text.includes('1 个需要处理')
      && doneCard.text.includes('开机自启')
      && doneCard.text.includes('自动备份')
      && doneCard.hasAutostartSwitch === true
      && doneCard.buttons.includes('collectors')
      && doneCard.buttons.includes('enable-source:doubaowork')
      && doneCard.buttons.includes('autostart')
      && doneCard.buttons.includes('backup')
      && doneCard.buttons.includes('dismiss'),
    { ...doneCard, text: String(doneCard.text).slice(0, 220) });

  const noneSnapshot = {
    summary: { enabled: 1, requests: 0, collector: { ticking: false, ticks: 1, progress: null } },
    risks: { firstRun: false, backup: { enabled: false } },
    collectors: [
      { id: 'codearts', label: '华为码道', enabled: true, status: 'empty', requests: 0, activitySessions: 0, totalTokens: 0, lastRun: null, lastOkAt: null, lastError: 'no log files found' },
      { id: 'qoder', label: 'Qoder', enabled: false, status: 'idle', requests: 5, activitySessions: 0, totalTokens: 100, lastRun: '2026-12-18T10:00:00.000Z', lastOkAt: '2026-12-18T10:00:00.000Z', path: 'C:/logs/qoder' },
    ],
  };
  await evaluate(`(() => {
    applyGuideSnapshot(${JSON.stringify(noneSnapshot)}, false);
    stopGuidePoll();
  })()`);
  await wait(200);
  const noneCard = await evaluate(`(() => {
    const host = document.getElementById('ov-guide');
    const buttons = [...host.querySelectorAll('[data-guide]')].map((b) => b.dataset.guide);
    return { hidden: host.hidden, mode: host.dataset.gcMode, text: host.innerText.replace(/\\s+/g, ' '), buttons };
  })()`);
  check('UI-65e the no-data state explains the next steps and offers recheck',
    noneCard.hidden === false && noneCard.mode === 'none'
      && noneCard.text.includes('还没有采集到任何用量数据')
      && noneCard.text.includes('未检测到日志')
      && noneCard.buttons.includes('recheck') && noneCard.buttons.includes('collectors')
      && noneCard.buttons.includes('enable-source'),
    { ...noneCard, text: String(noneCard.text).slice(0, 200) });
  await evaluate(`(() => {
    hideGuide();
    guideState.observedImport = false;
    guideState.dismissed = false;
    guideState.collapsed = false;
  })()`);

  const autoOff = await evaluate(`(() => {
    const box = document.getElementById('f-autorefresh');
    if (box.checked) box.click();
    return true;
  })()`);
  await wait(600);
  const autoOffUi = await evaluate(`(() => {
    const note = document.getElementById('filter-note');
    return { text: note.textContent, color: getComputedStyle(note).color, auto: note.dataset.auto };
  })()`);
  check('UI-66 disabling auto refresh warns that the numbers will not move',
    autoOff === true && String(autoOffUi.text).includes('自动刷新已关闭 · 数据不会自己更新') && autoOffUi.auto === 'off',
    autoOffUi);
  await evaluate(`(() => { const box = document.getElementById('f-autorefresh'); if (box && !box.checked) box.click(); })()`);

  // ---- ticket 09/11: contrast, animation, narrow decor, modal --------------
  const contrast = async (theme) => {
    await evaluate(`window.lensTheme.set('${theme}')`);
    await wait(350);
    return evaluate(`(() => {
      const hex = (v) => { const n = parseInt(String(v).trim().slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
      const lum = (c) => { const v = c.map((x) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
      const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)); };
      const cs = getComputedStyle(document.body);
      return { faint: hex(cs.getPropertyValue('--faint')), panel: hex(cs.getPropertyValue('--panel')), ratio: ratio(hex(cs.getPropertyValue('--faint')), hex(cs.getPropertyValue('--panel'))) };
    })()`);
  };
  const sugar = await contrast('sugar');
  const forest = await contrast('forest');
  check('UI-67 the light themes meet AA on their faint text',
    sugar.ratio >= 4.5 && forest.ratio >= 4.5, { sugar, forest });

  const themeSync = await waitForValue(async () => {
    const theme = await fEval(`document.body.dataset.theme`);
    return theme === 'forest' ? theme : null;
  }, 5000);
  check('UI-68 choosing a theme in the dashboard repaints the float too', themeSync === 'forest', { themeSync });
  await evaluate(`window.lensTheme.set('void')`);
  await wait(300);

  const heatKeys = await evaluate(`(() => {
    const grid = document.getElementById('ov-heatmap-grid');
    if (!grid) return null;
    const stops = [...grid.querySelectorAll('.hcell')].filter((c) => c.tabIndex === 0).length;
    const first = grid.querySelector('.hcell');
    first.focus();
    first.click();
    const before = { dow: first.dataset.dow, hour: first.dataset.hour };
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const sel = document.querySelector('#ov-heatmap-grid .hcell.sel');
    return { stops, before, after: { dow: sel?.dataset.dow, hour: sel?.dataset.hour }, readout: document.getElementById('ov-heatmap-cell')?.textContent };
  })()`);
  check('UI-69 the heatmap is one tab stop and arrow keys move the selected cell',
    heatKeys?.stops === 1 && heatKeys.before && heatKeys.after
      && (heatKeys.before.hour !== heatKeys.after.hour || heatKeys.before.dow !== heatKeys.after.dow)
      && String(heatKeys.readout).length > 0,
    heatKeys);

  // ---- ticket 02: two new overview panels, both on fixed windows ----------
  await evaluate(`document.querySelector('[data-view="overview"]')?.click()`);
  await waitForValue(async () => (await evaluate(`document.querySelectorAll('#ov-calendar-grid button.hcell').length`)) > 0, 12000);
  const panelShape = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#view-overview .panel-row')];
    const week = document.getElementById('ov-heatmap-grid');
    const cal = document.getElementById('ov-calendar-grid');
    const rowOf = (id) => rows.findIndex((row) => row.querySelector('#' + id));
    return {
      rows: rows.length,
      creditChart: Boolean(document.getElementById('ov-credit-chart')),
      creditTable: Boolean(document.getElementById('ov-credit-table')),
      calendar: Boolean(cal),
      trendRow: rowOf('ov-trend-chart'),
      modelRow: rowOf('ov-model-chart'),
      creditRow: rowOf('ov-credit-chart'),
      sourceRow: rowOf('ov-source-chart'),
      weekRow: rowOf('ov-heatmap-grid'),
      calendarRow: rowOf('ov-calendar-grid'),
      weekRows: [...week.querySelectorAll('.heat-dow')].map((el) => el.textContent.trim()),
      calendarCells: cal.querySelectorAll('button.hcell').length,
      calendarStops: [...cal.querySelectorAll('button.hcell')].filter((c) => c.tabIndex === 0).length,
      placeholders: cal.querySelectorAll('.hcell.placeholder').length,
      weekSub: document.getElementById('ov-heatmap-sub')?.textContent,
      calendarSub: document.getElementById('ov-calendar-sub')?.textContent,
    };
  })()`);
  const calendarKeys = await evaluate(`(() => {
    const grid = document.getElementById('ov-calendar-grid');
    const first = grid.querySelector('button.hcell');
    if (!first) return null;
    first.focus();
    first.click();
    const before = { row: first.dataset.dow, col: first.dataset.hour };
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    const sel = grid.querySelector('button.hcell.sel');
    return { before, after: { row: sel?.dataset.dow, col: sel?.dataset.hour }, readout: document.getElementById('ov-calendar-cell')?.textContent };
  })()`);
  check('UI-74 the three overview rows pair their panels, with both heat grids fixed',
    panelShape?.rows === 3 && panelShape.creditChart && !panelShape.creditTable && panelShape.calendar
      && panelShape.trendRow === 0 && panelShape.modelRow === 0
      && panelShape.creditRow === 1 && panelShape.sourceRow === 1
      && panelShape.weekRow === 2 && panelShape.calendarRow === 2
      && panelShape.calendarCells + panelShape.placeholders >= 91
      && (panelShape.calendarCells + panelShape.placeholders) % 7 === 0
      && panelShape.calendarStops === 1
      && String(panelShape.weekSub).includes('固定最近 7 天')
      && String(panelShape.calendarSub).includes('固定最近 6 个月')
      && panelShape.weekRows.every((label) => /^周[一二三四五六日]$/.test(label))
      && Boolean(calendarKeys) && String(calendarKeys.readout).length > 0,
    { panelShape, calendarKeys });

  // The range chip must move the credit panel and leave both fixed windows
  // alone — that is the whole contract of the two new views.
  await evaluate(`(() => {
    const range = document.getElementById('f-range');
    range.value = 'today';
    range.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const fixedWindows = await waitForValue(async () => {
    const value = await evaluate(`({
      credit: document.getElementById('ov-credit-sub')?.textContent,
      week: document.getElementById('ov-heatmap-sub')?.textContent,
      calendar: document.getElementById('ov-calendar-sub')?.textContent,
    })`);
    return String(value.credit).includes('今天') ? value : null;
  }, 12000);
  check('UI-75 the credit panel follows the range while both fixed windows hold still',
    Boolean(fixedWindows) && String(fixedWindows.week).includes('固定最近 7 天')
      && String(fixedWindows.calendar).includes('固定最近 6 个月'),
    fixedWindows);
  await evaluate(`(() => {
    const range = document.getElementById('f-range');
    range.value = '7d';
    range.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await wait(600);

  const floatType = await fEval(`(() => {
    let min = Infinity;
    const small = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.offsetParent === null || !el.textContent.trim()) continue;
      const size = parseFloat(getComputedStyle(el).fontSize) || 0;
      if (size && size < min) min = size;
      if (size && size < 10) small.push(el.className || el.tagName);
    }
    return { min, small: small.slice(0, 5) };
  })()`);
  check('UI-70 no visible text in the float is below 10px', floatType.min >= 10, floatType);

  const ambient = await fEval(`(() => ({
    sweep: getComputedStyle(document.querySelector('.th-sweep')).animationName,
    iris: getComputedStyle(document.querySelector('.iris')).animationName,
  }))()`);
  const dashAmbient = await evaluate(`getComputedStyle(document.querySelector('#ov-hero'), '::after').animationName`);
  check('UI-71 idle shimmer and aurora are parked until something changes',
    ambient.sweep === 'none' && ambient.iris === 'none' && dashAmbient === 'none',
    { ambient, dashAmbient });

  await fEval(`window.lens.setFloatBounds({ width: 380 })`);
  await wait(500);
  const narrowDecor = await fEval(`getComputedStyle(document.querySelector('.r-en')).display`);
  await fEval(`window.lens.setFloatBounds({ width: 520 })`);
  await wait(500);
  const wideDecor = await fEval(`getComputedStyle(document.querySelector('.r-en')).display`);
  check('UI-72 decorative English labels yield below 400px', narrowDecor === 'none' && wideDecor !== 'none',
    { narrowDecor, wideDecor });

  await evaluate(`void askModal({ title: '测试弹层', body: '应用内确认', confirmText: '确定' })`);
  await wait(250);
  const modalOpen = await evaluate(`(() => {
    const host = document.getElementById('modal');
    return { hidden: host.hidden, role: host.querySelector('[role="dialog"]')?.getAttribute('aria-modal'), title: document.getElementById('modal-title')?.textContent, focused: document.activeElement?.id };
  })()`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await wait(250);
  const modalClosed = await evaluate(`document.getElementById('modal').hidden`);
  check('UI-73 confirmations use the in-app modal and Escape closes it',
    modalOpen.hidden === false && modalOpen.role === 'true' && modalOpen.title === '测试弹层'
      && modalOpen.focused === 'modal-ok' && modalClosed === true,
    { modalOpen, modalClosed });
} catch (error) {
  check('UI-run completed without a harness failure', false, { error: String(error?.message ?? error) });
} finally {
  probe?.close();
  floatProbe?.close();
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
