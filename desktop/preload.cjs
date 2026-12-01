const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lens', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAutostart: (value) => ipcRenderer.invoke('set-autostart', value),
  toggleClickThrough: () => ipcRenderer.invoke('toggle-click-through'),
  setClickThrough: (value) => ipcRenderer.invoke('set-click-through', value),
  onClickThroughChanged: (cb) => ipcRenderer.on('click-through-changed', (_e, value) => cb(value)),
  openSettings: () => ipcRenderer.invoke('open-settings'),
  // Main-process navigation intent (tray/float → settings view in this window).
  onNavigate: (cb) => ipcRenderer.on('navigate', (_e, view) => cb(view)),
  onWindowVisibility: (cb) => ipcRenderer.on('window-visibility', (_e, visible) => cb(visible)),
  // Pull-style fallback: a navigate intent issued before this window finished
  // wiring its listeners is parked in the main process and claimed on load.
  takeNavigate: () => ipcRenderer.invoke('take-navigate'),
  // Float theme + display mode + poll cadence; main validates and broadcasts to
  // the float window so changes land without reopening it.
  setFloatSettings: (patch) => ipcRenderer.invoke('set-float-settings', patch),
  onFloatSettings: (cb) => ipcRenderer.on('float-settings-changed', (_e, value) => cb(value)),
  openDashboard: (which) => ipcRenderer.invoke('open-dashboard', which),
  // Unread alerts are process-wide: the main process owns the counter and both
  // windows render the same broadcast value, so the two badges never differ.
  ackAlerts: () => ipcRenderer.invoke('alerts-ack'),
  getAlertUnread: () => ipcRenderer.invoke('alerts-unread'),
  onAlertsUnread: (cb) => ipcRenderer.on('alerts-unread', (_e, value) => cb(value)),
  setOpenMainOnStart: (value) => ipcRenderer.invoke('set-open-main-on-start', value),
  getPort: () => ipcRenderer.invoke('get-port'),
  // One-shot collector restart performed by the main process. Resolves to
  // { ok, port, pid, previousPid, started, error }; never rejects.
  restartServe: () => ipcRenderer.invoke('restart-serve'),
  stopServe: () => ipcRenderer.invoke('stop-serve'),
  listRestoreSnapshots: () => ipcRenderer.invoke('restore-list'),
  previewRestore: (snapshotPath) => ipcRenderer.invoke('restore-preview', { snapshotPath }),
  applyRestore: (payload) => ipcRenderer.invoke('restore-apply', payload),
  // About page: local metadata only; update check stays in the main process and
  // only runs when the user explicitly enabled it and pressed the button.
  getAppInfo: () => ipcRenderer.invoke('app-info'),
  getUpdateSettings: () => ipcRenderer.invoke('update-settings'),
  setUpdateSettings: (patch) => ipcRenderer.invoke('set-update-settings', patch),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  getFloatBounds: () => ipcRenderer.invoke('float-get-bounds'),
  getCursor: () => ipcRenderer.invoke('float-get-cursor'),
  setFloatBounds: (bounds) => ipcRenderer.send('float-set-bounds', bounds),
  setFloatIgnore: (value) => ipcRenderer.send('float-set-ignore', value),
  // { docked, ignore, storedClickThrough } — dock mode forces ignore on while
  // the saved preference is preserved for the way back out.
  getFloatPointerState: () => ipcRenderer.invoke('float-pointer-state'),
  persistFloat: () => ipcRenderer.invoke('float-persist'),
  hideFloat: () => ipcRenderer.invoke('float-hide'),
  // Loopback data plane: the renderer never opens a socket. `api()` resolves to
  // { ok, status, json }; `onServerFrame()` receives the main-process SSE fan-out.
  api: (path, options = {}) => ipcRenderer.invoke('api-request', {
    path,
    method: options.method ?? 'GET',
    body: options.body ?? null,
  }),
  getStreamState: () => ipcRenderer.invoke('stream-state'),
  // Drill-view CSV export: text in, absolute path out (the main process writes).
  exportCsv: (payload) => ipcRenderer.invoke('export-csv', payload),
  onServerFrame: (cb) => ipcRenderer.on('server-frame', (_e, frame) => cb(frame)),
  onStreamState: (cb) => ipcRenderer.on('stream-state', (_e, state) => cb(state)),
});
