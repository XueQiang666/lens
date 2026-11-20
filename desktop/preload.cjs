const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lens', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAutostart: (value) => ipcRenderer.invoke('set-autostart', value),
  toggleClickThrough: () => ipcRenderer.invoke('toggle-click-through'),
  setClickThrough: (value) => ipcRenderer.invoke('set-click-through', value),
  onClickThroughChanged: (cb) => ipcRenderer.on('click-through-changed', (_e, value) => cb(value)),
  openSettings: () => ipcRenderer.invoke('open-settings'),
  openDashboard: (which) => ipcRenderer.invoke('open-dashboard', which),
  getPort: () => ipcRenderer.invoke('get-port'),
  // One-shot collector restart performed by the main process. Resolves to
  // { ok, port, pid, previousPid, started, error }; never rejects.
  restartServe: () => ipcRenderer.invoke('restart-serve'),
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
