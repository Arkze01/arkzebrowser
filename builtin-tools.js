// Main-process side of the built-in Ad Picker and Volume tools
const fs = require('fs');
const path = require('path');

// Runs inside a web page: click an element, get back a CSS selector for it
const PICKER = `new Promise((resolve) => {
  if (window.__stopPick) window.__stopPick();
  const layer = (css) => {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;z-index:2147483647;margin:0;padding:0;border:0;box-sizing:border-box;' + css;
    document.documentElement.appendChild(el);
    return el;
  };
  const shield = layer('left:0;top:0;width:100vw;height:100vh;cursor:crosshair;background:transparent;');
  const box = layer('pointer-events:none;background:rgba(243,139,168,.35);outline:2px solid #f38ba8;');
  const under = (e) => {
    shield.style.pointerEvents = 'none';
    const el = document.elementFromPoint(e.clientX, e.clientY);
    shield.style.pointerEvents = 'auto';
    return el && el !== document.body && el !== document.documentElement ? el : null;
  };
  const selectorFor = (el) => {
    const parts = [];
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.id && !/\\d{3,}/.test(el.id)) { parts.unshift('#' + CSS.escape(el.id)); break; }
      let part = el.localName;
      part = CSS.escape(part) + [...el.classList].slice(0, 3).map(c => '.' + CSS.escape(c)).join('');
      const same = el.parentElement ? [...el.parentElement.children].filter(c => c.localName === el.localName) : [];
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(el) + 1) + ')';
      parts.unshift(part);
      el = el.parentElement;
    }
    return parts.join(' > ');
  };
  const finish = (value) => {
    shield.remove(); box.remove();
    document.removeEventListener('keydown', onKey, true);
    window.__stopPick = null;
    resolve(value);
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
  shield.addEventListener('mousemove', (e) => {
    const el = under(e);
    const r = el && el.getBoundingClientRect();
    box.style.display = r ? 'block' : 'none';
    if (r) Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  });
  shield.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    const el = under(e);
    finish(el ? selectorFor(el) : null);
  });
  document.addEventListener('keydown', onKey, true);
  window.__stopPick = () => finish(null);
})`;

// Runs inside each frame of a page: 0 to 600 percent, like Volume Master
const volumeScript = (percent) => `(() => {
  window.__volume = ${percent / 100};
  const apply = (media) => {
    const gain = window.__volume;
    const src = media.currentSrc || '';
    // Audio from another site can only be turned down; boosting it would silence it
    const safe = src.startsWith('blob:') || src.startsWith(location.origin + '/') || media.crossOrigin !== null;
    if (!media.__gain && safe && gain !== 1) {
      try {
        const ctx = window.__audio || (window.__audio = new AudioContext());
        const node = ctx.createGain();
        ctx.createMediaElementSource(media).connect(node);
        node.connect(ctx.destination);
        media.__gain = node;
      } catch (e) {}
    }
    if (media.__gain) {
      media.__gain.gain.value = gain;
      window.__audio.resume();
    } else if (gain < 1 || media.__lowered) {
      media.volume = Math.min(gain, 1);
      media.__lowered = gain < 1;
    }
  };
  const applyAll = () => document.querySelectorAll('video, audio').forEach(apply);
  if (!window.__volumeHooked) {
    window.__volumeHooked = true;
    document.addEventListener('play', (e) => { if (e.target instanceof HTMLMediaElement) apply(e.target); }, true);
    setInterval(applyAll, 1000);
  }
  applyAll();
})()`;

module.exports = function setupBuiltinTools({ handle, app, webContents, siteTabs }) {
  const rulesPath = path.join(app.getPath('userData'), 'hidden-elements.json');
  const volumes = new Map();   // tab id -> percent
  const cssKeys = new Map();   // tab id -> inserted stylesheet

  let rules = {};
  try { rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8')); } catch (e) {}
  const save = () => fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2));

  const tab = (id) => (siteTabs.has(id) ? webContents.fromId(id) : null);
  const hostOf = (wc) => {
    try {
      const url = new URL(wc.getURL());
      return /^https?:$/.test(url.protocol) ? url.hostname : null;
    } catch (e) { return null; }
  };
  const listFor = (host) =>
    (host && Object.prototype.hasOwnProperty.call(rules, host) ? rules[host] : []);

  async function hide(wc) {
    const old = cssKeys.get(wc.id);
    cssKeys.delete(wc.id);
    if (old) await wc.removeInsertedCSS(old).catch(() => {});
    // One rule each, so a single broken selector cannot disable the others
    const css = listFor(hostOf(wc)).map(s => `${s}{display:none!important}`).join('\n');
    if (css) cssKeys.set(wc.id, await wc.insertCSS(css));
  }

  function applyVolume(wc) {
    if (!volumes.has(wc.id) || wc.isDestroyed()) return;
    const script = volumeScript(volumes.get(wc.id));
    for (const frame of wc.mainFrame.framesInSubtree) {
      frame.executeJavaScript(script, true).catch(() => {});
    }
  }

  const info = (wc) => ({ host: hostOf(wc), hidden: listFor(hostOf(wc)) });

  handle('tools-hidden', (event, id) => {
    const wc = tab(id);
    return wc ? info(wc) : null;
  });

  handle('tools-pick', async (event, id) => {
    const wc = tab(id);
    const host = wc && hostOf(wc);
    if (!host) return;
    wc.focus();
    const selector = await wc.executeJavaScriptInIsolatedWorld(999, [{ code: PICKER }], true).catch(() => null);
    // The page is untrusted: never accept anything that could add extra CSS rules
    if (typeof selector !== 'string' || !selector || selector.length > 1000 || /[{}<\n]/.test(selector)) return;
    if (hostOf(wc) !== host) return;
    rules[host] = [...new Set([...listFor(host), selector])];
    save();
    await hide(wc);
  });

  handle('tools-unhide', async (event, id, selector) => {
    const wc = tab(id);
    const host = wc && hostOf(wc);
    if (!host) return null;
    rules[host] = listFor(host).filter(s => s !== selector);
    save();
    await hide(wc);
    return info(wc);
  });

  handle('tools-get-volume', (event, id) => (volumes.has(id) ? volumes.get(id) : 100));

  handle('tools-set-volume', (event, id, percent) => {
    const wc = tab(id);
    if (!wc) return;
    volumes.set(id, Math.min(600, Math.max(0, Math.round(Number(percent)) || 0)));
    applyVolume(wc);
  });

  return {
    watch(wc) {
      const id = wc.id;
      wc.on('dom-ready', () => { cssKeys.delete(id); hide(wc).catch(() => {}); });
      wc.on('did-frame-finish-load', () => applyVolume(wc));
      wc.on('media-started-playing', () => applyVolume(wc));
      wc.once('destroyed', () => { volumes.delete(id); cssKeys.delete(id); });
    }
  };
};
