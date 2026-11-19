import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, screen } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSettings, saveSettings } from './settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let settings = loadSettings();
let win = null;
let settingsWin = null;
let tray = null;

const ICON = nativeImage.createFromDataURL(
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
);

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
  tray = new Tray(ICON);
  const menu = Menu.buildFromTemplate([
    {
      label: '显示/隐藏',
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
  createTray();
  console.log(JSON.stringify({
    event: 'desktop-ready',
    autostart: settings.autostart === true,
    clickThrough: settings.clickThrough,
    window: { alwaysOnTop: true, transparent: true, focusable: false, frame: false, skipTaskbar: true },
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

// The tray keeps the app resident; closing the floating window does not quit.
app.on('window-all-closed', () => {});
