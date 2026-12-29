const { app, BrowserWindow, session, ipcMain, dialog, webContents, Menu, shell, clipboard } = require('electron');
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { promisify } = require('util');
const { Worker } = require('worker_threads');
const { execFile, spawn } = require('child_process');
const execFileAsync = promisify(execFile);

const MAX_CACHE_BYTES = 350 * 1024 * 1024;
app.commandLine.appendSwitch('disk-cache-size', String(MAX_CACHE_BYTES));

// The installed app keeps each person's data in their own Windows profile, so reinstalling keeps it
// Carry sites and logins over from the app's old name
if (app.isPackaged) {
  const oldData = path.join(app.getPath('appData'), 'Multi-Site Workspace');
  const newData = path.join(app.getPath('appData'), 'ArkzeBrowser');
  try {
    if (fs.existsSync(oldData) && !fs.existsSync(newData)) fs.renameSync(oldData, newData);
  } catch (e) {
    console.error('Could not move old data:', e.message);
  }
}
app.setPath('userData', app.isPackaged
  ? path.join(app.getPath('appData'), 'ArkzeBrowser')
  : path.join(__dirname, 'app-data'));

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.exit(0);
}
const userExtDir = path.join(app.getPath('userData'), 'installed-extensions');
const faviconCacheDir = path.join(app.getPath('userData'), 'favicon-cache');
const configPath = path.join(app.getPath('userData'), 'extensions-config.json');

if (!fs.existsSync(userExtDir)) fs.mkdirSync(userExtDir, { recursive: true });
if (!fs.existsSync(faviconCacheDir)) fs.mkdirSync(faviconCacheDir, { recursive: true });

function getWorkspaceSession() {
  return session.fromPartition('persist:workspace');
}

function getSessionExtensions(ses) {
  return ses.extensions || ses;
}

function readConfig() {
  try {
    if (fs.existsSync(configPath)) {
      // Extension folders are found relative to this copy of the app, even after moving it
      return JSON.parse(fs.readFileSync(configPath, 'utf8'))
        .map(item => ({ ...item, path: path.join(userExtDir, path.win32.basename(item.path)) }));
    }
  } catch (e) {}
  return [];
}

let extensionsStatus = null;   // reading every extension's files is slow, so keep the answer until something changes

function writeConfig(list) {
  extensionsStatus = null;
  fs.writeFileSync(configPath, JSON.stringify(list, null, 2));
}
// Measured in the background, so every window keeps working meanwhile
async function getFolderSizeBytes(dirPath) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(entries.map((entry) => {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) return getFolderSizeBytes(fullPath);
    return entry.isFile() ? fs.promises.stat(fullPath).then(s => s.size, () => 0) : 0;
  }));
  return sizes.reduce((sum, size) => sum + size, 0);
}

async function computeWorkspaceStorageStats(wsSession) {
  const partitionDir = path.join(app.getPath('userData'), 'Partitions', 'workspace');
  const httpCacheBytes = await wsSession.getCacheSize();
  const codeCacheBytes = await getFolderSizeBytes(path.join(partitionDir, 'Code Cache'));
  const cacheStorageBytes = await getFolderSizeBytes(path.join(partitionDir, 'Service Worker', 'CacheStorage'));
  const shaderCacheBytes = await getFolderSizeBytes(path.join(partitionDir, 'GPUCache'));

  const cacheBytes = httpCacheBytes + codeCacheBytes + cacheStorageBytes + shaderCacheBytes;
  const totalPartitionBytes = await getFolderSizeBytes(partitionDir);
  const dataBytes = Math.max(0, totalPartitionBytes - cacheBytes);

  return {
    cacheBytes,
    dataBytes,
    totalBytes: totalPartitionBytes,
    storagePath: partitionDir
  };
}
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function resolveLocalizedMessage(extPath, rawText) {
  if (!rawText || !rawText.startsWith('__MSG_') || !rawText.endsWith('__')) {
    return rawText || '';
  }
  const msgKey = rawText.slice(6, -2);
  const locales = ['en', 'en_US', 'en_GB'];
  for (const loc of locales) {
    const msgFile = path.join(extPath, '_locales', loc, 'messages.json');
    if (fs.existsSync(msgFile)) {
      try {
        const messages = JSON.parse(fs.readFileSync(msgFile, 'utf8'));
        const entry = messages[msgKey] || Object.entries(messages).find(([k]) => k.toLowerCase() === msgKey.toLowerCase())?.[1];
        if (entry && entry.message) return entry.message;
      } catch {}
    }
  }
  return rawText;
}

function resolveExtensionIcon(extPath, manifest) {
  const icons = manifest.icons || (manifest.action && manifest.action.default_icon) || {};
  let iconRel = '';
  if (typeof icons === 'string') {
    iconRel = icons;
  } else {
    const sizes = Object.keys(icons).map(Number).sort((a, b) => b - a);
    if (sizes.length > 0) iconRel = icons[sizes[0]];
  }
  if (!iconRel) return null;

  const fullIconPath = path.join(extPath, iconRel);
  if (isInside(extPath, fullIconPath) && fs.existsSync(fullIconPath)) {
    const ext = path.extname(fullIconPath).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml' : 'image/png';
    const b64 = fs.readFileSync(fullIconPath).toString('base64');
    return `data:${mime};base64,${b64}`;
  }
  return null;
}

function compareVersions(v1, v2) {
  const a = v1.split('.').map(Number);
  const b = v2.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const num1 = a[i] || 0;
    const num2 = b[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}
function fetchBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!url.startsWith('https://')) {
      return reject(new Error('Blocked non-HTTPS URL'));
    }
    const headers = {
      'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
    };
    https.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, url).href;
        res.resume();
        if (redirects >= 5) return reject(new Error('Too many redirects'));
        return fetchBuffer(nextUrl, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 200 * 1024 * 1024) return res.destroy(new Error('Download too large'));
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function fetchAndCacheFavicon(siteUrl) {
  try {
    const host = new URL(siteUrl).hostname;
    const safeName = host.replace(/[^a-z0-9.-]/gi, '_') + '.png';
    const cachedFile = path.join(faviconCacheDir, safeName);

    const saved = await fs.promises.readFile(cachedFile).catch(() => null);
    if (saved) return `data:image/png;base64,${saved.toString('base64')}`;

    const googleHost = 'www.' + 'google.com';
    const iconUrl = new URL('/s2/favicons', 'https://' + googleHost);
    iconUrl.searchParams.set('domain', host);
    iconUrl.searchParams.set('sz', '128');

    const imgBuf = await fetchBuffer(iconUrl.toString());
    if (imgBuf && imgBuf.length > 100) {
      await fs.promises.writeFile(cachedFile, imgBuf);
      return `data:image/png;base64,${imgBuf.toString('base64')}`;
    }
  } catch (e) {}
  return null;
}
function deriveExtensionId(pubKeyDer) {
  const hash = crypto.createHash('sha256').update(pubKeyDer).digest('hex').slice(0, 32);
  return [...hash].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

// Minimal protobuf reader for the CRX3 header (only length-delimited fields matter)
function readProtoFields(buf) {
  let pos = 0;
  const varint = () => {
    let result = 0, mult = 1, byte;
    do {
      if (pos >= buf.length) throw new Error('Corrupt CRX header');
      byte = buf[pos++];
      result += (byte & 0x7f) * mult;
      mult *= 128;
    } while (byte & 0x80);
    return result;
  };
  const fields = [];
  while (pos < buf.length) {
    const tag = varint();
    if (tag % 8 !== 2) throw new Error('Corrupt CRX header');
    const len = varint();
    if (pos + len > buf.length) throw new Error('Corrupt CRX header');
    fields.push({ num: Math.floor(tag / 8), data: buf.subarray(pos, pos + len) });
    pos += len;
  }
  return fields;
}

function verifyCrx3(crxBuffer, expectedId) {
  if (crxBuffer.length < 12 || crxBuffer.toString('utf8', 0, 4) !== 'Cr24') {
    throw new Error('Invalid CRX file header');
  }
  if (crxBuffer.readUInt32LE(4) !== 3) {
    throw new Error('Only CRX3 packages are supported');
  }
  const headerLen = crxBuffer.readUInt32LE(8);
  const fields = readProtoFields(crxBuffer.subarray(12, 12 + headerLen));
  const zipBuffer = crxBuffer.subarray(12 + headerLen);

  const signedData = fields.find(f => f.num === 10000)?.data;
  if (!signedData) throw new Error('CRX is not signed');
  const crxId = readProtoFields(signedData).find(f => f.num === 1)?.data;
  const idFromHeader = crxId && [...crxId.toString('hex')].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');
  if (idFromHeader !== expectedId) throw new Error('CRX is for a different extension');

  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32LE(signedData.length);
  const message = Buffer.concat([Buffer.from('CRX3 SignedData\x00'), lenBytes, signedData, zipBuffer]);

  // 2 = RSA proofs, 3 = ECDSA proofs. One must come from the extension's own key and verify.
  const verified = fields.filter(f => f.num === 2 || f.num === 3).some(proof => {
    const parts = readProtoFields(proof.data);
    const publicKey = parts.find(p => p.num === 1)?.data;
    const signature = parts.find(p => p.num === 2)?.data;
    if (!publicKey || !signature || deriveExtensionId(publicKey) !== expectedId) return false;
    return crypto.verify('sha256', message, { key: publicKey, format: 'der', type: 'spki' }, signature);
  });
  if (!verified) throw new Error('CRX signature verification failed');
  return zipBuffer;
}

async function unpackVerifiedCrx(crxBuffer, expectedId, destDir) {
  const zipBuffer = verifyCrx3(crxBuffer, expectedId);
  const tempZip = path.join(app.getPath('temp'), `ext_${crypto.randomUUID()}.zip`);
  fs.writeFileSync(tempZip, zipBuffer);

  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  fs.mkdirSync(destDir, { recursive: true });

  // Paths go in as environment variables so they can never be run as PowerShell code
  await execFileAsync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath $env:CRX_ZIP -DestinationPath $env:CRX_DEST -Force'
  ], { env: { ...process.env, CRX_ZIP: tempZip, CRX_DEST: destDir } });
  fs.unlinkSync(tempZip);

  if (!fs.existsSync(path.join(destDir, 'manifest.json'))) {
    throw new Error('Unpacked archive is missing manifest.json');
  }
}
async function downloadAndUnpackById(extId) {
  const host = 'clients2' + '.google.com';
  const updateUrl = new URL('/service/update2/crx', 'https://' + host);
  updateUrl.searchParams.set('response', 'redirect');
  updateUrl.searchParams.set('acceptformat', 'crx2,crx3');
  updateUrl.searchParams.set('prodversion', process.versions.chrome);
  updateUrl.searchParams.set('x', `id=${extId}&installsource=ondemand&uc`);

  const crxData = await fetchBuffer(updateUrl.toString());
  const stagingDir = path.join(userExtDir, `${extId}_staging`);
  await unpackVerifiedCrx(crxData, extId, stagingDir);
  return stagingDir;
}

// On/off switches for the built-in tools, shown on the Extensions page
const builtinPath = path.join(app.getPath('userData'), 'builtin-settings.json');
const builtinOn = { adpicker: true, volume: true, autoplay: true, padlock: true, expand: true, ytRemove: false };
try { Object.assign(builtinOn, JSON.parse(fs.readFileSync(builtinPath, 'utf8'))); } catch (e) {}
let adBlocker = null;
let adSession = null;

function applyAdBlockSetting() {
  if (!adBlocker) return;
  const active = adBlocker.isBlockingEnabled(adSession);
  if (builtinOn.adpicker && !active) adBlocker.enableBlockingInSession(adSession);
  if (!builtinOn.adpicker && active) adBlocker.disableBlockingInSession(adSession);
  console.log(builtinOn.adpicker ? '[adblock] on' : '[adblock] off');
}

// The general blocker always leaves YouTube alone, because it can break the player and buttons there.
// YouTube ads are handled by popup-preload.js and builtin-tools.js instead
function isYouTube(url) {
  try {
    return /(^|\.)youtube\.com$/.test(new URL(url).hostname);
  } catch (e) {
    return false;
  }
}

// Pages where you sign in. The ad blocker steps aside on these so it cannot break them.
function isSignInPage(url) {
  let page;
  try { page = new URL(url); } catch (e) { return false; }
  if (!/^https?:$/.test(page.protocol)) return false;
  if (/^(accounts|account|login|signin|auth|sso|appleid|idmsa)\./i.test(page.hostname)) return true;
  // The front page of X is its sign-in screen (once signed in it moves to /home)
  if (/^(www\.)?(x|twitter)\.com$/i.test(page.hostname) && (page.pathname === '/' || page.pathname.startsWith('/i/flow/'))) return true;
  return /\/(log[-_]?in|log[-_]?on|sign[-_]?in|sign[-_]?up|oauth2?|authorize|auth|sso)([\/._]|$)/i.test(page.pathname);
}

function skipYouTube(blocker) {
  const { onBeforeRequest, onHeadersReceived, onInjectCosmeticFilters } = blocker;
  const skip = isYouTube;
  const fromYouTube = (details) => skip(details.url) || skip(details.referrer) ||
    skip(details.webContents?.getURL()) ||
    isSignInPage(details.url) || isSignInPage(details.webContents?.getURL());
  blocker.onBeforeRequest = (details, callback) =>
    (fromYouTube(details) ? callback({}) : onBeforeRequest(details, callback));
  blocker.onHeadersReceived = (details, callback) =>
    (fromYouTube(details) ? callback({}) : onHeadersReceived(details, callback));
  blocker.onInjectCosmeticFilters = (event, url, msg) =>
    (skip(url) || skip(event.sender.getURL()) || isSignInPage(event.sender.getURL()) ? undefined : onInjectCosmeticFilters(event, url, msg));
}

// Built-in ad and tracker blocking (Electron can't run blocker extensions' built-in lists)
function startAdBlocker(ses) {
  const { ElectronBlocker } = require('@ghostery/adblocker-electron');
  const cacheFile = path.join(app.getPath('userData'), 'adblock-engine.bin');

  const use = (blocker) => {
    if (adBlocker && adBlocker.isBlockingEnabled(adSession)) adBlocker.disableBlockingInSession(adSession);
    skipYouTube(blocker);
    adBlocker = blocker;
    adSession = ses;
    applyAdBlockSetting();
  };
  const useSaved = () => use(ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(cacheFile))));

  // The saved lists go to work at once, before any website can open
  let fresh = false;
  try {
    useSaved();
    fresh = Date.now() - fs.statSync(cacheFile).mtimeMs <= 3 * 24 * 60 * 60 * 1000;
  } catch (e) {}
  if (fresh) return;

  // Refresh the filter lists every few days, on another thread. Until then, or offline, the saved ones carry on
  const worker = new Worker(path.join(__dirname, 'adblock-worker.js'), { workerData: { file: cacheFile } });
  worker.once('message', () => {
    try { useSaved(); } catch (e) { console.error('[adblock] could not use the new lists:', e.message); }
  });
  worker.once('error', (e) => console.error('[adblock] could not refresh the lists:', e.message));
}

async function syncLoadedExtensions() {
  const saved = readConfig();
  const wsSession = getWorkspaceSession();
  const extApi = getSessionExtensions(wsSession);
  const currentlyLoaded = extApi.getAllExtensions();

  // All at once, so one slow extension does not hold up the rest
  await Promise.all(saved.map(async (item) => {
    const existing = currentlyLoaded.find(ext => ext.path === item.path);
    if (item.enabled && !existing) {
      try {
        const loaded = await extApi.loadExtension(item.path, { allowFileAccess: false });
        item.id = loaded.id;
        if (loaded.manifest.manifest_version === 3 && loaded.manifest.background?.service_worker) {
          wsSession.serviceWorkers.startWorkerForScope(loaded.url)
            .catch(e => console.error('Background worker failed:', loaded.name, e.message));
        }
      } catch (e) {
        console.error('Could not load extension:', item.path, e.message);
      }
    } else if (!item.enabled && existing) {
      extApi.removeExtension(existing.id);
    }
  }));
  writeConfig(saved);
}
function getExtensionsStatus() {
  if (extensionsStatus) return extensionsStatus;
  const saved = readConfig();
  const wsSession = getWorkspaceSession();
  const extApi = getSessionExtensions(wsSession);
  const loaded = extApi.getAllExtensions();

  extensionsStatus = saved.map(item => {
    const active = loaded.find(ext => ext.path === item.path);
    let manifest = {};
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(item.path, 'manifest.json'), 'utf8'));
    } catch {}

    const rawName = (active && active.name) || manifest.name || path.basename(item.path);
    const rawDesc = manifest.description || 'Chrome Web Store Extension';
    const popupRel = (manifest.action && manifest.action.default_popup) || (manifest.browser_action && manifest.browser_action.default_popup) || null;
    const extId = (active && active.id) || item.id || '';

    return {
      id: extId,
      path: item.path,
      enabled: item.enabled,
      name: resolveLocalizedMessage(item.path, rawName),
      version: manifest.version || '1.0',
      description: resolveLocalizedMessage(item.path, rawDesc),
      iconUrl: resolveExtensionIcon(item.path, manifest),
      popupUrl: (extId && popupRel) ? `chrome-extension://${extId}/${popupRel.replace(/^\//, '')}` : null
    };
  });
  return extensionsStatus;
}

async function installFromStore(urlOrId) {
  const match = String(urlOrId).match(/([a-p]{32})/);
  if (!match) {
    throw new Error('Could not find a valid 32-character Chrome Extension ID in that link.');
  }
  const extId = match[1];
  const stagingDir = await downloadAndUnpackById(extId);
  const targetDir = path.join(userExtDir, extId);
  const wsSession = getWorkspaceSession();
  const extApi = getSessionExtensions(wsSession);

  const active = extApi.getAllExtensions().find(ext => ext.id === extId);
  if (active) {
    extApi.removeExtension(active.id);
  }
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.renameSync(stagingDir, targetDir);

  const saved = readConfig().filter(e => e.id !== extId);
  saved.push({ id: extId, path: targetDir, enabled: true });
  writeConfig(saved);

  await syncLoadedExtensions();
  return getExtensionsStatus();
}
async function updateAllExtensions() {
  const saved = readConfig();
  const wsSession = getWorkspaceSession();
  const extApi = getSessionExtensions(wsSession);
  let updatedCount = 0;

  for (const item of saved) {
    if (!item.id || !/^[a-p]{32}$/.test(item.id)) continue;
    let manifest = {};
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(item.path, 'manifest.json'), 'utf8'));
    } catch { continue; }

    const currentVersion = manifest.version || '0.0.0';
    try {
      const stagingDir = await downloadAndUnpackById(item.id);
      const targetDir = path.join(userExtDir, item.id);
      const newManifest = JSON.parse(fs.readFileSync(path.join(stagingDir, 'manifest.json'), 'utf8'));

      if (compareVersions(newManifest.version || '0.0.0', currentVersion) > 0) {
        const active = extApi.getAllExtensions().find(ext => ext.path === item.path);
        if (active) {
          extApi.removeExtension(active.id);
        }
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, targetDir);
        item.path = targetDir;
        updatedCount++;
      } else {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch (e) {
      console.error(`Update check skipped for ${item.id}:`, e.message);
    }
  }

  writeConfig(saved);
  await syncLoadedExtensions();
  return { extensions: getExtensionsStatus(), updatedCount };
}
app.whenReady().then(async () => {
  const wsSession = getWorkspaceSession();
  ElectronChromeExtensions.handleCRXProtocol(wsSession);
  const extApi = getSessionExtensions(wsSession);

  let win = null;
  let activeWebviewId = null;
  let expectedPopupId = null;   // extension whose dropdown is about to open
  let attaching = null;         // details of the webview currently attaching
  const popups = new Set();     // open extension dropdowns
  const siteTabs = new Set();   // real website windows only, never dropdowns
  const pendingTabs = [];       // chrome.tabs.create requests waiting for a window

  const isWebUrl = (url) => /^https?:\/\//i.test(url);
  const isAllowedUrl = (url) => isWebUrl(url) || url.startsWith('chrome-extension://');

  const extensions = new ElectronChromeExtensions({
    session: wsSession,
    createTab: (details) => new Promise((resolve, reject) => {
      const url = details.url || 'https://www.google.com/';
      if (!win || !isAllowedUrl(url)) return reject(new Error('Cannot open this URL'));
      const request = { url: new URL(url).href, resolve };
      pendingTabs.push(request);
      setTimeout(() => {
        const i = pendingTabs.indexOf(request);
        if (i !== -1) {
          pendingTabs.splice(i, 1);
          reject(new Error('Window did not open'));
        }
      }, 5000);
      win.webContents.send('open-tab', request.url);
    }),
    removeTab: (tab) => {
      if (win && !win.isDestroyed()) win.webContents.send('close-tab', tab.id);
    }
  });

  wsSession.registerPreloadScript({
    id: 'popup-site-tab',
    type: 'frame',
    filePath: path.join(__dirname, 'popup-preload.js')
  });
  console.log('[ext] dropdown fix loaded');

  // Only an open dropdown may ask which website it was opened on
  ipcMain.handle('popup-site-tab', (event) => {
    if (!popups.has(event.sender.id)) return null;
    const wc = activeWebviewId ? webContents.fromId(activeWebviewId) : null;
    console.log('[ext] dropdown asked for the page:', wc ? wc.getURL() : 'no page selected');
    if (!wc) return null;
    return {
      id: wc.id, windowId: win.id, index: 0, groupId: -1,
      active: true, highlighted: true, selected: true, pinned: false, incognito: false,
      url: wc.getURL(), title: wc.getTitle(), status: wc.isLoading() ? 'loading' : 'complete'
    };
  });

  // X can refuse sign-ins from Electron apps, so X alone is given the standard Chrome name
  const chromeAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    `(KHTML, like Gecko) Chrome/${String(process.versions.chrome).split('.')[0]}.0.0.0 Safari/537.36`;
  const isX = (url) => /^https:\/\/([a-z0-9-]+\.)*(x|twitter)\.com([/:?#]|$)/i.test(url);

  wsSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*'] },
    (details, callback) => {
      callback({ requestHeaders: { ...details.requestHeaders, 'User-Agent': chromeAgent } });
    });

  // The same choice for what page scripts see, switched as each window moves between sites
  app.on('web-contents-created', (event, contents) => {
    contents.on('did-start-navigation', (e, url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace && contents.session === wsSession) {
        contents.setUserAgent(isX(url) ? chromeAgent : app.userAgentFallback);
      }
    });
  });

  // The right-click menu, laid out like Chrome's. Sites with their own menu keep it
  function addContextMenu(contents, getOwner) {
    contents.on('context-menu', (event, params) => {
      const can = params.editFlags;
      const item = (label, keys, enabled, click) =>
        ({ label, accelerator: keys, registerAccelerator: false, enabled, click: () => { if (!contents.isDestroyed()) click(); } });
      const groups = [];

      if (params.linkURL) {
        const link = [{ label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) }];
        if (isWebUrl(params.linkURL)) {
          link.unshift({
            label: 'Open link in new window',
            click: () => { if (win && !win.isDestroyed()) win.webContents.send('open-tab', params.linkURL); }
          });
        }
        groups.push(link);
      }
      if (params.mediaType === 'image' && params.hasImageContents) {
        groups.push([item('Copy image', undefined, true, () => contents.copyImageAt(params.x, params.y))]);
      }
      if (params.isEditable) {
        groups.push([
          item('Undo', 'CmdOrCtrl+Z', can.canUndo, () => contents.undo()),
          item('Redo', 'CmdOrCtrl+Shift+Z', can.canRedo, () => contents.redo())
        ], [
          item('Cut', 'CmdOrCtrl+X', can.canCut, () => contents.cut()),
          item('Copy', 'CmdOrCtrl+C', can.canCopy, () => contents.copy()),
          item('Paste', 'CmdOrCtrl+V', can.canPaste, () => contents.paste()),
          item('Paste as plain text', 'CmdOrCtrl+Shift+V', can.canPaste, () => contents.pasteAndMatchStyle()),
          item('Select all', 'CmdOrCtrl+A', can.canSelectAll, () => contents.selectAll())
        ]);
      } else if (params.selectionText.trim()) {
        groups.push([item('Copy', 'CmdOrCtrl+C', can.canCopy, () => contents.copy())]);
      }

      const owner = getOwner();
      if (!groups.length || !owner || owner.isDestroyed()) return;
      const template = groups.flatMap((group, i) => (i ? [{ type: 'separator' }, ...group] : group));
      Menu.buildFromTemplate(template).popup({ window: owner });
    });
  }

  // Links and popups opened by websites or extensions
  function handleNewWindows(contents) {
    contents.setWindowOpenHandler(({ url, disposition }) => {
      // Sized popups (e.g. "Sign in with Google") need to stay real windows to work
      if (disposition === 'new-window' && (isWebUrl(url) || url === 'about:blank')) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            autoHideMenuBar: true,
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
          }
        };
      }
      if (isAllowedUrl(url) && win && !win.isDestroyed()) win.webContents.send('open-tab', url);
      return { action: 'deny' };
    });
    contents.on('did-create-window', (child) => {
      handleNewWindows(child.webContents);
      addContextMenu(child.webContents, () => child);
    });
  }

  function activate(contents) {
    if (!siteTabs.has(contents.id) || contents.isDestroyed()) return;
    activeWebviewId = contents.id;
    extensions.selectTab(contents);
  }

  await syncLoadedExtensions();

  wsSession.setPermissionRequestHandler((wc, permission, callback) => {
    const allowed = ['fullscreen', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });
  const blockedChecks = ['media', 'geolocation', 'geolocation-approximate', 'notifications', 'midiSysex', 'hid',
    'serial', 'usb', 'nfc', 'smart-card', 'idle-detection'];
  wsSession.setPermissionCheckHandler((wc, permission, origin) => {
    // Lets a page read the clipboard with no click. Your own pasting does not use it
    if (permission === 'deprecated-sync-clipboard-read') return String(origin).startsWith('chrome-extension://');
    return !blockedChecks.includes(permission);
  });

  // The app's own page is entirely local, so it never needs the internet
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => callback({ cancel: true }));

  // Only the app's own UI may talk to these handlers
  const fromUI = (event) =>
    !!win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    if (!fromUI(event)) throw new Error('Blocked IPC sender');
    return fn(event, ...args);
  });

  ipcMain.on('select-tab', (event, wcId) => {
    if (!fromUI(event)) return;
    const wc = webContents.fromId(wcId);
    if (wc) activate(wc);
  });

  const downloads = require('./downloads')({
    session: wsSession, handle, app, shell, dialog, getWindow: () => win
  });

  const tools = require('./builtin-tools')({ handle, app, webContents, siteTabs, builtinOn });

  // popup-preload.js asks this before a YouTube page starts
  ipcMain.on('youtube-remove-ads', (event) => {
    event.returnValue = builtinOn.adpicker && builtinOn.ytRemove;
  });

  handle('builtin-get', () => builtinOn);
  handle('builtin-set', (event, key, on) => {
    if (!['adpicker', 'volume', 'autoplay', 'padlock', 'expand', 'ytRemove'].includes(key)) return builtinOn;
    builtinOn[key] = !!on;
    fs.writeFileSync(builtinPath, JSON.stringify(builtinOn));
    if (key === 'volume') {
      tools.refreshVolume();
    } else if (key === 'autoplay') {
      tools.refreshAutoplay();
    } else if (key === 'ytRemove') {
      for (const id of siteTabs) {
        const wc = webContents.fromId(id);
        if (wc && isYouTube(wc.getURL())) wc.reload();
      }
    } else if (key === 'adpicker') {
      applyAdBlockSetting();
      // Reload website windows so the change takes full effect
      for (const id of siteTabs) webContents.fromId(id)?.reload();
    }
    return builtinOn;
  });

  handle('get-active-webview', () => activeWebviewId);
  handle('get-extensions', () => getExtensionsStatus());
  handle('update-all-extensions', async () => await updateAllExtensions());
  handle('get-favicon-data', async (event, siteUrl) => await fetchAndCacheFavicon(siteUrl));

  handle('get-app-versions', () => ({
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    node: process.versions.node
  }));
  handle('update-app-engine', async () => {
    // Updating restarts the app, which would lose them
    if (downloads.activeCount()) return 'Finish or cancel your downloads first';
    // The installed app fetches the newest Electron and Chromium itself
    if (app.isPackaged) {
      return require('./engine-update')({
        app,
        compareVersions,
        beforeQuit: () => getWorkspaceSession().cookies.flushStore().catch(() => {})
      });
    }
    const appDir = __dirname;
    const batFile = fs.readdirSync(appDir).find(f => f.toLowerCase().endsWith('.bat'));
    const relaunchLine = batFile
      ? `start "" "${path.join(appDir, batFile)}"`
      : `start "" /B cmd /c npx.cmd electron .`;

    const updaterBat = path.join(app.getPath('temp'), 'update_workspace_engine.bat');
    const batLines = [
      '@echo off',
      'title Updating Multi-Site Workspace Engine',
      'echo Waiting for app to close...',
      'timeout /t 2 /nobreak >nul',
      `cd /d "${appDir}"`,
      'echo Updating Electron and Chromium...',
      'call npm.cmd install --save-dev electron@latest',
      'call npm.cmd install electron-chrome-extensions@latest',
      'call node.exe node_modules\\electron\\install.js',
      'echo Relaunching app...',
      relaunchLine,
      'exit'
    ].join('\r\n');

    fs.writeFileSync(updaterBat, batLines, 'utf8');

    const child = spawn('cmd.exe', ['/c', updaterBat], {
      detached: true,
      windowsHide: false,
      stdio: 'ignore'
    });
    child.unref();

    try {
      await getWorkspaceSession().cookies.flushStore();
    } catch (e) {}
    setTimeout(() => app.exit(0), 1500).unref();
    app.quit();
    return true;
  });
  handle('get-storage-stats', async () => {
    return await computeWorkspaceStorageStats(wsSession);
  });

  handle('clear-storage-data', async (event, includeCookies) => {
    await wsSession.clearCache();
    await wsSession.clearCodeCaches({});
    await wsSession.clearStorageData({
      storages: ['cachestorage', 'shadercache']
    });

    if (includeCookies) {
      await wsSession.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'websql']
      });
    }

    await wsSession.cookies.flushStore();
    return await computeWorkspaceStorageStats(wsSession);
  });

  handle('get-extension-popup', (event, extId) => {
    const ext = getExtensionsStatus().find(e => e.id === extId);
    return ext ? ext.popupUrl : null;
  });

  handle('open-extension-for-tab', (event, extId, wcId) => {
    const wc = wcId ? webContents.fromId(wcId) : null;
    if (wc) activate(wc);
    const ext = getExtensionsStatus().find(e => e.id === extId);
    if (!ext || !ext.popupUrl) return null;
    expectedPopupId = ext.id;
    return ext.popupUrl;
  });
  handle('install-from-store', async (event, urlOrId) => {
    try {
      const extensionsList = await installFromStore(urlOrId);
      return { ok: true, extensions: extensionsList };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  handle('load-unpacked-extension', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select Unpacked Extension Folder (containing manifest.json)',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths.length) return getExtensionsStatus();

    const srcPath = result.filePaths[0];
    if (!fs.existsSync(path.join(srcPath, 'manifest.json'))) {
      dialog.showErrorBox('Invalid Extension', 'The selected folder does not contain a manifest.json file.');
      return getExtensionsStatus();
    }

    const tempLoaded = await extApi.loadExtension(srcPath, { allowFileAccess: false });
    const extId = tempLoaded.id;
    extApi.removeExtension(extId);

    const destPath = path.join(userExtDir, extId);
    fs.cpSync(srcPath, destPath, { recursive: true, force: true });

    const saved = readConfig().filter(e => e.id !== extId);
    saved.push({ id: extId, path: destPath, enabled: true });
    writeConfig(saved);

    await syncLoadedExtensions();
    return getExtensionsStatus();
  });
  handle('toggle-extension', async (event, extPath) => {
    const saved = readConfig();
    const target = saved.find(e => e.path === extPath);
    if (target) {
      target.enabled = !target.enabled;
      writeConfig(saved);
      await syncLoadedExtensions();
    }
    return getExtensionsStatus();
  });

  handle('remove-extension', async (event, extPath) => {
    const saved = readConfig();
    // Only ever delete folders that are actually installed extensions
    if (!saved.some(e => e.path === extPath)) return getExtensionsStatus();
    writeConfig(saved.filter(e => e.path !== extPath));
    const active = extApi.getAllExtensions().find(ext => ext.path === extPath);
    if (active) {
      extApi.removeExtension(active.id);
    }
    if (isInside(userExtDir, extPath) && fs.existsSync(extPath)) {
      fs.rmSync(extPath, { recursive: true, force: true });
    }
    return getExtensionsStatus();
  });

  win = new BrowserWindow({
    width: 1400,
    height: 900,
    autoHideMenuBar: true,
    backgroundColor: '#11111b',
    webPreferences: {
      webviewTag: true,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  addContextMenu(win.webContents, () => win);   // the address bars and other text boxes

  // Closing the app would stop unfinished downloads, so check first
  let closeConfirmed = false;
  let askingToClose = false;
  win.on('close', async (event) => {
    if (closeConfirmed || !downloads.activeCount()) return;
    event.preventDefault();
    if (askingToClose) return;
    askingToClose = true;
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Close anyway', 'Keep downloading'], defaultId: 1, cancelId: 1, noLink: true,
      title: 'Downloads in progress',
      message: 'Some downloads have not finished.',
      detail: 'Closing ArkzeBrowser now will cancel them.'
    });
    askingToClose = false;
    if (response !== 0) return;
    closeConfirmed = true;
    downloads.cancelAll();
    win.close();
  });

  // The UI page itself must never navigate away or open windows
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;

    if (!isAllowedUrl(params.src) || params.partition !== 'persist:workspace') {
      event.preventDefault();
      return;
    }

    const isPopup = !!expectedPopupId && params.src.startsWith(`chrome-extension://${expectedPopupId}/`);
    if (isPopup) expectedPopupId = null;

    let request = null;
    const i = isPopup ? -1 : pendingTabs.findIndex(p => p.url === new URL(params.src).href);
    if (i !== -1) request = pendingTabs.splice(i, 1)[0];
    attaching = { isPopup, request };
  });

  win.webContents.on('did-attach-webview', (event, contents) => {
    const { isPopup, request } = attaching || {};
    attaching = null;
    handleNewWindows(contents);
    addContextMenu(contents, () => win);
    if (isPopup) { // a dropdown is not a tab
      const popupId = contents.id;
      popups.add(popupId);
      contents.once('destroyed', () => popups.delete(popupId));
      contents.on('console-message', (details) => console.log('[ext] dropdown says:', details.message));
      return;
    }

    siteTabs.add(contents.id);
    extensions.addTab(contents, win);
    tools.watch(contents);
    contents.on('focus', () => activate(contents));
    const id = contents.id;
    contents.once('destroyed', () => {
      siteTabs.delete(id);
      if (activeWebviewId === id) activeWebviewId = null;
    });
    if (request) request.resolve([contents, win]);
  });

  // Tells the updater that this version started properly
  win.webContents.once('did-finish-load', () => {
    fs.writeFileSync(path.join(app.getPath('userData'), 'engine-ok'), '');
    // Loading the blocker's code is slow, so let the window appear first
    setTimeout(() => {
      try { startAdBlocker(wsSession); } catch (e) { console.error('[adblock] off:', e.message); }
    }, 50);
  });

  win.loadFile('index.html');
});

app.on('window-all-closed', async () => {
  try {
    await getWorkspaceSession().cookies.flushStore();
  } catch (e) {}

  setTimeout(() => {
    app.exit(0);
  }, 1500).unref();

  app.quit();
});
