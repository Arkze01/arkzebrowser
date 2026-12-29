// Main-process side of the Downloads pane: saves files, tracks progress and remembers past downloads
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { clipboard } = require('electron');

const LIST_LIMIT = 500;
const UPDATE_MS = 400;          // progress reaches the pane at most this often
const FLOOD_LIMIT = 10;         // downloads a site may start by itself in a minute
const isWebUrl = (url) => /^https?:\/\//i.test(url);

// File types that can run code. Opening one asks first
const RISKY = new RegExp('\\.(exe|msi|msix|msixbundle|appx|appxbundle|appinstaller|application|com|scr|pif|cpl|bat|cmd|' +
  'ps1|psm1|vbs|vbe|js|jse|mjs|wsf|wsh|hta|jar|py|pyw|reg|inf|lnk|url|scf|chm|hlp|msc|msp|mst|dll|sys|gadget|' +
  'iso|img|vhd|vhdx|library-ms|search-ms|settingcontent-ms|xll|docm|xlsm|pptm|one)$', 'i');

function safeName(raw) {
  let name = path.win32.basename(String(raw || ''))
    // Hidden direction characters can make "exe" look like "pdf"
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = '_' + name;
  const ext = path.extname(name).slice(0, 20);
  if (name.length > 180) name = name.slice(0, 180 - ext.length) + ext;
  return name || 'download';
}

module.exports = function setupDownloads({ session, handle, app, shell, dialog, getWindow }) {
  const listPath = path.join(app.getPath('userData'), 'downloads.json');
  const live = new Map();       // id -> Electron's DownloadItem, only while it can still move
  const retries = new Map();    // address being downloaded again -> the entry it replaces
  const starts = new Map();     // site -> when it recently started downloads by itself
  const held = new Map();       // site -> downloads stopped for flooding
  const trusted = new Set();    // sites you allowed to download many files

  let ask = false;
  let entries = [];             // newest first
  try {
    const saved = JSON.parse(fs.readFileSync(listPath, 'utf8'));
    ask = !!saved.ask;
    entries = saved.items.filter(e => e && typeof e.id === 'string' && typeof e.path === 'string');
    // Anything unfinished when the app closed cannot carry on
    for (const e of entries) if (e.state === 'progressing' || e.state === 'interrupted') e.state = 'failed';
  } catch (e) {}

  const save = () => {
    try {
      fs.writeFileSync(listPath, JSON.stringify({ ask, items: entries.filter(e => e.state !== 'blocked') }));
    } catch (e) {
      console.error('Could not save the downloads list:', e.message);
    }
  };

  const find = (id) => entries.find(e => e.id === id);
  const active = () => entries.filter(e => e.state === 'progressing');

  // ----- Telling the pane what changed -----
  const changed = new Set();
  let removed = [];
  let timer = null;

  function flush() {
    clearTimeout(timer);
    timer = null;
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('downloads-changed', { changed: [...changed], removed });
      const running = active();
      const total = running.reduce((sum, e) => sum + e.total, 0);
      const unknown = running.some(e => !e.total);
      win.setProgressBar(!running.length ? -1 : unknown ? 2 : running.reduce((sum, e) => sum + e.received, 0) / total);
    }
    changed.clear();
    removed = [];
  }

  function publish(entry, now) {
    if (!entries.includes(entry)) return;
    changed.add(entry);
    if (now) flush();
    else if (!timer) timer = setTimeout(flush, UPDATE_MS);
  }

  function drop(ids) {
    const gone = new Set(ids);
    entries = entries.filter(e => !gone.has(e.id));
    for (const e of changed) if (gone.has(e.id)) changed.delete(e);
    removed.push(...gone);
    save();
    flush();
  }

  function add(entry) {
    entries.unshift(entry);
    if (entries.length > LIST_LIMIT) {
      const extra = entries.slice(LIST_LIMIT).filter(e => !live.has(e.id)).map(e => e.id);
      if (extra.length) drop(extra);
    }
    save();
    publish(entry, true);
  }

  // ----- Saving files -----
  function freePath(folder, name) {
    const taken = new Set(active().map(e => e.path.toLowerCase()));
    const ext = (name.match(/(\.tar)?\.[^.]+$/i) || [''])[0];
    const stem = name.slice(0, name.length - ext.length);
    for (let i = 0; ; i++) {
      const full = path.join(folder, i ? `${stem} (${i})${ext}` : name);
      if (!taken.has(full.toLowerCase()) && !fs.existsSync(full)) return full;
    }
  }

  // Windows' own "this came from the internet" label, so SmartScreen and Office protect you as with Chrome
  async function markFromInternet(entry) {
    if (process.platform !== 'win32') return;
    let source = 'about:internet';
    try { if (isWebUrl(entry.url)) source = new URL(entry.url).origin + '/'; } catch (e) {}
    await fs.promises.writeFile(entry.path + ':Zone.Identifier',
      `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${source}\r\n`, { flag: 'wx' }).catch(() => {});
  }

  // Stops a page from filling the disk with files you never asked for
  function isFlooding(host, item) {
    if (item.hasUserGesture() || trusted.has(host)) return false;
    const now = Date.now();
    const recent = (starts.get(host) || []).filter(t => now - t < 60000);
    if (recent.length >= FLOOD_LIMIT) return true;
    recent.push(now);
    starts.set(host, recent);
    return false;
  }

  function hold(host, url, contents) {
    let stopped = held.get(host);
    if (!stopped || !find(stopped.id)) {
      stopped = { id: crypto.randomUUID(), urls: [], contents };
      held.set(host, stopped);
      add({ id: stopped.id, name: '', path: '', url: '', host, state: 'blocked', count: 0,
        received: 0, total: 0, speed: 0, time: Date.now() });
    }
    if (stopped.urls.length < 100) stopped.urls.push(url);
    const entry = find(stopped.id);
    entry.count++;
    publish(entry);
  }

  session.on('will-download', (event, item, contents) => {
    const firstUrl = item.getURLChain()[0] || item.getURL();
    const replaces = retries.get(firstUrl);
    retries.delete(firstUrl);

    let host = '';
    for (const url of [contents && !contents.isDestroyed() && contents.getURL(), item.getURL()]) {
      try { host = host || new URL(url).hostname; } catch (e) {}
    }
    if (replaces === undefined && isFlooding(host, item)) {
      event.preventDefault();
      hold(host, firstUrl, contents);
      return;
    }

    const folder = app.getPath('downloads');
    const name = safeName(item.getFilename());
    let target = '';
    if (ask) {
      item.setSaveDialogOptions({ defaultPath: path.join(folder, name) });
    } else {
      try { fs.mkdirSync(folder, { recursive: true }); } catch (e) {}
      target = freePath(folder, name);
      item.setSavePath(target);
    }

    const entry = {
      id: crypto.randomUUID(), name: target ? path.basename(target) : name, path: target, host,
      // Only web addresses can be downloaded again; data: ones would also bloat the list
      url: isWebUrl(firstUrl) && firstUrl.length < 4096 ? firstUrl : '',
      state: 'progressing', paused: false, canResume: false,
      received: 0, total: item.getTotalBytes(), speed: 0, time: Date.now()
    };
    live.set(entry.id, item);
    if (replaces) drop([replaces]);
    add(entry);

    const read = () => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      entry.speed = item.getCurrentBytesPerSecond();
      entry.paused = item.isPaused();
      const saved = item.getSavePath();
      if (saved && saved !== entry.path) {
        entry.path = saved;
        entry.name = path.basename(saved);
      }
    };

    item.on('updated', (e, state) => {
      read();
      const before = entry.state;
      entry.state = state;
      entry.canResume = state === 'interrupted' && item.canResume();
      publish(entry, before !== state);
    });

    item.once('done', async (e, state) => {
      read();
      live.delete(entry.id);
      entry.paused = entry.canResume = false;
      entry.speed = 0;
      // The save box was closed without choosing a place
      if (state === 'cancelled' && !entry.path) return drop([entry.id]);
      if (state === 'completed') {
        await markFromInternet(entry);
        entry.total = entry.received;
      }
      entry.state = state === 'interrupted' ? 'failed' : state;
      save();
      publish(entry, true);
    });
  });

  // ----- What the pane can ask for. It only ever names an entry, never a file path -----
  const exists = (entry) => fs.promises.access(entry.path).then(() => true, () => false);

  async function finishedFile(entry) {
    if (entry.state !== 'completed') return false;
    entry.missing = !(await exists(entry));
    if (entry.missing) publish(entry, true);
    return !entry.missing;
  }

  const actions = {
    pause: (entry, item) => { if (item) { item.pause(); entry.paused = true; entry.speed = 0; publish(entry, true); } },
    resume: (entry, item) => {
      if (!item || !(item.isPaused() || item.canResume())) return;
      item.resume();
      entry.paused = entry.canResume = false;
      entry.state = 'progressing';
      publish(entry, true);
    },
    cancel: (entry, item) => { if (item) item.cancel(); },
    copy: (entry) => { if (entry.url) clipboard.writeText(entry.url); },
    remove: (entry, item) => { if (!item) drop([entry.id]); },
    retry: (entry, item) => {
      if (item || !isWebUrl(entry.url)) return;
      // A finished file keeps its place in the list; a failed one is replaced
      retries.set(entry.url, entry.state === 'completed' && !entry.missing ? '' : entry.id);
      session.downloadURL(entry.url);
    },
    allow: (entry) => {
      const stopped = held.get(entry.host);
      if (entry.state !== 'blocked' || !stopped) return;
      trusted.add(entry.host);
      held.delete(entry.host);
      drop([entry.id]);
      const { contents, urls } = stopped;
      const from = contents && !contents.isDestroyed() ? contents : session;
      urls.forEach(url => {
        retries.set(url, '');   // already agreed to, so not counted again
        from.downloadURL(url);
      });
    },
    show: async (entry) => {
      if (!(await finishedFile(entry))) return 'That file has been moved or deleted.';
      shell.showItemInFolder(entry.path);
    },
    open: async (entry) => {
      if (!(await finishedFile(entry))) return 'That file has been moved or deleted.';
      if (RISKY.test(entry.path)) {
        const { response } = await dialog.showMessageBox(getWindow(), {
          type: 'warning', buttons: ['Open', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
          title: 'Open this file?',
          message: `"${entry.name}" can run programs on your PC.`,
          detail: `It came from ${entry.host || 'an unknown site'}. Only open it if you trust that site.`
        });
        if (response !== 0) return;
      }
      return (await shell.openPath(entry.path)) || undefined;
    },
    trash: async (entry) => {
      if (!(await finishedFile(entry))) return 'That file has been moved or deleted.';
      await shell.trashItem(entry.path);
      entry.missing = true;
      save();
      publish(entry, true);
    }
  };

  handle('downloads-list', async () => {
    // Files may have been moved or deleted outside the app
    await Promise.all(entries.filter(e => e.state === 'completed')
      .map(async e => { e.missing = !(await exists(e)); }));
    return { ask, items: entries };
  });

  handle('downloads-action', async (event, id, action) => {
    const entry = find(id);
    if (!entry || !Object.prototype.hasOwnProperty.call(actions, action)) return;
    try {
      return await actions[action](entry, live.get(id));
    } catch (e) {
      return e.message;
    }
  });

  handle('downloads-clear', () => drop(entries.filter(e => !live.has(e.id)).map(e => e.id)));
  handle('downloads-folder', () => shell.openPath(app.getPath('downloads')));
  handle('downloads-ask', (event, on) => { ask = !!on; save(); });

  return {
    activeCount: () => active().length,
    cancelAll: () => { for (const item of [...live.values()]) item.cancel(); }
  };
};
