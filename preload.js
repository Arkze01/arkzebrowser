const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('extAPI', {
  onOpenTab: (cb) => ipcRenderer.on('open-tab', (event, url) => cb(url)),
  onCloseTab: (cb) => ipcRenderer.on('close-tab', (event, wcId) => cb(wcId)),
  getHidden: (id) => ipcRenderer.invoke('tools-hidden', id),
  pickElement: (id) => ipcRenderer.invoke('tools-pick', id),
  unhide: (id, selector) => ipcRenderer.invoke('tools-unhide', id, selector),
  getVolume: (id) => ipcRenderer.invoke('tools-get-volume', id),
  setVolume: (id, percent) => ipcRenderer.invoke('tools-set-volume', id, percent),
  getBuiltins: () => ipcRenderer.invoke('builtin-get'),
  setBuiltin: (key, on) => ipcRenderer.invoke('builtin-set', key, on),
  getExtensions: () => ipcRenderer.invoke('get-extensions'),
  loadUnpacked: () => ipcRenderer.invoke('load-unpacked-extension'),
  installFromStore: (urlOrId) => ipcRenderer.invoke('install-from-store', urlOrId),
  toggleExtension: (extPath) => ipcRenderer.invoke('toggle-extension', extPath),
  removeExtension: (extPath) => ipcRenderer.invoke('remove-extension', extPath),
  updateAll: () => ipcRenderer.invoke('update-all-extensions'),
  getPopupUrl: (extId) => ipcRenderer.invoke('get-extension-popup', extId),
  openExtensionForTab: (extId, wcId) => ipcRenderer.invoke('open-extension-for-tab', extId, wcId),
  getActiveWebview: () => ipcRenderer.invoke('get-active-webview'),
  registerTab: (wcId) => ipcRenderer.send('register-tab', wcId),
  selectTab: (wcId) => ipcRenderer.send('select-tab', wcId),
  getFaviconData: (siteUrl) => ipcRenderer.invoke('get-favicon-data', siteUrl),
  getStorageStats: () => ipcRenderer.invoke('get-storage-stats'),
  clearStorageData: (includeCookies) => ipcRenderer.invoke('clear-storage-data', includeCookies),
  getAppVersions: () => ipcRenderer.invoke('get-app-versions'),
  updateAppEngine: () => ipcRenderer.invoke('update-app-engine')
});
