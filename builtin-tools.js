// Main-process side of the built-in Ad Picker, Volume and Autoplay tools
const fs = require('fs');
const path = require('path');
const { webFrameMain } = require('electron');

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

// Runs inside each frame of a page: videos only start after you click or press a key on that page.
// "fresh" means the page has just loaded, so anything already playing started by itself
const autoplayScript = (block, fresh) => `(() => {
  const state = window.__autoplay;
  if (state) { state.block = ${block}; if (${block} && !${fresh}) state.keepPlaying(); return; }
  if (!${block}) return;
  const now = window.__autoplay = { block: true };
  // Moving to another video is a new page, so the click that took you there does not count
  const page = () => location.pathname + (/(^|\\.)youtube\\.com$/.test(location.hostname)
    ? '?v=' + new URLSearchParams(location.search).get('v') : location.search);
  let clicked = { time: -Infinity, page: '' };
  const started = new WeakMap();   // video -> the page you started it on, so it can carry on after an advert
  const note = (e) => { if (e.isTrusted) clicked = { time: performance.now(), page: page() }; };
  for (const type of ['pointerdown', 'pointerup', 'keydown']) window.addEventListener(type, note, true);
  const allowed = (media) => {
    if (!now.block || !(media instanceof HTMLVideoElement)) return true;
    if (media.srcObject instanceof MediaStream) return true;   // video calls
    if (started.get(media) === page()) return true;
    if (clicked.page !== page() || performance.now() - clicked.time > 5000) return false;
    started.set(media, page());
    return true;
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    return allowed(this) ? play.apply(this, arguments)
      : Promise.reject(new DOMException('Autoplay is turned off', 'NotAllowedError'));
  };
  document.addEventListener('play', (e) => { if (!allowed(e.target)) e.target.pause(); }, true);
  const playing = () => [...document.querySelectorAll('video')].filter(v => !v.paused);
  now.keepPlaying = () => playing().forEach(v => started.set(v, page()));
  if (${fresh}) playing().forEach(v => { if (!allowed(v)) v.pause(); });
  else now.keepPlaying();
})()`;

// Runs on YouTube: ads play inside the video player, so skip them when they appear
const YOUTUBE_SKIPPER = `(() => {
  if (window.__adSkipper) return;
  window.__adSkipper = true;
  let before = null;   // your sound and speed settings, saved while an ad plays
  setInterval(() => {
    const player = document.querySelector('.html5-video-player');
    const video = player && player.querySelector('video');
    if (!video) return;
    if (player.classList.contains('ad-showing')) {
      if (!before) before = { muted: video.muted, rate: video.playbackRate };
      video.muted = true;
      video.playbackRate = 16;
      if (Number.isFinite(video.duration) && video.currentTime < video.duration - 0.2) {
        video.currentTime = video.duration - 0.1;
      }
      const skip = player.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
      if (skip) skip.click();
    } else if (before) {
      video.muted = before.muted;
      video.playbackRate = before.rate;
      before = null;
    }
  }, 250);
})()`;

module.exports = function setupBuiltinTools({ handle, app, webContents, siteTabs, builtinOn }) {
  const rulesPath = path.join(app.getPath('userData'), 'hidden-elements.json');
  const volumePath = path.join(app.getPath('userData'), 'site-volumes.json');
  const cssKeys = new Map();   // tab id -> inserted stylesheet

  let rules = {};
  try { rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8')); } catch (e) {}
  const save = () => fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2));

  let volumes = {};   // site -> percent, remembered between restarts
  try { volumes = JSON.parse(fs.readFileSync(volumePath, 'utf8')); } catch (e) {}

  const autoplayPath = path.join(app.getPath('userData'), 'autoplay-settings.json');
  let autoplayAllowed = true;
  try { autoplayAllowed = JSON.parse(fs.readFileSync(autoplayPath, 'utf8')).all !== false; } catch (e) {}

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
    const selectors = builtinOn.adpicker ? [...listFor(hostOf(wc))] : [];
    // Banner and feed ads on YouTube
    if (builtinOn.adpicker && /(^|\.)youtube\.com$/.test(hostOf(wc) || '')) {
      selectors.push('#masthead-ad', 'ytd-ad-slot-renderer', 'ytd-rich-item-renderer:has(ytd-ad-slot-renderer)');
    }
    const css = selectors.map(s => `${s}{display:none!important}`).join('\n');
    if (css) cssKeys.set(wc.id, await wc.insertCSS(css));
  }

  function applyVolume(wc, frames) {
    if (!builtinOn.volume || wc.isDestroyed()) return;
    const host = hostOf(wc);
    if (!host || !Object.prototype.hasOwnProperty.call(volumes, host)) return;
    const script = volumeScript(Number(volumes[host]));
    for (const frame of frames || wc.mainFrame.framesInSubtree) {
      frame.executeJavaScript(script, true).catch(() => {});
    }
  }

  const autoplayBlocked = (wc) => builtinOn.autoplay && !autoplayAllowed && !!hostOf(wc);

  // A page or embedded player has just opened
  function guardFrame(wc, processId, routingId) {
    if (wc.isDestroyed() || !autoplayBlocked(wc)) return;
    const frame = webFrameMain.fromId(processId, routingId);
    if (frame) frame.executeJavaScript(autoplayScript(true, true)).catch(() => {});
  }

  // The setting changed: update open pages without stopping what you are watching
  function refreshAutoplay() {
    for (const id of siteTabs) {
      const wc = tab(id);
      if (!wc) continue;
      const script = autoplayScript(autoplayBlocked(wc), false);
      for (const frame of wc.mainFrame.framesInSubtree) frame.executeJavaScript(script).catch(() => {});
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

  const volumeFor = (host) =>
    (host && Object.prototype.hasOwnProperty.call(volumes, host) ? Number(volumes[host]) : 100);

  handle('tools-get-volume', (event, id) => {
    const wc = tab(id);
    return wc ? volumeFor(hostOf(wc)) : 100;
  });

  handle('tools-set-volume', (event, id, percent) => {
    const wc = tab(id);
    const host = wc && hostOf(wc);
    if (!host) return;
    volumes[host] = Math.min(600, Math.max(0, Math.round(Number(percent)) || 0));
    fs.writeFileSync(volumePath, JSON.stringify(volumes, null, 2));
    // Every window on the same site follows the new setting
    for (const otherId of siteTabs) {
      const other = tab(otherId);
      if (other && hostOf(other) === host) applyVolume(other);
    }
  });

  handle('tools-get-autoplay', () => autoplayAllowed);

  handle('tools-set-autoplay', (event, allowed) => {
    autoplayAllowed = !!allowed;
    fs.writeFileSync(autoplayPath, JSON.stringify({ all: autoplayAllowed }));
    refreshAutoplay();
  });

  return {
    refreshAutoplay,
    // Turning the tool off puts every window back to 100%; turning it on restores saved levels
    refreshVolume() {
      for (const id of siteTabs) {
        const wc = tab(id);
        if (!wc) continue;
        if (builtinOn.volume) applyVolume(wc);
        else for (const frame of wc.mainFrame.framesInSubtree) {
          frame.executeJavaScript(volumeScript(100), true).catch(() => {});
        }
      }
    },
    watch(wc) {
      const id = wc.id;
      wc.on('dom-ready', () => {
        cssKeys.delete(id);
        hide(wc).catch(() => {});
        if (builtinOn.adpicker && /(^|\.)youtube\.com$/.test(hostOf(wc) || '')) wc.executeJavaScript(YOUTUBE_SKIPPER).catch(() => {});
      });
      wc.on('did-frame-navigate', (e, url, code, text, isMain, processId, routingId) => guardFrame(wc, processId, routingId));
      // Again once loaded, for embedded frames that were filled in without navigating
      wc.on('did-frame-finish-load', (e, isMain, processId, routingId) => guardFrame(wc, processId, routingId));
      // Only the frame that loaded: pages full of adverts and embeds can have dozens
      wc.on('did-frame-finish-load', (e, isMain, processId, routingId) => {
        const frame = webFrameMain.fromId(processId, routingId);
        if (frame) applyVolume(wc, [frame]);
      });
      wc.on('media-started-playing', () => applyVolume(wc));
      wc.once('destroyed', () => { cssKeys.delete(id); });
    }
  };
};
