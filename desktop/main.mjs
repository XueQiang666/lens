import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, net, screen } from 'electron';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadSettings, saveSettings } from './settings.mjs';
import { loadConfig, saveBackupConfig } from '../src/config.mjs';
import { getAppInfo } from './app-info.mjs';
import { checkForUpdate, DEFAULT_UPDATE_FEED, downloadUpdate, normalizeFeedUrl, normalizeSha512 } from './update-check.mjs';
import { applyFloatPatch, FLOAT_MIN, FLOAT_MAX } from './float-rect.mjs';
import { resolveDockTransition } from './dock-state.mjs';
import { nearestWorkArea, onAnyDisplay, resolveMainBounds } from './window-bounds.mjs';
import { isTrustedSenderUrl, parseSseFrame, requestLoopback } from './ipc-bridge.mjs';
import { ensureServe, restartServe, resolveCliEntry, stopServe } from './serve-control.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { BACKUP_PATTERN, listBackups } from '../src/store/backup.mjs';
import { allowedRestoreSnapshot } from '../src/store/restore-policy.mjs';
import { previewRestore, restoreBackup } from '../src/store/restore.mjs';
import { resolvePassphrase, unsealFile, writePassphraseFile } from '../src/store/offsite.mjs';
import { createGitRunner, ensureStagingRepo, normalizeSyncInterval, pullOffsite, resolveOffsiteSettings, statusOffsite } from '../src/store/offsite-sync.mjs';
import { buildOffsiteSyncArgs, runOffsiteSync } from './offsite-run.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let settings = loadSettings();
// One authority for the port: an explicit desktop override, otherwise the
// lens config, otherwise the documented default. Previously the desktop always
// dialed 8787 and a configured port produced an endless reconnect UI (D161/A22).
if (settings.portExplicit !== true) {
  try { settings.port = Number(loadConfig().realtime?.port) || 8787; } catch { settings.port = 8787; }
}
function persistedServeFlags() {
  if (restoreServeFlags) return restoreServeFlags;
  const flags = {};
  if (settings.serveDb) flags['--db'] = settings.serveDb;
  if (settings.serveConfig) flags['--config'] = settings.serveConfig;
  return Object.keys(flags).length ? flags : null;
}
function rememberServeFlags(carried) {
  if (!carried || typeof carried !== 'object') return;
  if (carried['--db']) settings.serveDb = carried['--db'];
  if (carried['--config']) settings.serveConfig = carried['--config'];
  if (carried['--db'] || carried['--config']) scheduleSettingsSave();
}
// M40 免系统 Node：默认用 Electron 自带 runtime 以 node 语义拉起 serve；
// LENS_NODE 显式指定系统 node 时优先。serve 是 detached 的，活过本应用。
function serveLaunchOptions() {
  const runtime = process.env.LENS_NODE || process.execPath;
  return {
    port: settings.port,
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    nodeBinary: runtime,
    runtimeEnv: { ELECTRON_RUN_AS_NODE: '1', LENS_RUNTIME_EXE: runtime },
    carriedFlags: persistedServeFlags(),
    // A detached serve that dies on startup otherwise leaves no trace at all.
    logFile: path.join(process.env.LENS_HOME || path.join(homedir(), '.lens'), 'serve.log'),
  };
}
// Release identity is read once at startup: packaged builds carry build-info.json,
// dev checkouts fall back to git; the About page never blocks on a subprocess.
const BUILD_INFO = getAppInfo({
  root: path.join(__dirname, '..'),
  packaged: app.isPackaged,
  electron: process.versions.electron,
  node: process.versions.node,
  serveRuntime: process.env.LENS_NODE ? '系统 node（LENS_NODE）' : '内置 runtime（ELECTRON_RUN_AS_NODE）',
});
let win = null;
let floatRect = null;
let mainWin = null;
let onboardingWin = null;
let onboardingFinishing = false;
let appQuitting = false;
let pendingNav = null;
let tray = null;
let alertMuted = false;
// Process-wide unread counter. Both windows render this one number, so the
// float badge and the sidebar badge cannot disagree; entering the alerts face
// from either one acknowledges it for both.
let alertUnread = 0;
let mainSaveTimer = null;
let alertStream = null;
let alertRetry = null;
// D16: last usage seq seen on the SSE stream, for Last-Event-ID resume.
let lastEventSeq = 0;
let settingsSaveTimer = null;

function scheduleSettingsSave() {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(flushSettings, 150);
}

function flushSettings() {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  saveSettings(settings);
}

function currentAuthToken() {
  return readServeAuth(process.env.LENS_HOME || path.join(homedir(), '.lens'), { port: settings.port })?.token ?? null;
}

let restoreTarget = null;
let restoreServeFlags = null;
const restorePreviews = new Map();

function restoreContext() {
  const dataDir = process.env.LENS_HOME || path.join(homedir(), '.lens');
  const auth = readServeAuth(dataDir, { port: settings.port });
  if (auth?.dbPath) {
    restoreTarget = {
      dataDir,
      dbPath: auth.dbPath,
      backupsDir: path.join(dataDir, 'backups'),
    };
  }
  return restoreTarget ?? {
    dataDir,
    dbPath: path.join(dataDir, 'lens.db'),
    backupsDir: path.join(dataDir, 'backups'),
  };
}

let restoreApplyInFlight = false;
let offsiteSyncInFlight = false;

function offsiteContext() {
  const config = loadConfig();
  const offsite = resolveOffsiteSettings(config);
  const { dataDir, dbPath, backupsDir } = restoreContext();
  return { config, offsite, dataDir, dbPath, backupsDir };
}

function offsitePassphrase(offsite) {
  return resolvePassphrase({ passphraseFile: offsite.passphraseFile ?? null });
}

function restoreSnapshotName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `lens-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.db`;
}

function issueRestorePreview(snapshotPath, dbPath) {
  const token = randomUUID();
  restorePreviews.set(token, { snapshotPath, dbPath, expiresAt: Date.now() + 5 * 60 * 1000 });
  return token;
}

function consumeRestorePreview(token, snapshotPath, dbPath) {
  const preview = restorePreviews.get(token);
  restorePreviews.delete(token);
  if (!preview || preview.expiresAt < Date.now()) return { ok: false, error: 'restore preview expired' };
  if (preview.snapshotPath !== snapshotPath || preview.dbPath !== dbPath) return { ok: false, error: 'restore preview does not match snapshot or target' };
  return { ok: true };
}

const ASSETS = path.join(__dirname, 'assets');
const APP_ICON = path.join(ASSETS, 'icon.ico');
const TRAY_ICON = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));

// 吸附模式：贴主屏工作区顶部的一长条观测带，高度固定、宽度铺满、只可整体
// 拖动（尺寸锁死，避免被误缩放）。切回详细/简洁时恢复进入前的矩形。
const DOCK_HEIGHT = 52;
// 通栏太散：720px 居中的观测带，读数与心电图都收在一只眼睛能扫到的宽度里。
const DOCK_WIDTH = 720;
let preDockRect = null;
// 真实的吸附态。preDockRect 只是“退出时要恢复的矩形”，不再兼任状态位：
// 早先两处入口交错时，它被当成“是否已吸附”的替身，于是重复进入会覆盖原始
// 矩形、重复退出会把用户刚拖到的位置重置掉。两者现在分开记账。
let docked = false;
// Last value handed to win.setIgnoreMouseEvents. The dock override, the hover
// reclaim path and the saved preference all route through setFloatIgnore(), so
// this is the single truth an operator (or a test) can read back.
let effectiveIgnore = null;

function setFloatIgnore(value, reason = '') {
  const next = Boolean(value);
  effectiveIgnore = next;
  win?.setIgnoreMouseEvents(next, { forward: true });
  if (reason) console.log(JSON.stringify({ event: 'float-ignore', ignore: next, reason }));
}

// 位置记忆：默认居中贴顶；用户拖过之后沿用拖到的地方（仍限制在屏幕内）。
const DOCK_SNAP_PX = 48;

function dockRect() {
  // The strip belongs to whatever monitor it was left on, not always the
  // primary: `floatDock` is a bare point and the nearest display owns it.
  const saved = settings.floatDock;
  const probe = {
    x: Number.isFinite(saved?.x) ? saved.x : screen.getPrimaryDisplay().workArea.x,
    y: Number.isFinite(saved?.y) ? saved.y : screen.getPrimaryDisplay().workArea.y,
    width: DOCK_WIDTH,
    height: DOCK_HEIGHT,
  };
  const area = nearestWorkArea(probe, screen.getAllDisplays());
  const width = Math.min(DOCK_WIDTH, area.width);
  const x = Number.isFinite(saved?.x)
    ? Math.min(Math.max(saved.x, area.x), area.x + area.width - width)
    : area.x + Math.round((area.width - width) / 2);
  const y = Number.isFinite(saved?.y)
    ? Math.min(Math.max(saved.y, area.y), area.y + area.height - DOCK_HEIGHT)
    : area.y;
  return { x, y, width, height: DOCK_HEIGHT };
}

function enterDock() {
  // 幂等：已经吸附时再进一次会把 preDockRect 覆盖成吸附条自己的尺寸，
  // 退出后窗口就回不到原样了。真正的判断交给 resolveDockTransition()，
  // 这里只守住“不重复进入”这一条。
  if (docked) return;
  const target = dockRect();
  preDockRect = { ...floatRect };
  docked = true;
  floatRect = target;
  if (!win || win.isDestroyed()) return;
  win.setResizable(false);
  win.setMinimumSize(Math.min(target.width, 260), DOCK_HEIGHT);
  win.setMaximumSize(target.width, DOCK_HEIGHT);
  win.setBounds(target);
  // 吸附带横在最大化窗口的标签栏上，默认必须不吃点击；渲染端在鼠标移入
  // 带内时临时收回穿透（然后按钮可点、整条可拖）。
  setFloatIgnore(true, 'dock');
}

function leaveDock() {
  // 幂等：没吸附过就没有要恢复的矩形，重复退出会把浮动窗口重置到
  // settings.floatBounds，用户刚拖到的位置会凭空跳走。
  if (!docked) return;
  const base = preDockRect ?? settings.floatBounds ?? { width: 320, height: 380, x: screen.getPrimaryDisplay().workArea.width - 340, y: 40 };
  // Clamp back onto the monitor the float came from, not the primary one.
  const area = nearestWorkArea(base, screen.getAllDisplays());
  docked = false;
  preDockRect = null;
  floatRect = applyFloatPatch({ x: base.x, y: base.y, width: base.width, height: base.height }, {}, area);
  // 窗口没了也要把状态收干净：残留的 docked 会让下一次进吸附变成空操作。
  if (!win || win.isDestroyed()) {
    setFloatIgnore(settings.clickThrough === true, 'leave-dock');
    return;
  }
  win.setMaximumSize(FLOAT_MAX.width, FLOAT_MAX.height);
  win.setMinimumSize(FLOAT_MIN.width, FLOAT_MIN.height);
  win.setResizable(true);
  win.setBounds(floatRect);
  // 吸附期间从不改写用户在设置页里的偏好，退出时按它恢复（开着就还是开着）。
  setFloatIgnore(settings.clickThrough === true, 'leave-dock');
}

function guardWindowNavigation(window, entry) {
  const allowed = pathToFileURL(entry).href;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== allowed) event.preventDefault();
  });
}

function createWindow() {
  const saved = settings.floatBounds;
  // A float left on the second monitor must come back there: resolve its work
  // area from the saved point before clamping.
  const workArea = nearestWorkArea(
    saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
      ? { x: saved.x, y: saved.y, width: saved.width ?? 320, height: saved.height ?? 380 }
      : { x: screen.getPrimaryDisplay().workArea.x, y: screen.getPrimaryDisplay().workArea.y, width: 320, height: 380 },
    screen.getAllDisplays(),
  );
  const bounds = applyFloatPatch(
    { width: 320, height: 380, x: workArea.x + workArea.width - 340, y: workArea.y + 40 },
    saved ?? {},
    // A rect that still touches any monitor keeps its exact spot (straddling two
    // screens is legitimate); only an off-screen one is clamped back.
    saved && onAnyDisplay(saved, screen.getAllDisplays()) ? null : workArea,
  );
  floatRect = { ...bounds };
  // Persist a position that was clamped back on-screen (e.g. saved on a second
  // monitor that is now gone), so the next launch starts visible without
  // relying on the clamp again. Only write when something actually moved.
  const savedBounds = settings.floatBounds;
  if (savedBounds && (savedBounds.x !== bounds.x || savedBounds.y !== bounds.y || savedBounds.width !== bounds.width || savedBounds.height !== bounds.height)) {
    settings.floatBounds = { ...bounds };
    scheduleSettingsSave();
  }
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: FLOAT_MIN.width,
    minHeight: FLOAT_MIN.height,
    maxWidth: FLOAT_MAX.width,
    maxHeight: FLOAT_MAX.height,
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // The renderer holds no network privileges: reads, POSTs and the SSE
      // feed all arrive over the preload bridge (desktop/ipc-bridge.mjs).
      webSecurity: true,
    },
  });
  guardWindowNavigation(win, path.join(__dirname, 'renderer', 'index.html'));
  win.setAlwaysOnTop(true, 'screen-saver');
  setFloatIgnore(settings.clickThrough);
  if (settings.floatMode === 'dock') enterDock();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    win = null;
    effectiveIgnore = null;
    // 窗口重建时 enterDock() 要从“未吸附”起步，否则旧状态会让它变成空操作。
    docked = false;
    preDockRect = null;
  });
}

// Single path for the pass-through toggle so the tray, the settings window and
// the float's own button all stay in sync (the float shows a live badge).
function applyClickThrough(value) {
  settings.clickThrough = Boolean(value);
  scheduleSettingsSave();
  // 吸附带始终穿透；这里只记住偏好，退出吸附时 leaveDock() 才让它生效。
  if (settings.floatMode !== 'dock') setFloatIgnore(settings.clickThrough);
  win?.webContents.send('click-through-changed', settings.clickThrough);
  return settings.clickThrough;
}

function persistMainBounds(w) {
  if (!w || w.isDestroyed() || w.isMinimized() || w.isMaximized() || w.isFullScreen()) return;
  settings.mainBounds = w.getBounds();
  scheduleSettingsSave();
}

function createMainWindow() {
  if (mainWin && !mainWin.isDestroyed()) return mainWin;
  const bounds = resolveMainBounds(settings.mainBounds, screen.getAllDisplays(), { width: 1200, height: 800 });
  mainWin = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 860,
    minHeight: 560,
    frame: true,
    transparent: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    resizable: true,
    focusable: true,
    show: false,
    title: 'lens · 用量分析',
    icon: APP_ICON,
    backgroundColor: '#070a12',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Same posture as the floating window: no renderer networking, all data
      // arrives through the main-process loopback bridge.
      webSecurity: true,
    },
  });
  guardWindowNavigation(mainWin, path.join(__dirname, 'renderer', 'dashboard.html'));
  mainWin.loadFile(path.join(__dirname, 'renderer', 'dashboard.html'));
  const saveSoon = () => {
    if (mainSaveTimer) clearTimeout(mainSaveTimer);
    mainSaveTimer = setTimeout(() => {
      mainSaveTimer = null;
      persistMainBounds(mainWin);
    }, 400);
  };
  mainWin.on('resize', saveSoon);
  mainWin.on('move', saveSoon);
  const sendVisibility = () => {
    if (!mainWin || mainWin.isDestroyed() || mainWin.webContents.isLoading()) return;
    mainWin.webContents.send('window-visibility', mainWin.isVisible());
  };
  mainWin.webContents.on('did-finish-load', sendVisibility);
  mainWin.on('show', sendVisibility);
  mainWin.on('hide', sendVisibility);
  mainWin.on('close', () => persistMainBounds(mainWin));
  mainWin.on('closed', () => {
    mainWin = null;
  });
  return mainWin;
}

// The dashboard is created at startup but stays hidden; every entry point (tray,
// float button, alert badge, navigate intent) lands here so showing it is one
// code path and the first paint always has data.
function showMainWindow() {
  const w = createMainWindow();
  if (w.isMinimized()) w.restore();
  const logShown = () => console.log(JSON.stringify({ event: 'main-window-shown', visible: !w.isDestroyed() && w.isVisible() }));
  if (!w.isVisible()) {
    if (w.webContents.isLoading()) w.once('ready-to-show', () => { w.show(); logShown(); });
    else { w.show(); logShown(); }
  }
  w.focus();
  return w;
}

// First install gets its own guided window instead of the hidden dashboard.
// The float is intentionally not created yet: it is always-on-top and would
// cover the wizard. Finishing or skipping creates the float and reveals the
// main interface once, so a fresh launch never ends on a tray-only empty screen.
function createOnboardingWindow() {
  if (onboardingWin && !onboardingWin.isDestroyed()) return onboardingWin;
  onboardingWin = new BrowserWindow({
    width: 960,
    height: 700,
    minWidth: 820,
    minHeight: 600,
    center: true,
    frame: true,
    transparent: false,
    alwaysOnTop: false,
    resizable: true,
    focusable: true,
    show: false,
    title: 'lens · 首次启动引导',
    icon: APP_ICON,
    backgroundColor: '#070a12',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  onboardingWin.setMenuBarVisibility(false);
  const entry = path.join(__dirname, 'renderer', 'onboarding.html');
  guardWindowNavigation(onboardingWin, entry);
  onboardingWin.loadFile(entry);
  onboardingWin.once('ready-to-show', () => {
    if (onboardingWin && !onboardingWin.isDestroyed()) onboardingWin.show();
  });
  onboardingWin.on('close', (event) => {
    if (onboardingFinishing || appQuitting) return;
    event.preventDefault();
    finishOnboarding();
  });
  onboardingWin.on('closed', () => {
    onboardingWin = null;
  });
  return onboardingWin;
}

function finishOnboarding() {
  if (onboardingFinishing) return { ok: true };
  onboardingFinishing = true;
  settings.onboardingDone = true;
  scheduleSettingsSave();
  flushSettings();
  const w = onboardingWin;
  onboardingWin = null;
  if (w && !w.isDestroyed()) w.destroy();
  if (!win) createWindow();
  showMainWindow();
  console.log(JSON.stringify({ event: 'onboarding-finished', openMainOnStart: settings.openMainOnStart === true, mainVisible: mainWin?.isVisible() === true }));
  return { ok: true };
}

function navigateMainWindow(view) {
  const w = showMainWindow();
  pendingNav = view;
  const send = () => {
    if (!w.isDestroyed()) w.webContents.send('navigate', view);
  };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
  else send();
  w.focus();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '打开主界面', click: showMainWindow },
    {
      label: '显示/隐藏悬浮框',
      click: () => {
        if (!win) return createWindow();
        if (win.isVisible()) win.hide();
        else win.show();
      },
    },
    { label: '设置', click: () => navigateMainWindow('settings') },
    {
      label: '切换点击穿透',
      click: () => applyClickThrough(!settings.clickThrough),
    },
    { label: alertMuted ? '取消静音告警' : '静音告警', click: toggleAlertMute },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(TRAY_ICON);
  tray.setToolTip('lens 用量悬浮框');
  tray.setContextMenu(buildTrayMenu());
}

// Alerts reach the tray over the same loopback SSE stream the windows use.
// Notification is a balloon only — never a dialog — and mute is one click.
function setAlertUnread(value) {
  alertUnread = Math.max(0, Number(value) || 0);
  broadcastToWindows('alerts-unread', { unread: alertUnread });
  if (tray) tray.setToolTip(alertUnread ? `lens 用量悬浮框 · ${alertUnread} 条未读告警` : 'lens 用量悬浮框');
  return alertUnread;
}

function handleAlertFrame({ event, data }) {
  if (event === 'alert') {
    try {
      const alert = JSON.parse(data);
      alertMuted = alert.muted === true;
      tray?.setContextMenu(buildTrayMenu());
      if (alertMuted) setAlertUnread(0);
      else setAlertUnread(alertUnread + 1);
      if (!alertMuted && tray) tray.displayBalloon({ title: 'lens 告警', content: alert.message, icon: TRAY_ICON });
    } catch { /* malformed frame: ignore */ }
  } else if (event === 'mute') {
    try {
      alertMuted = JSON.parse(data).muted === true;
      tray?.setContextMenu(buildTrayMenu());
    } catch { /* malformed frame: ignore */ }
  }
}

// Renderers have no network privileges (webSecurity:true), so the single SSE
// connection lives here and every frame is fanned out over IPC. Windows replay
// their connection state on load via `stream-state`.
let streamConnected = false;

function broadcastToWindows(channel, payload) {
  for (const w of [win, mainWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function setStreamState(connected) {
  if (streamConnected === connected) return;
  streamConnected = connected;
  broadcastToWindows('stream-state', { connected });
}

function dispatchFrame(frame) {
  const parsed = parseSseFrame(frame);
  if (!parsed) return;
  // D16: remember the last usage seq so a reconnect can resume via
  // Last-Event-ID instead of losing the frames missed while disconnected.
  if (parsed.event === 'usage' && parsed.id !== null && parsed.id !== '') {
    const seq = Number(parsed.id);
    // Pure max: a serve restart resets the ring seq, and RingBuffer.since
    // treats a Last-Event-ID ahead of the new boot as stale and replays the
    // new boot — the client never has to guess a restart from a smaller seq.
    if (Number.isFinite(seq)) lastEventSeq = Math.max(lastEventSeq, seq);
  }
  handleAlertFrame(parsed);
  broadcastToWindows('server-frame', parsed);
}

function scheduleAlertRetry() {
  alertStream = null;
  if (!alertRetry) {
    alertRetry = setTimeout(() => {
      alertRetry = null;
      startAlertStream();
    }, 5000);
  }
}

function startAlertStream() {
  // D16: resume from the last seen usage seq. The serve ring replays events
  // after that id; gaps beyond the ring capacity are covered by the /snapshot
  // prefill the renderers already do. Alert frames carry no seq — their gap is
  // covered by the /api/alerts pull in renderAlerts.
  const headers = { Accept: 'text/event-stream' };
  const token = currentAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  else {
    scheduleAlertRetry();
    return;
  }
  if (lastEventSeq > 0) headers['Last-Event-ID'] = String(lastEventSeq);
  const req = http.get({ host: '127.0.0.1', port: settings.port, path: '/events', headers }, (res) => {
    if (res.statusCode === 401) {
      res.resume();
      setStreamState(false);
      scheduleAlertRetry();
      return;
    }
    setStreamState(true);
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        dispatchFrame(frame);
      }
    });
    res.on('end', () => {
      setStreamState(false);
      scheduleAlertRetry();
    });
    res.on('error', () => {
      setStreamState(false);
      scheduleAlertRetry();
    });
  });
  req.on('error', () => {
    setStreamState(false);
    scheduleAlertRetry();
  });
  alertStream = req;
}

function alertApi(method, path, payload, onDone) {
  requestLoopback({ port: settings.port, token: currentAuthToken(), payload: { path, method, body: payload } })
    .then((result) => onDone(result.ok ? result.json : null));
}

function toggleAlertMute() {
  alertApi('POST', '/api/alerts/mute', { muted: !alertMuted }, (res) => {
    if (res?.ok) {
      alertMuted = res.muted === true;
      tray?.setContextMenu(buildTrayMenu());
    }
  });
}

function syncAlertMute() {
  alertApi('GET', '/api/alerts', null, (res) => {
    if (res && typeof res.muted === 'boolean') {
      alertMuted = res.muted;
      tray?.setContextMenu(buildTrayMenu());
    }
  });
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) app.quit();
else app.on('second-instance', () => {
  if (onboardingWin && !onboardingWin.isDestroyed()) {
    onboardingWin.show();
    onboardingWin.focus();
    return;
  }
  showMainWindow();
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
  }
});

app.whenReady().then(() => {
  if (!singleInstanceLock) return;
  // Autostart defaults to off; only the persisted user choice is applied.
  app.setLoginItemSettings({ openAtLogin: settings.autostart === true });
  // The dashboard still exists and preheats its realtime link from the first
  // frame, whether it is revealed now, after onboarding, or from the tray.
  createMainWindow();
  const showOnboarding = settings.onboardingDone !== true;
  if (showOnboarding) {
    createOnboardingWindow();
  } else {
    createWindow();
    // Cold start shows only the float by default. The dashboard still exists
    // and opens its realtime link from the first frame, so revealing it is instant.
    if (settings.openMainOnStart === true) showMainWindow();
  }
  createTray();
  syncAlertMute();
  startAlertStream();
  scheduleUpdateChecks();
  ensureCollectorOnStartup();
  // Auto-sync cadence is restored from config, not from the window: the timer
  // runs whether or not the dashboard is open.
  const offsiteAutoInterval = applyOffsiteAutoSync();
  console.log(JSON.stringify({
    event: 'desktop-ready',
    version: BUILD_INFO.version,
    commit: BUILD_INFO.commit,
    updateCheck: settings.updateCheck === true,
    updateCheckUrl: settings.updateCheckUrl ? 'configured' : '',
    autostart: settings.autostart === true,
    clickThrough: settings.clickThrough,
    openMainOnStart: settings.openMainOnStart === true,
    onboarding: showOnboarding,
    offsiteAutoSync: { intervalMinutes: offsiteAutoInterval, nextRunAt: offsiteAutoNextAt },
    window: { alwaysOnTop: true, transparent: true, focusable: true, resizable: true, frame: false, skipTaskbar: true },
    mainWindow: { created: true, visible: mainWin?.isVisible() === true, focusable: true, frame: true, resizable: true },
  }));
});

handle('get-settings', () => settings);
handle('get-port', () => settings.port);

handle('onboarding-status', () => ({
  ok: true,
  done: settings.onboardingDone === true,
  version: BUILD_INFO.version,
  port: settings.port,
}));

handle('onboarding-finish', (event, payload) => {
  if (payload && typeof payload === 'object') {
    if ('autostart' in payload) {
      settings.autostart = payload.autostart === true;
      app.setLoginItemSettings({ openAtLogin: settings.autostart });
    }
    if ('openMainOnStart' in payload) settings.openMainOnStart = payload.openMainOnStart === true;
    if ('updateCheck' in payload) {
      settings.updateCheck = payload.updateCheck === true;
      if (settings.updateCheck) {
        scheduleUpdateChecks();
        runUpdateCheck();
      }
    }
  }
  return finishOnboarding();
});

// D17-4: anchor trust to this app's own renderer directory.
const RENDERER_ROOT = path.join(__dirname, 'renderer');

function trustedSender(event) {
  const senderUrl = event.senderFrame?.url ?? event.sender?.getURL?.() ?? '';
  return isTrustedSenderUrl(senderUrl, RENDERER_ROOT);
}

function guard(handler) {
  return (event, ...args) => trustedSender(event) ? handler(event, ...args) : { ok: false, error: 'untrusted sender' };
}

function handle(channel, handler) {
  ipcMain.handle(channel, guard(handler));
}

function on(channel, handler) {
  ipcMain.on(channel, guard(handler));
}

// About page: version/commit/builtAt plus runtime versions. Read-only and local.
handle('app-info', () => ({ ...BUILD_INFO }));

// ---- update check / download ---------------------------------------------
// Opt-in. With the switch on, one check runs shortly after startup and then
// every six hours. A download requires the manifest's sha512, lands in the OS
// temp directory and is re-verified right before the installer is spawned; the
// app then quits so NSIS can replace its files.
let updateState = { last: null, download: null, announced: null };
let updateTimer = null;
let updateCheckInFlight = false;
let updateDownloadInFlight = false;
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_FIRST_DELAY_MS = 60 * 1000;

function announceUpdate(result) {
  if (!result || result.status !== 'update' || !result.latest) return;
  if (updateState.announced === result.latest) return;
  updateState.announced = result.latest;
  try {
    tray?.displayBalloon({
      title: 'lens 有新版本',
      content: `${result.latest} 可用（当前 ${result.current}）`,
      icon: TRAY_ICON,
    });
  } catch {
    // A balloon is best-effort; the settings page still shows the result.
  }
  broadcastToWindows('update-available', {
    current: result.current ?? null,
    latest: result.latest,
    notes: result.notes ?? null,
    canDownload: Boolean(result.url && result.sha512),
  });
}

async function runUpdateCheck() {
  if (settings.updateCheck !== true) return null;
  if (updateCheckInFlight) return null;
  updateCheckInFlight = true;
  try {
    const result = await checkForUpdate({
      feedUrl: settings.updateCheckUrl || DEFAULT_UPDATE_FEED,
      currentVersion: BUILD_INFO.version,
      // net.fetch rides the Chromium network stack; the Node fetch would fail
      // behind a local TLS-terminating proxy because it ignores the OS store.
      fetchImpl: (input, init) => net.fetch(input, init),
    });
    updateState.last = result;
    announceUpdate(result);
    console.log(JSON.stringify({
      event: 'update-check',
      status: result.status,
      latest: result.latest ?? null,
      error: result.error ?? null,
    }));
    return result;
  } finally {
    updateCheckInFlight = false;
  }
}

function scheduleUpdateChecks() {
  if (updateTimer) {
    clearTimeout(updateTimer);
    updateTimer = null;
  }
  if (settings.updateCheck !== true) return;
  updateTimer = setTimeout(() => {
    runUpdateCheck();
    updateTimer = setInterval(runUpdateCheck, UPDATE_INTERVAL_MS);
    updateTimer.unref?.();
  }, UPDATE_FIRST_DELAY_MS);
  updateTimer.unref?.();
}

async function hashFileSha512(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

handle('update-settings', () => ({
  updateCheck: settings.updateCheck === true,
  updateCheckUrl: settings.updateCheckUrl ?? '',
  defaultFeedUrl: DEFAULT_UPDATE_FEED,
  last: updateState.last,
  download: updateState.download
    ? { version: updateState.download.version, bytes: updateState.download.bytes }
    : null,
}));

// Turning the switch on is the user's explicit consent; the feed URL is still
// validated as http(s) so a typo cannot smuggle in file:// or a javascript: URL.
handle('set-update-settings', (event, patch) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'invalid payload' };
  if ('updateCheckUrl' in patch) {
    const normalized = normalizeFeedUrl(patch.updateCheckUrl);
    if (normalized === null) return { ok: false, error: '更新源必须是 http/https 地址' };
    settings.updateCheckUrl = normalized;
  }
  if ('updateCheck' in patch) settings.updateCheck = patch.updateCheck === true;
  scheduleSettingsSave();
  scheduleUpdateChecks();
  if (settings.updateCheck === true) runUpdateCheck();
  return { ok: true, updateCheck: settings.updateCheck === true, updateCheckUrl: settings.updateCheckUrl ?? '' };
});

// Manual checks and the 6-hour timer share one path so they cannot disagree.
handle('check-update', async (event) => {
  if (!trustedSender(event)) return { ok: false, status: 'error', error: 'untrusted sender' };
  if (settings.updateCheck !== true) return { ok: false, status: 'disabled', error: '更新检查未开启' };
  return runUpdateCheck();
});

handle('download-update', async (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  if (process.platform !== 'win32') return { ok: false, error: '当前平台不支持安装更新' };
  if (updateDownloadInFlight) return { ok: false, error: '更新包正在下载' };
  const last = updateState.last;
  if (!last || last.status !== 'update') return { ok: false, error: '没有可下载的新版本，请先检查' };
  if (!last.url) return { ok: false, error: '清单未提供下载地址' };
  if (!normalizeSha512(last.sha512)) return { ok: false, error: '清单未提供 sha512，拒绝下载' };

  const version = last.latest;
  const destDir = path.join(app.getPath('temp'), 'lens-update');
  updateDownloadInFlight = true;
  let lastSentAt = 0;
  try {
    const result = await downloadUpdate({
      url: last.url,
      sha512: last.sha512,
      destDir,
      fileName: `Lens-Setup-${version}.exe`,
      fetchImpl: (input, init) => net.fetch(input, init),
      onProgress: ({ received, total }) => {
        const at = Date.now();
        if (at - lastSentAt < 200 && (!total || received < total)) return;
        lastSentAt = at;
        if (!event.sender || event.sender.isDestroyed?.()) return;
        event.sender.send('update-progress', {
          version,
          received,
          total: total ?? null,
          percent: total ? Math.min(100, Math.floor((received / total) * 100)) : null,
        });
      },
    });
    if (!result.ok) return { ok: false, error: result.error };
    updateState.download = { version, path: result.path, sha512: result.sha512, bytes: result.bytes };
    console.log(JSON.stringify({ event: 'update-download', version, bytes: result.bytes }));
    return { ok: true, version, bytes: result.bytes };
  } finally {
    updateDownloadInFlight = false;
  }
});

handle('install-update', async (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  if (process.platform !== 'win32') return { ok: false, error: '当前平台不支持安装更新' };
  const download = updateState.download;
  if (!download) return { ok: false, error: '请先下载更新包' };
  if (!updateState.last || updateState.last.latest !== download.version) {
    updateState.download = null;
    return { ok: false, error: '已发现更新的版本，请重新下载' };
  }
  let actual;
  try {
    actual = await hashFileSha512(download.path);
  } catch (error) {
    updateState.download = null;
    return { ok: false, error: `安装包不可读：${String(error?.message ?? error)}` };
  }
  if (actual !== download.sha512) {
    updateState.download = null;
    return { ok: false, error: '安装包校验失败，请重新下载' };
  }
  try {
    const child = spawn(download.path, [], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (error) {
    return { ok: false, error: `无法启动安装程序：${String(error?.message ?? error)}` };
  }
  // Let the IPC reply reach the renderer before the shell exits.
  setTimeout(() => app.quit(), 500);
  return { ok: true };
});
// The login item is the shell alone, so a machine that boots straight into Lens
// would otherwise sit on ECONNREFUSED until someone opens the collector page and
// clicks 重启后台服务. Ensure a serve is answering on startup instead. Detached,
// so it outlives the shell; fire-and-forget, so a slow health probe never holds
// up the first frame.
function ensureCollectorOnStartup() {
  ensureServe(serveLaunchOptions()).then((result) => {
    rememberServeFlags(result?.carriedFlags);
    console.log(JSON.stringify({
      event: 'serve-ensure',
      ok: result.ok === true,
      alreadyRunning: result.alreadyRunning === true,
      started: result.started === true,
      pid: result.pid ?? null,
      elapsedMs: result.elapsedMs ?? null,
      error: result.error ?? null,
    }));
  }).catch((error) => {
    console.log(JSON.stringify({ event: 'serve-ensure', ok: false, error: String(error?.message ?? error) }));
  });
}

// Collector restart is a one-shot process swap performed here, never in the
// renderer: the listener on our port is verified to be `cli.mjs serve` before it
// is stopped, and the replacement is spawned detached so it outlives this app.
handle('restart-serve', async (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const result = await restartServe(serveLaunchOptions());
  rememberServeFlags(result?.carriedFlags);
  console.log(JSON.stringify({
    event: 'serve-restart',
    ok: result.ok,
    pid: result.pid ?? null,
    previousPid: result.previousPid ?? null,
    elapsedMs: result.elapsedMs ?? null,
    error: result.error ?? null,
  }));
  return result;
});

handle('restore-list', (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const { backupsDir } = restoreContext();
  return { ok: true, snapshots: listBackups({ backupsDir }) };
});

handle('restore-preview', async (event, payload) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const { dataDir, dbPath, backupsDir } = restoreContext();
  const snapshotPath = typeof payload?.snapshotPath === 'string' ? payload.snapshotPath : null;
  if (!allowedRestoreSnapshot(snapshotPath, backupsDir)) return { ok: false, error: 'snapshot not found' };
  try {
    const preview = await previewRestore({ backupPath: snapshotPath, dbPath, dataDir, backupsDir });
    return { ok: true, preview, previewToken: issueRestorePreview(snapshotPath, dbPath) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  }
});

handle('stop-serve', async (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const result = await stopServe({
    port: settings.port,
    cliEntry: resolveCliEntry({ packaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath }),
  });
  if (result?.ok && result.stopped) {
    restoreServeFlags = result.carriedFlags ?? null;
    rememberServeFlags(restoreServeFlags);
  }
  return result;
});

handle('restore-apply', async (event, payload) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  if (payload?.confirm !== true) return { ok: false, error: 'explicit confirmation required' };
  if (restoreApplyInFlight) return { ok: false, error: 'restore already in progress' };
  const { dataDir, dbPath, backupsDir } = restoreContext();
  const snapshotPath = typeof payload?.snapshotPath === 'string' ? payload.snapshotPath : null;
  if (!allowedRestoreSnapshot(snapshotPath, backupsDir)) return { ok: false, error: 'snapshot not found' };
  const preview = consumeRestorePreview(payload?.previewToken, snapshotPath, dbPath);
  if (!preview.ok) return { ok: false, error: preview.error, code: 'invalid_restore_preview' };
  restoreApplyInFlight = true;
  try {
    const result = await restoreBackup({ backupPath: snapshotPath, dbPath, backupsDir, dataDir, apply: true });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  } finally {
    restoreApplyInFlight = false;
  }
});

// ---- M61 cloud backup (private Git mirror) -------------------------------
// The renderer only ever sees a repo path and a passphrase file path. The
// passphrase itself is read here, passed to the crypto helper in memory, and
// never returned to the renderer or written to config/logs.
handle('offsite-get', () => {
  try {
    const config = loadConfig();
    const offsite = config.backup?.offsite ?? {};
    const resolved = resolveOffsiteSettings(config);
    let status = null;
    if (resolved.repo) {
      status = statusOffsite({ stagingDir: resolved.stagingDir, repo: resolved.repo, branch: resolved.branch });
    }
    return {
      ok: true,
      settings: {
        repo: offsite.repo ?? '',
        branch: resolved.branch,
        keep: resolved.keep,
        passphraseFile: offsite.passphraseFile ?? '',
        stagingDir: resolved.stagingDir,
        envPassphrase: Boolean(process.env.LENS_BACKUP_PASSPHRASE),
        intervalMinutes: resolved.intervalMinutes,
      },
      // Read-only projection of the timer the main process owns: the renderer
      // shows the cadence and the next tick, it never schedules anything.
      autoSync: { intervalMinutes: resolved.intervalMinutes, nextRunAt: offsiteAutoNextAt },
      status,
    };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  }
});

handle('offsite-save', (event, payload) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const repo = typeof payload?.repo === 'string' ? payload.repo.trim() : '';
  if (repo === '') return { ok: false, error: '私有仓地址不能为空' };
  const branch = typeof payload?.branch === 'string' && payload.branch.trim() ? payload.branch.trim() : 'main';
  const keepInput = Number(payload?.keep);
  const keep = Number.isSafeInteger(keepInput) && keepInput >= 1 ? keepInput : 4;
  const passphraseFile = typeof payload?.passphraseFile === 'string' ? payload.passphraseFile.trim() : '';
  const passphrase = typeof payload?.passphrase === 'string' ? payload.passphrase : '';
  try {
    const current = loadConfig().backup?.offsite ?? {};
    // An older renderer that omits the field keeps the stored cadence instead of
    // silently turning auto-sync off.
    const intervalMinutes = payload?.intervalMinutes === undefined
      ? normalizeSyncInterval(current.intervalMinutes)
      : normalizeSyncInterval(payload.intervalMinutes);
    // Typing a passphrase in the panel writes the file the user pointed at (or
    // the default ~/.lens/pass.txt), so nobody has to create it by hand. The
    // value is used here and dropped: it never reaches config, logs or the
    // renderer's stored state.
    let resolvedPassphraseFile = passphraseFile || null;
    if (passphrase.trim() !== '') {
      const target = passphraseFile || path.join(restoreContext().dataDir, 'pass.txt');
      try {
        resolvedPassphraseFile = writePassphraseFile({ file: target, passphrase });
      } catch (error) {
        if (error?.code === 'offsite_passphrase_exists') {
          return {
            ok: false,
            code: error.code,
            error: `口令文件已存在（${target}）；替换会让已推送的快照无法解密，请手动编辑或删除后重试`,
          };
        }
        if (error?.code === 'offsite_passphrase_too_short') {
          return { ok: false, code: error.code, error: '口令至少 12 个字符' };
        }
        throw error;
      }
    }
    saveBackupConfig(undefined, { offsite: { ...current, enabled: true, repo, branch, keep, passphraseFile: resolvedPassphraseFile, intervalMinutes } });
    // Saving is the switch: the timer is re-armed here, so the panel never has to
    // reach for a second "apply" button.
    applyOffsiteAutoSync();
    return { ok: true, settings: { repo, branch, keep, passphraseFile: resolvedPassphraseFile ?? '', intervalMinutes } };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});

// One sync routine for both entry points: the manual button and the auto-sync
// timer take exactly the same path, so a scheduled push cannot diverge from a
// clicked one. `offsiteSyncInFlight` keeps a timer tick from stacking on top of
// a manual run (the snapshot is expensive and git is not reentrant).
async function performOffsiteSync() {
  if (offsiteSyncInFlight) return { ok: false, error: '同步已在进行' };
  offsiteSyncInFlight = true;
  try {
    const { offsite } = offsiteContext();
    if (!offsite.repo) return { ok: false, error: '请先配置私有仓地址' };
    const passphrase = offsitePassphrase(offsite);
    const runtime = process.env.LENS_NODE || process.execPath;
    const cliEntry = resolveCliEntry({
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    });
    const outcome = await runOffsiteSync({
      cliEntry,
      nodeBinary: runtime,
      args: buildOffsiteSyncArgs({
        repo: offsite.repo,
        branch: offsite.branch,
        keep: offsite.keep,
        stagingDir: offsite.stagingDir,
      }),
      passphrase,
      cwd: process.cwd(),
    });
    if (!outcome.ok) {
      try {
        const dataDir = process.env.LENS_HOME || path.join(homedir(), '.lens');
        mkdirSync(dataDir, { recursive: true });
        const detail = outcome.detail && outcome.detail !== outcome.error ? `\n${outcome.detail}` : '';
        appendFileSync(path.join(dataDir, 'offsite-sync.log'), `${new Date().toISOString()} ${outcome.code ?? 'offsite_sync_failed'}: ${outcome.error}${detail}\n`, 'utf8');
      } catch { /* diagnostics only: never replace the sync error with a log error */ }
      return { ok: false, error: outcome.error, code: outcome.code };
    }
    return { ok: true, result: outcome.result };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  } finally {
    offsiteSyncInFlight = false;
  }
}

handle('offsite-sync', (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  return performOffsiteSync();
});

// ---- auto sync ----------------------------------------------------------
// A chained timeout, not setInterval: the next run is armed when the previous
// one finishes, so a slow push (network, large DB) can never pile up. The
// cadence lives in config (`backup.offsite.intervalMinutes`) so it survives a
// restart and is visible to `backup remote`; 0 means manual only.
let offsiteAutoTimer = null;
let offsiteAutoNextAt = null;

function stopOffsiteAutoSync() {
  if (offsiteAutoTimer) clearTimeout(offsiteAutoTimer);
  offsiteAutoTimer = null;
  offsiteAutoNextAt = null;
}

function scheduleOffsiteAutoSync(minutes) {
  stopOffsiteAutoSync();
  const interval = normalizeSyncInterval(minutes);
  if (interval <= 0) return 0;
  offsiteAutoNextAt = Date.now() + interval * 60000;
  offsiteAutoTimer = setTimeout(() => {
    offsiteAutoTimer = null;
    offsiteAutoNextAt = null;
    runOffsiteAutoSync(interval).catch((error) => {
      console.error(JSON.stringify({ event: 'offsite-auto-sync', ok: false, error: String(error?.message ?? error) }));
      if (offsiteAutoTimer === null) scheduleOffsiteAutoSync(interval);
    });
  }, interval * 60000);
  // Never hold the event loop open on quit for a backup tick.
  offsiteAutoTimer.unref?.();
  return interval;
}

function applyOffsiteAutoSync() {
  let minutes = 0;
  try {
    minutes = resolveOffsiteSettings(loadConfig()).intervalMinutes;
  } catch {
    minutes = 0;
  }
  return scheduleOffsiteAutoSync(minutes);
}

function summarizeMergeForUi(merge) {
  if (!merge || merge.ok === false) return null;
  const imported = merge.pulled?.imported ?? [];
  return {
    pulled: imported.length,
    added: imported.reduce((sum, item) => sum + (item.inserted ?? 0), 0),
    conflicts: imported.reduce((sum, item) => sum + (item.conflicts ?? 0), 0),
    gaps: merge.pulled?.gaps?.length ?? 0,
    envelope: merge.pushed?.envelope ?? null,
    full: merge.pushed?.full === true,
  };
}

async function runOffsiteAutoSync(intervalMinutes) {
  const outcome = await performOffsiteSync();
  // A manual sync already running is a skip, not a failure: the snapshot it
  // produces covers this tick too.
  const skipped = outcome.ok === false && outcome.error === '同步已在进行';
  const payload = {
    ok: outcome.ok === true,
    skipped,
    at: Date.now(),
    intervalMinutes,
    envelope: outcome.result?.envelope ?? null,
    merge: summarizeMergeForUi(outcome.result?.merge),
    error: outcome.ok === true || skipped ? null : outcome.error ?? null,
  };
  console.log(JSON.stringify({ event: 'offsite-auto-sync', ...payload }));
  if (mainWin && !mainWin.isDestroyed() && !mainWin.webContents.isLoading()) {
    mainWin.webContents.send('offsite-auto-sync', payload);
  }
  // A settings save during the run already armed the next tick; only chain when
  // nothing is pending.
  if (offsiteAutoTimer === null) scheduleOffsiteAutoSync(intervalMinutes);
}

handle('offsite-pull', (event) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  try {
    const { offsite } = offsiteContext();
    if (!offsite.repo) return { ok: false, error: '请先配置私有仓地址' };
    if (!existsSync(path.join(offsite.stagingDir, '.git'))) {
      ensureStagingRepo({ stagingDir: offsite.stagingDir, repo: offsite.repo, branch: offsite.branch, git: createGitRunner() });
    }
    const snapshots = pullOffsite({ stagingDir: offsite.stagingDir, branch: offsite.branch });
    return { ok: true, snapshots };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  }
});

// Decrypt one published envelope into the local backups directory so the
// existing restore wizard can preview and apply it. The file name comes from
// the manifest, but the path is still re-validated against the staging root.
handle('offsite-download', (event, payload) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const file = typeof payload?.file === 'string' ? payload.file.trim() : '';
  if (!/^snapshots\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.db\.enc$/.test(file)) {
    return { ok: false, error: 'invalid snapshot' };
  }
  try {
    const { offsite, backupsDir } = offsiteContext();
    const root = path.resolve(offsite.stagingDir, 'snapshots');
    const source = path.resolve(offsite.stagingDir, file);
    if (!source.startsWith(root + path.sep)) return { ok: false, error: 'invalid snapshot' };
    if (!existsSync(source)) return { ok: false, error: 'snapshot not found' };
    const passphrase = offsitePassphrase(offsite);
    mkdirSync(backupsDir, { recursive: true });
    const base = path.basename(file).replace(/\.enc$/, '');
    let name = BACKUP_PATTERN.test(base) ? base : restoreSnapshotName();
    for (let attempt = 1; existsSync(path.join(backupsDir, name)); attempt += 1) {
      if (attempt > 1000) throw new Error('unable to allocate a unique snapshot name');
      name = name.replace(/\.db$/, `-${attempt}.db`);
    }
    const target = path.join(backupsDir, name);
    const expectSha256 = typeof payload?.plainSha256 === 'string' ? payload.plainSha256 : null;
    const opened = unsealFile({ input: source, output: target, passphrase, expectSha256 });
    return { ok: true, path: target, plainSha256: opened.plainSha256, name };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), code: error?.code ?? null };
  }
});

// Renderer → main-process loopback bridge. Only our own file:// pages may call
// it, and only whitelisted read models plus the two mutating endpoints proceed.
handle('api-request', (event, payload) => {
  const senderUrl = event.senderFrame?.url ?? event.sender?.getURL?.() ?? '';
  if (!isTrustedSenderUrl(senderUrl, RENDERER_ROOT)) return { ok: false, status: 0, error: 'untrusted sender' };
  return requestLoopback({ port: settings.port, token: currentAuthToken(), payload });
});
// CSV export from the drill view: the renderer owns the formatted rows and
// sends the text; the main process lands it under ~/.lens/exports. A fixed
// folder instead of a save dialog keeps the flow one-click; the UI echoes the
// resulting path. BOM so Excel opens UTF-8 Chinese without mojibake.
handle('export-csv', (event, payload) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  const name = typeof payload?.name === 'string' && /^[a-z0-9_-]{1,40}$/i.test(payload.name) ? payload.name : 'export';
  const csv = payload?.csv;
  if (typeof csv !== 'string' || csv.length === 0) return { ok: false, error: 'empty csv' };
  if (Buffer.byteLength(csv) > 32 * 1024 * 1024) return { ok: false, error: 'csv too large' };
  try {
    const home = process.env.LENS_HOME || path.join(homedir(), '.lens');
    const dir = path.join(home, 'exports');
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const file = path.join(dir, `${name}-${stamp}${attempt ? `-${attempt}` : ''}.csv`);
      try {
        // Exclusive create: two exports in one second must not silently replace
        // the first file (D127).
        writeFileSync(file, `\ufeff${csv}`, { encoding: 'utf8', flag: 'wx' });
        return { ok: true, path: file, bytes: Buffer.byteLength(csv) };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    throw new Error('unable to allocate a unique export name');
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});

handle('stream-state', () => ({ connected: streamConnected }));
handle('set-autostart', (_event, value) => {
  settings.autostart = Boolean(value);
  scheduleSettingsSave();
  app.setLoginItemSettings({ openAtLogin: settings.autostart });
  return settings.autostart;
});
handle('toggle-click-through', () => applyClickThrough(!settings.clickThrough));
handle('set-click-through', (_event, value) => applyClickThrough(value));
// Float preferences (theme + display mode + poll cadence): validated here so the
// float only ever applies a closed set, and broadcast so an open float reacts
// without a relaunch. The dashboard's settings view is the only writer.
const FLOAT_THEMES = new Set(['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest']);
const FLOAT_MODES = new Set(['detailed', 'compact', 'dock']);
const FLOAT_REFRESH_CHOICES = new Set([1000, 3000, 5000, 10000]);
handle('set-float-settings', (event, patch) => {
  if (!trustedSender(event)) return { ok: false, error: 'untrusted sender' };
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'invalid payload' };
  if ('theme' in patch) {
    if (!FLOAT_THEMES.has(patch.theme)) return { ok: false, error: '悬浮框主题无效' };
    settings.floatTheme = patch.theme;
  }
  if ('mode' in patch) {
    if (!FLOAT_MODES.has(patch.mode)) return { ok: false, error: '展示模式无效' };
    settings.floatMode = patch.mode;
  }
  if ('refreshMs' in patch) {
    const ms = Number(patch.refreshMs);
    if (!FLOAT_REFRESH_CHOICES.has(ms)) return { ok: false, error: '刷新频率无效' };
    settings.floatRefreshMs = ms;
  }
  if ('glass' in patch) settings.floatGlass = patch.glass === true;
  if ('opacity' in patch) {
    const value = Math.round(Number(patch.opacity));
    if (!Number.isFinite(value) || value < 40 || value > 100) return { ok: false, error: '可见度须在 40–100 之间' };
    settings.floatOpacity = value;
  }
  scheduleSettingsSave();
  // 两种模式按钮（悬浮条、设置页）可能交错到达：只看目标模式与真实吸附状态，
  // 让重复的同向请求变成空操作，避免 preDockRect 被覆盖或残留。
  const transition = resolveDockTransition({ floatMode: settings.floatMode, docked });
  if (transition === 'enter') enterDock();
  else if (transition === 'leave') leaveDock();
  const applied = {
    floatTheme: FLOAT_THEMES.has(settings.floatTheme) ? settings.floatTheme : 'void',
    floatMode: settings.floatMode,
    floatRefreshMs: settings.floatRefreshMs,
    floatGlass: settings.floatGlass === true,
    floatOpacity: settings.floatOpacity ?? 100,
  };
  if (win && !win.isDestroyed()) win.webContents.send('float-settings-changed', applied);
  return { ok: true, ...applied };
});
handle('take-navigate', () => {
  const view = pendingNav;
  pendingNav = null;
  return view;
});
handle('open-settings', () => {
  navigateMainWindow('settings');
  return true;
});

// Float move/resize: the renderer drives frameless drag + corner/edge grips and
// streams patches here (fire-and-forget for low latency). floatRect is the
// authoritative rect: reads and merges use it, never live win.getBounds(), whose
// Windows transparent-window roundtrip inflation would grow the float per frame.
handle('float-get-bounds', () => (floatRect ? { ...floatRect } : null));
// Raw cursor point shares the coordinate space of win.getBounds() (both DIP, or
// both physical under Windows DPI virtualization). Using the main-process cursor
// instead of renderer MouseEvent.screenX keeps the drag delta in the same unit as
// the bounds, so high-DPI displays never desync the move.
handle('float-get-cursor', () => screen.getCursorScreenPoint());
on('float-set-bounds', (_event, b) => {
  if (!win || !b || !floatRect) return;
  floatRect = applyFloatPatch(floatRect, b);
  win.setBounds(floatRect, false);
});
handle('float-persist', () => {
  if (!win || !floatRect) return null;
  if (settings.floatMode === 'dock') {
    // 松手时贴近所在屏的顶边就吸回去；否则保留落点。吸附态尺寸锁定，只记位置。
    const area = nearestWorkArea(floatRect, screen.getAllDisplays());
    if (Math.abs(floatRect.y - area.y) <= DOCK_SNAP_PX) {
      floatRect = { ...floatRect, y: area.y };
      win.setBounds(floatRect, false);
    }
    settings.floatDock = { x: floatRect.x, y: floatRect.y };
    scheduleSettingsSave();
    return { ...floatRect };
  }
  // A window dragged past every monitor is clamped back and the corrected rect
  // is written back, so the next launch is on-screen.
  if (!onAnyDisplay(floatRect, screen.getAllDisplays())) {
    const area = nearestWorkArea(floatRect, screen.getAllDisplays());
    floatRect = applyFloatPatch(floatRect, {}, area);
    win.setBounds(floatRect, false);
  }
  settings.floatBounds = { ...floatRect };
  scheduleSettingsSave();
  return settings.floatBounds;
});
handle('float-hide', () => {
  win?.hide();
  // First hide only: the float looks like the app vanished, so point at the
  // tray once. The flag is persisted so it never nags again.
  if (!settings.floatHideHintSeen) {
    settings.floatHideHintSeen = true;
    scheduleSettingsSave();
    tray?.displayBalloon({
      title: 'lens 悬浮框已收起',
      content: '它还在托盘里运行：右键托盘图标选「显示/隐藏悬浮框」即可恢复。',
      icon: TRAY_ICON,
    });
    console.log(JSON.stringify({ event: 'tray-hint', kind: 'float-hidden' }));
  }
  return true;
});
// Transient hover-aware pass-through: while click-through is on, the renderer
// makes the header/grips (and, in dock mode, the whole strip) clickable on
// hover without changing the saved setting.
on('float-set-ignore', (_event, value) => {
  // 只有两个来源可以把窗口变回穿透态：吸附带强制、用户保存的偏好。渲染端的
  // 悬停收回只能把它关掉。退出吸附前发出的那次 mouseleave 会晚一步到达，若不
  // 拦下来，窗口会在已经离开吸附之后被重新设成穿透，UI-27 就是这样偶发失败的。
  if (value && !docked && settings.clickThrough !== true) return;
  setFloatIgnore(value);
});
// Observable pointer state: the stored preference and the effective ignore flag
// legitimately differ while docked, and tests need to see the main-process side.
handle('float-pointer-state', () => ({
  // 报真实吸附态而不是 settings.floatMode：设置写入与窗口变形之间有一段
  // 时间差，外部（设置页、验收脚本）看到的是窗口此刻的样子。
  docked,
  ignore: effectiveIgnore === true,
  storedClickThrough: settings.clickThrough === true,
}));
handle('open-dashboard', (_event, which) => {
  if (which === 'float') {
    if (!win) createWindow();
    else win.show();
    return 'float';
  }
  // The float's alert badge lands on the alerts face directly; its main button
  // only reveals the window on whatever view it was left at.
  if (which === 'alerts') {
    navigateMainWindow('alerts');
    return 'main';
  }
  showMainWindow();
  return 'main';
});

// One unread number for both windows: whichever one reaches the alerts face
// acknowledges it, and the main process broadcasts the new value everywhere.
handle('alerts-ack', () => setAlertUnread(0));
handle('alerts-unread', () => alertUnread);
handle('set-open-main-on-start', (_event, value) => {
  settings.openMainOnStart = value === true;
  scheduleSettingsSave();
  return settings.openMainOnStart;
});

// The tray keeps the app resident; closing the floating window does not quit.
app.on('window-all-closed', () => {});

app.on('before-quit', () => {
  appQuitting = true;
  if (mainSaveTimer) clearTimeout(mainSaveTimer);
  if (updateTimer) clearTimeout(updateTimer);
  stopOffsiteAutoSync();
  persistMainBounds(mainWin);
  flushSettings();
  if (alertRetry) clearTimeout(alertRetry);
  alertStream?.destroy();
});
