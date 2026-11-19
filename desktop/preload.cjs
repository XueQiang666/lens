const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lens', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setAutostart: (value) => ipcRenderer.invoke('set-autostart', value),
  toggleClickThrough: () => ipcRenderer.invoke('toggle-click-through'),
  openSettings: () => ipcRenderer.invoke('open-settings'),
  openDashboard: (which) => ipcRenderer.invoke('open-dashboard', which),
  getPort: () => ipcRenderer.invoke('get-port'),
});
