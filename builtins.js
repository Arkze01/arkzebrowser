// The Ad Picker and Volume buttons and their dropdowns (uses the same popup box as extensions)
function addBuiltinButtons(stripEl, winId, webviewEl) {
  const make = (tag, style, text) => {
    const el = document.createElement(tag);
    if (style) el.style.cssText = style;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const buttonStyle = 'background:#313244;color:#cdd6f4;border:1px solid #45475a;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px;';
  const tabId = (view) => { try { return view.getWebContentsId(); } catch (e) { return null; } };

  async function adPanel(panel) {
    const id = tabId(webviewEl);
    const data = id && await window.extAPI.getHidden(id);
    panel.replaceChildren();
    if (!data || !data.host) {
      panel.append(make('p', '', 'Open a website in this window first.'));
      return;
    }
    const pick = make('button', buttonStyle, '🎯 Pick something to block');
    pick.onclick = () => { closeExtPopup(); window.extAPI.pickElement(id); };
    panel.append(make('strong', '', data.host), pick,
      make('p', 'color:#a6adc8;', 'Hover over an ad and click it. Press Esc to cancel.'));
    data.hidden.forEach(selector => {
      const row = make('div', 'display:flex;gap:8px;align-items:center;');
      const undo = make('button', buttonStyle, 'Unblock');
      undo.onclick = async (e) => {
        e.stopPropagation();
        await window.extAPI.unhide(id, selector);
        adPanel(panel);
      };
      const name = make('span', 'flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;', selector);
      name.title = selector;
      row.append(name, undo);
      panel.append(row);
    });
  }

  async function volumePanel(panel) {
    for (const [otherId, win] of openWindows.entries()) {
      const id = win.webview && tabId(win.webview);
      if (!id) continue;
      const current = await window.extAPI.getVolume(id);
      let host = win.url;
      try { host = new URL(win.url).hostname.replace(/^www\./, ''); } catch (e) {}
      const row = make('div', 'display:flex;flex-direction:column;gap:4px;');
      const label = make('span', '', '');
      const show = (v) => { label.textContent = `${otherId === winId ? '▶ ' : ''}${host}: ${v}%`; };
      const slider = make('input', 'width:100%;');
      slider.type = 'range';
      slider.min = 0;
      slider.max = 600;
      slider.value = current;
      slider.oninput = () => { show(slider.value); window.extAPI.setVolume(id, Number(slider.value)); };
      show(current);
      row.append(label, slider);
      panel.append(row);
    }
  }

  [['adpicker', 'Ad Blocker', '🛡', adPanel], ['volume', 'Volume', '🔊', volumePanel]].forEach(([key, title, icon, render]) => {
    const popupKey = `${winId}:${key}`;
    const btn = make('button', '', icon);
    btn.className = 'pinned-ext-btn';
    btn.title = title;
    if (activePopupKey === popupKey) btn.classList.add('active');
    btn.onclick = async (e) => {
      e.stopPropagation();
      const wasOpen = activePopupKey === popupKey;
      closeExtPopup();
      if (wasOpen) return;
      activePopupKey = popupKey;
      extPopupTitle.textContent = title;
      const panel = make('div', 'flex:1;min-width:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:10px;font-size:12px;color:#cdd6f4;');
      panel.onclick = (ev) => ev.stopPropagation();
      extPopupBody.appendChild(panel);
      positionPopupUnderButton(btn);
      extPopupContainer.style.display = 'flex';
      btn.classList.add('active');
      await render(panel);
    };
    stripEl.appendChild(btn);
  });
}
