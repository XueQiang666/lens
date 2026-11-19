import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, screen } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSettings, saveSettings } from './settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let settings = loadSettings();
let win = null;
let mainWin = null;
let settingsWin = null;
let tray = null;

const ASSETS = path.join(__dirname, 'assets');
const APP_ICON = path.join(ASSETS, 'icon.ico');
const TRAY_ICON = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));

const FLOAT_MIN = { width: 260, height: 220 };
const FLOAT_MAX = { width: 720, height: 680 };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const saved = settings.floatBounds;
  const bounds = saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)
    ? {
        width: clamp(saved.width, FLOAT_MIN.width, FLOAT_MAX.width),
        height: clamp(saved.height, FLOAT_MIN.height, FLOAT_MAX.height),
        x: Number.isFinite(saved.x) ? saved.x : area.width - 340,
        y: Number.isFinite(saved.y) ? saved.y : 40,
      }
    : { width: 320, height: 380, x: area.width - 340, y: 40 };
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
      // Trusted local-only window: renderer (file://) calls the 127.0.0.1 collector.
      // Relax same-origin here so the server can stay CORS-tight (external sites cannot read it).
      webSecurity: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    win = null;
  });
}

// Single path for the pass-through toggle so the tray, the settings window and
// the float's own button all stay in sync (the float shows a live badge).
function applyClickThrough(value) {
  settings.clickThrough = Boolean(value);
  saveSettings(settings);
  win?.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
  win?.webContents.send('click-through-changed', settings.clickThrough);
  return settings.clickThrough;
}

function createMainWindow() {
  if (mainWin) {
    mainWin.focus();
    return mainWin;
  }
  mainWin = new BrowserWindow({
    width: 1200,
    height: 800,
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
      // Same trusted-local tradeoff as the floating window: the file:// renderer
      // talks to the 127.0.0.1 collector while the server stays CORS-tight.
      webSecurity: false,
    },
  });
  mainWin.loadFile(path.join(__dirname, 'renderer', 'dashboard.html'));
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.on('closed', () => {
    mainWin = null;
  });
  return mainWin;
}

function createSettingsWindow() {
  if (settingsWin) {
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 380,
    height: 300,
    frame: true,
    transparent: false,
    resizable: false,
    focusable: true,
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

function createTray() {
  tray = new Tray(TRAY_ICON);
  const menu = Menu.buildFromTemplate([
    { label: '打开主界面', click: createMainWindow },
    {
      label: '显示/隐藏悬浮框',
      click: () => {
        if (!win) return createWindow();
        if (win.isVisible()) win.hide();
        else win.show();
      },
    },
    { label: '设置', click: createSettingsWindow },
    {
      label: '切换点击穿透',
      click: () => applyClickThrough(!settings.clickThrough),
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
  tray.setToolTip('lens 用量悬浮框');
  tray.setContextMenu(menu);
}

app.whenReady().then(() => {
  // Autostart defaults to off; only the persisted user choice is applied.
  app.setLoginItemSettings({ openAtLogin: settings.autostart === true });
  createWindow();
  createMainWindow();
  createTray();
  console.log(JSON.stringify({
    event: 'desktop-ready',
    autostart: settings.autostart === true,
    clickThrough: settings.clickThrough,
    window: { alwaysOnTop: true, transparent: true, focusable: true, resizable: true, frame: false, skipTaskbar: true },
    mainWindow: { created: true, focusable: true, frame: true, resizable: true },
  }));
});

ipcMain.handle('get-settings', () => settings);
ipcMain.handle('get-port', () => settings.port);
ipcMain.handle('set-autostart', (_event, value) => {
  settings.autostart = Boolean(value);
  saveSettings(settings);
  app.setLoginItemSettings({ openAtLogin: settings.autostart });
  return settings.autostart;
});
ipcMain.handle('toggle-click-through', () => applyClickThrough(!settings.clickThrough));
ipcMain.handle('set-click-through', (_event, value) => applyClickThrough(value));
ipcMain.handle('open-settings', () => {
  createSettingsWindow();
  return true;
});

// Float move/resize: the renderer drives frameless drag + corner/edge grips and
// streams absolute bounds here (fire-and-forget for low latency); size is
// clamped authoritatively in main. Bounds persist on drag/resize end.
ipcMain.handle('float-get-bounds', () => (win ? win.getBounds() : null));
// Raw cursor point shares the coordinate space of win.getBounds() (both DIP, or
// both physical under Windows DPI virtualization). Using the main-process cursor
// instead of renderer MouseEvent.screenX keeps the drag delta in the same unit as
// the bounds, so high-DPI displays never desync the move.
ipcMain.handle('float-get-cursor', () => screen.getCursorScreenPoint());
ipcMain.on('float-set-bounds', (_event, b) => {
  if (!win || !b) return;
  const next = win.getBounds();
  if (Number.isFinite(b.x)) next.x = Math.round(b.x);
  if (Number.isFinite(b.y)) next.y = Math.round(b.y);
  if (Number.isFinite(b.width)) next.width = clamp(Math.round(b.width), FLOAT_MIN.width, FLOAT_MAX.width);
  if (Number.isFinite(b.height)) next.height = clamp(Math.round(b.height), FLOAT_MIN.height, FLOAT_MAX.height);
  win.setBounds(next, false);
});
ipcMain.handle('float-persist', () => {
  if (!win) return null;
  settings.floatBounds = win.getBounds();
  saveSettings(settings);
  return settings.floatBounds;
});
ipcMain.handle('float-hide', () => {
  win?.hide();
  return true;
});
// Transient hover-aware pass-through: while click-through is on, the renderer
// makes the header/grips clickable on hover without changing the saved setting.
ipcMain.on('float-set-ignore', (_event, value) => {
  win?.setIgnoreMouseEvents(Boolean(value), { forward: true });
});
ipcMain.handle('open-dashboard', (_event, which) => {
  if (which === 'float') {
    if (!win) createWindow();
    else win.show();
    return 'float';
  }
  createMainWindow();
  return 'main';
});

// The tray keeps the app resident; closing the floating window does not quit.
app.on('window-all-closed', () => {});
