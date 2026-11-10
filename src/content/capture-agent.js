// FullSS capture agent (classic content script, NOT a module).
// Injected via chrome.scripting.executeScript({files:['src/content/capture-agent.js']}).
// Defines window.__fullss = { prepare, scrollTo, hideFixed, showFixed, restore }.
// Idempotent: re-injection keeps the existing instance (and its saved state).
(function () {
  'use strict';

  const VERSION = 1;
  if (window.__fullss && window.__fullss.__v === VERSION) return;

  const MAX_HEIGHT = 100000;
  const MAX_WIDTH = 100000;
  const STYLE_ID = 'fullss-capture-style';
  const SCROLLER_ATTR = 'data-fullss-scroller';
  const SELECTION_HOST_ID = 'fullss-selection-overlay-host';
  const SCAN_MAX_ELEMENTS = 25000; // cap DOM walk work for huge pages
  const SCAN_MAX_MS = 150;

  // ---- state (null when not prepared) ----
  let state = null;
  // Map<Element, {value, priority}> for elements hidden by hideFixed.
  let hidden = new Map();
  let fixedActive = false;

  // ---------- helpers ----------
  function nextFrame() {
    // rAF may be throttled/paused; never hang longer than ~100 ms per frame.
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try { requestAnimationFrame(finish); } catch (_) { /* ignore */ }
      setTimeout(finish, 100);
    });
  }
  async function twoFrames() { await nextFrame(); await nextFrame(); }

  function docScrollEl() {
    return document.scrollingElement || document.documentElement;
  }

  // Element whose clientWidth/Height equals the layout viewport minus scrollbars.
  function viewportEl() {
    return document.compatMode === 'CSS1Compat' || !document.body
      ? document.documentElement
      : document.body;
  }

  function windowViewport() {
    const v = viewportEl();
    const w = (v && v.clientWidth) || window.innerWidth;
    const h = (v && v.clientHeight) || window.innerHeight;
    return { width: Math.min(w, window.innerWidth) || w, height: Math.min(h, window.innerHeight) || h };
  }

  function saveInline(el, prop) {
    return { value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) };
  }
  function restoreInline(el, prop, saved) {
    try {
      if (!saved || saved.value === '') el.style.removeProperty(prop);
      else el.style.setProperty(prop, saved.value, saved.priority);
    } catch (_) { /* element may be gone */ }
  }

  function isScrollableOverflow(v) {
    return v === 'auto' || v === 'scroll' || v === 'overlay';
  }

  function visibleArea(rect, vp) {
    const w = Math.min(rect.right, vp.width) - Math.max(rect.left, 0);
    const h = Math.min(rect.bottom, vp.height) - Math.max(rect.top, 0);
    return w > 0 && h > 0 ? w * h : 0;
  }

  // Largest visible element with overflow-y auto|scroll and real scrollable content.
  function findElementScroller() {
    const vp = windowViewport();
    let best = null;
    let bestArea = 0;
    const root = document.body || document.documentElement;
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = 0;
    const t0 = performance.now();
    for (let el = walker.currentNode; el; el = walker.nextNode()) {
      if (++n > SCAN_MAX_ELEMENTS || (n % 500 === 0 && performance.now() - t0 > SCAN_MAX_MS * 2)) break;
      if (el.scrollHeight <= el.clientHeight + 1 || el.clientHeight < 50) continue;
      if (el === document.body || el === document.documentElement) continue;
      if (el.id === SELECTION_HOST_ID) continue;
      const cs = getComputedStyle(el);
      if (!isScrollableOverflow(cs.overflowY)) continue;
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const area = visibleArea(el.getBoundingClientRect(), vp);
      if (area > bestArea) { bestArea = area; best = el; }
    }
    // Ignore tiny scrollers (dropdowns, code blocks) – require ~15% of the viewport.
    if (best && bestArea < vp.width * vp.height * 0.15) return null;
    return best;
  }

  // Visible content box of the element scroller in viewport coords (CSS px).
  function elementClip(el) {
    const r = el.getBoundingClientRect();
    const vp = windowViewport();
    const left = r.left + el.clientLeft;
    const top = r.top + el.clientTop;
    const x0 = Math.max(left, 0);
    const y0 = Math.max(top, 0);
    const x1 = Math.min(left + el.clientWidth, vp.width);
    const y1 = Math.min(top + el.clientHeight, vp.height);
    return {
      x: x0, y: y0,
      width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0),
      // how much of the scroller's content box is cut off at its top/left by the viewport
      offX: x0 - left, offY: y0 - top
    };
  }

  function injectStyle(hideScrollbars) {
    removeStyle();
    const css = [
      `html, body, [${SCROLLER_ATTR}] { scroll-behavior: auto !important; }`
    ];
    if (hideScrollbars) {
      css.push(
        `html, body, [${SCROLLER_ATTR}] { scrollbar-width: none !important; }`,
        `html::-webkit-scrollbar, body::-webkit-scrollbar, [${SCROLLER_ATTR}]::-webkit-scrollbar {` +
        ` display: none !important; width: 0 !important; height: 0 !important; }`
      );
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css.join('\n');
    (document.head || document.documentElement).appendChild(style);
  }
  function removeStyle() {
    const s = document.getElementById(STYLE_ID);
    if (s) s.remove();
  }

  function currentScroll() {
    if (!state || state.scroller === 'window') return { x: window.scrollX, y: window.scrollY };
    const el = state.el;
    return { x: el.scrollLeft, y: el.scrollTop };
  }

  function rawScrollTo(x, y) {
    if (!state || state.scroller === 'window') {
      try { window.scrollTo({ left: x, top: y, behavior: 'instant' }); }
      catch (_) { window.scrollTo(x, y); }
    } else {
      const el = state.el;
      try { el.scrollTo({ left: x, top: y, behavior: 'instant' }); }
      catch (_) { el.scrollLeft = x; el.scrollTop = y; }
    }
  }

  // ---------- fixed / sticky hiding ----------
  function scanAndHideFixed() {
    const skip = new Set();
    if (state && state.el) {
      // never hide the scroller or its ancestors (SPA shells are often position:fixed)
      for (let p = state.el; p; p = p.parentElement || (p.getRootNode && p.getRootNode().host) || null) skip.add(p);
    }
    const t0 = performance.now();
    let count = 0;
    const stack = [document.documentElement];
    while (stack.length) {
      const root = stack.pop();
      if (!root) continue;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el; el = walker.nextNode()) {
        if (++count > SCAN_MAX_ELEMENTS) return;
        if (count % 500 === 0 && performance.now() - t0 > SCAN_MAX_MS) return;
        if (el.shadowRoot) stack.push(el.shadowRoot);
        if (skip.has(el) || hidden.has(el) || el.id === SELECTION_HOST_ID) continue;
        if (el === document.documentElement || el === document.body) continue;
        const pos = getComputedStyle(el).position;
        if (pos !== 'fixed' && pos !== 'sticky') continue;
        hidden.set(el, saveInline(el, 'visibility'));
        el.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  }

  function hideFixed() {
    fixedActive = true;
    scanAndHideFixed();
    return hidden.size;
  }

  function showFixed() {
    fixedActive = false;
    for (const [el, saved] of hidden) restoreInline(el, 'visibility', saved);
    hidden = new Map();
    return true;
  }

  // ---------- API ----------
  async function prepare(opts) {
    const hideScrollbars = !!(opts && opts.hideScrollbars);
    if (state) restore(); // leftover from an aborted capture

    const html = document.documentElement;
    const body = document.body;
    const orig = { x: window.scrollX, y: window.scrollY };

    // Document wins when it really scrolls; if it only overflows a little (e.g. a stray
    // 100vw/margin), prefer a big inner scroller (SPA layouts like Gmail/Notion).
    let el = null;
    const docRange = docScrollEl().scrollHeight - windowViewport().height;
    if (docRange <= 1) el = findElementScroller();
    else if (docRange < 50) {
      const cand = findElementScroller();
      if (cand && cand.scrollHeight - cand.clientHeight > docRange * 4) el = cand;
    }

    state = {
      scroller: el ? 'element' : 'window',
      el,
      origWindow: orig,
      origEl: el ? { x: el.scrollLeft, y: el.scrollTop } : null,
      offX: 0, offY: 0,
      inline: []
    };

    // Disable smooth scrolling inline too (inline !important would beat our stylesheet).
    const smoothTargets = [html, body, el].filter(Boolean);
    for (const t of smoothTargets) {
      state.inline.push({ el: t, prop: 'scroll-behavior', saved: saveInline(t, 'scroll-behavior') });
      t.style.setProperty('scroll-behavior', 'auto', 'important');
    }
    if (el) el.setAttribute(SCROLLER_ATTR, '');
    injectStyle(hideScrollbars);

    await twoFrames(); // let the scrollbar removal re-layout

    let info;
    if (!el) {
      const vp = windowViewport();
      const se = docScrollEl();
      info = {
        scroller: 'window',
        scrollWidth: Math.max(vp.width, Math.min(se.scrollWidth, MAX_WIDTH)),
        scrollHeight: Math.max(vp.height, Math.min(se.scrollHeight, MAX_HEIGHT)),
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        clipRect: { x: 0, y: 0, width: vp.width, height: vp.height },
        scrollX: window.scrollX,
        scrollY: window.scrollY
      };
    } else {
      const c = elementClip(el);
      state.offX = c.offX;
      state.offY = c.offY;
      info = {
        scroller: 'element',
        scrollWidth: Math.max(c.width, Math.min(el.scrollWidth, MAX_WIDTH)),
        scrollHeight: Math.max(c.height, Math.min(el.scrollHeight, MAX_HEIGHT)),
        viewportWidth: c.width,
        viewportHeight: c.height,
        clipRect: { x: c.x, y: c.y, width: c.width, height: c.height },
        // logical offsets = content coordinate shown at clipRect's top-left
        scrollX: el.scrollLeft + c.offX,
        scrollY: el.scrollTop + c.offY
      };
    }
    info.dpr = window.devicePixelRatio || 1;
    info.title = document.title || '';
    info.url = location.href;
    return info;
  }

  async function scrollTo(arg) {
    const x = Math.max(0, Number(arg && arg.x) || 0);
    const y = Math.max(0, Number(arg && arg.y) || 0);
    const offX = state ? state.offX : 0;
    const offY = state ? state.offY : 0;
    rawScrollTo(Math.max(0, x - offX), Math.max(0, y - offY));
    if (fixedActive) {
      // elements that only become fixed/sticky after scrolling (shrinking headers etc.)
      await nextFrame();
      scanAndHideFixed();
    }
    await twoFrames();
    const cur = currentScroll();
    return { x: cur.x + offX, y: cur.y + offY };
  }

  function restore() {
    showFixed();
    removeStyle();
    if (!state) return true;
    const s = state;
    state = null;
    try {
      if (s.el) {
        s.el.removeAttribute(SCROLLER_ATTR);
        try { s.el.scrollTo({ left: s.origEl.x, top: s.origEl.y, behavior: 'instant' }); }
        catch (_) { s.el.scrollLeft = s.origEl.x; s.el.scrollTop = s.origEl.y; }
      }
      try { window.scrollTo({ left: s.origWindow.x, top: s.origWindow.y, behavior: 'instant' }); }
      catch (_) { window.scrollTo(s.origWindow.x, s.origWindow.y); }
    } finally {
      // restore inline scroll-behavior after scrolling back so it is not animated
      for (const i of s.inline) restoreInline(i.el, i.prop, i.saved);
    }
    return true;
  }

  window.__fullss = Object.freeze({
    __v: VERSION,
    prepare,
    scrollTo,
    hideFixed,
    showFixed,
    restore
  });
})();
