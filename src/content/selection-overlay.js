// FullSS selection overlay (classic content script, NOT a module).
// Lets the user drag a rectangle; sends
//   { type: 'fullss:selection-done', rect: {x,y,width,height} }  (document coords, CSS px)
// or { type: 'fullss:selection-cancel' }.
// The overlay is removed and 2 animation frames pass before the message is sent.
(function () {
  'use strict';

  const HOST_ID = 'fullss-selection-overlay-host';
  const MSG_DONE = 'fullss:selection-done';
  const MSG_CANCEL = 'fullss:selection-cancel';
  const MIN_SIZE = 5;

  if (document.getElementById(HOST_ID) || window.__fullssSelectionActive) return;
  window.__fullssSelectionActive = true;

  // ---------- DOM ----------
  const host = document.createElement('div');
  host.id = HOST_ID;
  // Host styles inline + !important so page CSS cannot move/hide it.
  host.style.cssText = [
    'all: initial', 'position: fixed', 'inset: 0', 'left: 0', 'top: 0',
    'width: 100vw', 'height: 100vh', 'z-index: 2147483647', 'display: block',
    'margin: 0', 'padding: 0', 'border: 0', 'pointer-events: auto'
  ].map(d => d + ' !important').join(';');

  const shadow = host.attachShadow({ mode: 'closed' });
  const styleEl = document.createElement('style');
  styleEl.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .layer {
        position: fixed; inset: 0; cursor: crosshair;
        user-select: none; -webkit-user-select: none; touch-action: none;
        font: 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      }
      .dim { position: fixed; inset: 0; background: rgba(0,0,0,.45); pointer-events: none; }
      .box {
        position: fixed; display: none; pointer-events: none;
        outline: 1px solid rgba(255,255,255,.95);
        border: 1px dashed rgba(0,0,0,.6);
        box-shadow: 0 0 0 100000px rgba(0,0,0,.45);
      }
      .label {
        position: fixed; display: none; pointer-events: none; white-space: nowrap;
        padding: 3px 7px; border-radius: 4px;
        background: rgba(20,20,20,.85); color: #fff; font-size: 12px;
        font-variant-numeric: tabular-nums;
      }
      .hint {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        padding: 7px 14px; border-radius: 999px; pointer-events: none;
        background: rgba(20,20,20,.88); color: #fff; font-size: 13px;
        box-shadow: 0 2px 10px rgba(0,0,0,.3); white-space: nowrap;
      }
      .layer.dragging .hint { opacity: .25; }
    `;
  const mk = (cls, text) => {
    const d = document.createElement('div');
    d.className = cls;
    if (text) d.textContent = text;
    return d;
  };
  const layer = mk('layer');
  const dim = mk('dim');
  const box = mk('box');
  const label = mk('label');
  layer.append(dim, box, label, mk('hint', 'Alanı seçmek için sürükleyin • Esc: iptal'));
  shadow.append(styleEl, layer);

  (document.body || document.documentElement).appendChild(host);

  // ---------- state ----------
  let dragging = false;
  let start = null;      // document coords
  let lastClient = null; // last pointer client coords
  let pointerId = null;
  let finished = false;

  function currentRect() {
    if (!start || !lastClient) return null;
    const cx = lastClient.x + window.scrollX;
    const cy = lastClient.y + window.scrollY;
    const x0 = Math.max(0, Math.min(start.x, cx));
    const y0 = Math.max(0, Math.min(start.y, cy));
    const x1 = Math.max(start.x, cx);
    const y1 = Math.max(start.y, cy);
    return { x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) };
  }

  function render() {
    const r = currentRect();
    if (!dragging || !r) {
      box.style.display = 'none';
      label.style.display = 'none';
      dim.style.display = 'block';
      return;
    }
    dim.style.display = 'none';
    const left = r.x - window.scrollX;
    const top = r.y - window.scrollY;
    box.style.display = 'block';
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';

    label.textContent = `${r.width} × ${r.height}`;
    label.style.display = 'block';
    const lw = label.offsetWidth || 80;
    const lh = label.offsetHeight || 20;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    let lx = left + r.width - lw;
    let ly = top + r.height + 6;
    if (ly + lh > vh - 4) ly = top + r.height - lh - 6; // inside, bottom
    if (ly < 4) ly = 4;
    lx = Math.max(4, Math.min(lx, vw - lw - 4));
    label.style.left = lx + 'px';
    label.style.top = ly + 'px';
  }

  // ---------- events ----------
  function onPointerDown(e) {
    if (e.button !== 0 || finished) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    pointerId = e.pointerId;
    try { layer.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    start = { x: e.clientX + window.scrollX, y: e.clientY + window.scrollY };
    lastClient = { x: e.clientX, y: e.clientY };
    layer.classList.add('dragging');
    render();
  }

  function onPointerMove(e) {
    if (!dragging || e.pointerId !== pointerId) return;
    e.preventDefault();
    lastClient = { x: e.clientX, y: e.clientY };
    render();
  }

  function onPointerUp(e) {
    if (!dragging || e.pointerId !== pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    lastClient = { x: e.clientX, y: e.clientY };
    confirmOrReset();
  }

  function confirmOrReset() {
    const r = currentRect();
    if (r && r.width >= MIN_SIZE && r.height >= MIN_SIZE) {
      finish({ type: MSG_DONE, rect: r });
    } else {
      // too small – back to idle, let the user try again
      dragging = false;
      start = null;
      lastClient = null;
      try { if (pointerId != null) layer.releasePointerCapture(pointerId); } catch (_) { /* ignore */ }
      pointerId = null;
      layer.classList.remove('dragging');
      render();
    }
  }

  function onKeyDown(e) {
    if (finished) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      e.preventDefault();
      e.stopImmediatePropagation();
      finish({ type: MSG_CANCEL });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (dragging) confirmOrReset();
    }
  }

  function onScroll() {
    if (dragging) render(); // selection is anchored in document coords
  }

  function onContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  layer.addEventListener('pointerdown', onPointerDown);
  layer.addEventListener('pointermove', onPointerMove);
  layer.addEventListener('pointerup', onPointerUp);
  layer.addEventListener('pointercancel', onPointerUp);
  layer.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', render, true);

  // ---------- teardown ----------
  function nextFrame() {
    return new Promise(resolve => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try { requestAnimationFrame(fin); } catch (_) { /* ignore */ }
      setTimeout(fin, 100);
    });
  }

  async function finish(message) {
    if (finished) return;
    finished = true;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', render, true);
    try { if (pointerId != null) layer.releasePointerCapture(pointerId); } catch (_) { /* ignore */ }
    host.remove();
    await nextFrame();
    await nextFrame();
    window.__fullssSelectionActive = false;
    try {
      const p = chrome.runtime.sendMessage(message);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* extension reloaded / context invalidated */ }
  }

  render();
})();
