// Runs inside extension pages before their own scripts. It makes "which tab am I on?"
// answer with the website window whose extension icon you clicked.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'chrome-extension:') {
  contextBridge.executeInMainWorld({
    func: (getSiteTab) => {
      if (!globalThis.chrome?.tabs?.query) return;
      const originalQuery = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (queryInfo, callback) => {
        const result = getSiteTab().then((tab) =>
          tab && queryInfo?.active ? [tab] : originalQuery(queryInfo));
        if (typeof callback !== 'function') return result;
        result.then(callback);
      };
    },
    args: [() => ipcRenderer.invoke('popup-site-tab')]
  });
}
