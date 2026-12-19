const { contextBridge, ipcRenderer } = require('electron');

// The float and the dashboard share one sandbox, but not one capability set.
// Process control, restore, export and update-check stay dashboard-only so a
// compromised float cannot restart serve or replace the database (S26).
const isDashboard = /dashboard\.html$/i.test(String(globalThis.location?.pathname ?? ''));
const isOnboarding = /onboarding\.html$/i.test(String(globalThis.location?.pathname ?? ''));

const bridge = {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAutostart: (value) => ipcRenderer.invoke('set-autostart', value),
  toggleClickThrough: () => ipcRenderer.invoke('toggle-click-through'),
  setClickThrough: (value) => ipcRenderer.invoke('set-click-through', value),
  onClickThroughChanged: (cb) => ipcRenderer.on('click-through-changed', (_e, value) => cb(value)),
  openSettings: () => ipcRenderer.invoke('open-settings'),
  onNavigate: (cb) => ipcRenderer.on('navigate', (_e, view) => cb(view)),
  takeNavigate: () => ipcRenderer.invoke('take-navigate'),
  setFloatSettings: (patch) => ipcRenderer.invoke('set-float-settings', patch),
  onFloatSettings: (cb) => ipcRenderer.on('float-settings-changed', (_e, value) => cb(value)),
  openDashboard: (which) => ipcRenderer.invoke('open-dashboard', which),
  ackAlerts: () => ipcRenderer.invoke('alerts-ack'),
  getAlertUnread: () => ipcRenderer.invoke('alerts-unread'),
  onAlertsUnread: (cb) => ipcRenderer.on('alerts-unread', (_e, value) => cb(value)),
  setOpenMainOnStart: (value) => ipcRenderer.invoke('set-open-main-on-start', value),
  getPort: () => ipcRenderer.invoke('get-port'),
  getAppInfo: () => ipcRenderer.invoke('app-info'),
  getFloatBounds: () => ipcRenderer.invoke('float-get-bounds'),
  getCursor: () => ipcRenderer.invoke('float-get-cursor'),
  setFloatBounds: (bounds) => ipcRenderer.send('float-set-bounds', bounds),
  setFloatIgnore: (value) => ipcRenderer.send('float-set-ignore', value),
  getFloatPointerState: () => ipcRenderer.invoke('float-pointer-state'),
  persistFloat: () => ipcRenderer.invoke('float-persist'),
  hideFloat: () => ipcRenderer.invoke('float-hide'),
  api: (path, options = {}) => ipcRenderer.invoke('api-request', {
    path,
    method: options.method ?? 'GET',
    body: options.body ?? null,
  }),
  getStreamState: () => ipcRenderer.invoke('stream-state'),
  onServerFrame: (cb) => ipcRenderer.on('server-frame', (_e, frame) => cb(frame)),
  onStreamState: (cb) => ipcRenderer.on('stream-state', (_e, state) => cb(state)),
};

if (isOnboarding) {
  Object.assign(bridge, {
    onboardingStatus: () => ipcRenderer.invoke('onboarding-status'),
    finishOnboarding: (payload) => ipcRenderer.invoke('onboarding-finish', payload),
  });
}

if (isDashboard) {
  Object.assign(bridge, {
    restartServe: () => ipcRenderer.invoke('restart-serve'),
    stopServe: () => ipcRenderer.invoke('stop-serve'),
    listRestoreSnapshots: () => ipcRenderer.invoke('restore-list'),
    previewRestore: (snapshotPath) => ipcRenderer.invoke('restore-preview', { snapshotPath }),
    applyRestore: (payload) => ipcRenderer.invoke('restore-apply', payload),
    getOffsiteSettings: () => ipcRenderer.invoke('offsite-get'),
    saveOffsiteSettings: (payload) => ipcRenderer.invoke('offsite-save', payload),
    syncOffsite: () => ipcRenderer.invoke('offsite-sync'),
    pullOffsite: () => ipcRenderer.invoke('offsite-pull'),
    downloadOffsiteSnapshot: (payload) => ipcRenderer.invoke('offsite-download', payload),
    onOffsiteAutoSync: (cb) => ipcRenderer.on('offsite-auto-sync', (_e, payload) => cb(payload)),
    getUpdateSettings: () => ipcRenderer.invoke('update-settings'),
    setUpdateSettings: (patch) => ipcRenderer.invoke('set-update-settings', patch),
    checkUpdate: () => ipcRenderer.invoke('check-update'),
    downloadUpdate: () => ipcRenderer.invoke('download-update'),
    installUpdate: () => ipcRenderer.invoke('install-update'),
    onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (_e, info) => cb(info)),
    onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_e, progress) => cb(progress)),
    exportCsv: (payload) => ipcRenderer.invoke('export-csv', payload),
    onWindowVisibility: (cb) => ipcRenderer.on('window-visibility', (_e, visible) => cb(visible)),
  });
} else {
  // Keep a no-op so float code can share the small visibility helper without
  // receiving the dashboard-only IPC surface.
  bridge.onWindowVisibility = () => {};
}

contextBridge.exposeInMainWorld('lens', bridge);
