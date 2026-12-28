// Runs inside extension pages before their own scripts. It makes "which tab am I on?"
// answer with the website window whose extension icon you clicked.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'chrome-extension:') {
  contextBridge.executeInMainWorld({
    func: (getSiteTab) => {
      // Extensions use either chrome.tabs or browser.tabs, so cover both
      const apis = new Set([globalThis.chrome?.tabs, globalThis.browser?.tabs]);
      for (const tabs of apis) {
        if (!tabs?.query) continue;
        const originalQuery = tabs.query.bind(tabs);
        tabs.query = (queryInfo, callback) => {
          const result = getSiteTab().then((tab) =>
            tab && queryInfo?.active ? [tab] : originalQuery(queryInfo));
          if (typeof callback !== 'function') return result;
          result.then(callback);
        };
      }
    },
    args: [() => ipcRenderer.invoke('popup-site-tab')]
  });
}

// YouTube "remove ads" mode: take ad instructions out of the video data before the player reads it
if (/(^|\.)youtube\.com$/.test(location.hostname) && ipcRenderer.sendSync('youtube-remove-ads')) {
  contextBridge.executeInMainWorld({
    func: () => {
      const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds', 'adBreakHeartbeatParams'];
      const prune = (data) => {
        if (!data || typeof data !== 'object') return data;
        for (const target of [data, data.playerResponse]) {
          if (target) for (const key of AD_KEYS) delete target[key];
        }
        return data;
      };

      // Videos opened after the page has loaded
      const parse = JSON.parse;
      JSON.parse = function (...args) { return prune(parse.apply(this, args)); };
      const json = Response.prototype.json;
      Response.prototype.json = function (...args) { return json.apply(this, args).then(prune); };

      // The first video, whose data is written straight into the page
      let initial;
      Object.defineProperty(window, 'ytInitialPlayerResponse', {
        configurable: true,
        get: () => initial,
        set: (value) => { initial = prune(value); }
      });
    }
  });
}
