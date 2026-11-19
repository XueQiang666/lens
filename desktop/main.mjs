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

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: 320,
    height: 280,
    x: area.width - 340,
    y: 40,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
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
    backgroundColor: '#0a0c12',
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
      click: () => {
        settings.clickThrough = !settings.clickThrough;
        saveSettings(settings);
        win?.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
      },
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
    window: { alwaysOnTop: true, transparent: true, focusable: false, frame: false, skipTaskbar: true },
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
ipcMain.handle('toggle-click-through', () => {
  settings.clickThrough = !settings.clickThrough;
  saveSettings(settings);
  win?.setIgnoreMouseEvents(settings.clickThrough, { forward: true });
  return settings.clickThrough;
});
ipcMain.handle('open-settings', () => {
  createSettingsWindow();
  return true;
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
