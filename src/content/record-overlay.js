// FullSS recording overlay (classic content script, NOT a module).
// Injected into the recorded tab (tab mode) by src/background/recorder.js.
//
// Receives  { type: 'fullss:rec-state', state: RecState, settings?: {clickRings, cursorHighlight} }
// Sends     { type: 'fullss:rec-pause' | 'fullss:rec-resume' | 'fullss:rec-stop' |
//                   'fullss:rec-cancel' | 'fullss:rec-countdown-done' }
//
// Shows: 3-2-1 countdown, a draggable control bar and a full-viewport annotation canvas
// (pens, arrow, rectangle, highlighter, spotlight, click rings, cursor halo).
// Idempotent: a second injection keeps the existing instance. On status 'idle' everything is
// torn down, but the message listener stays installed so a later recording can re-initialise.
(function () {
  'use strict';

  if (window.__fullssRecOverlay) return;

  // ---------- constants (duplicated from src/shared/constants.js) ----------
  const MSG_STATE = 'fullss:rec-state';
  const MSG_PAUSE = 'fullss:rec-pause';
  const MSG_RESUME = 'fullss:rec-resume';
  const MSG_STOP = 'fullss:rec-stop';
  const MSG_CANCEL = 'fullss:rec-cancel';
  const MSG_COUNTDOWN_DONE = 'fullss:rec-countdown-done';

  const HOST_ID = 'fullss-record-overlay-host';
  const POS_KEY = 'fullss-rec-bar-pos';
  const PREFS_KEY = 'fullss-rec-prefs';
  const COUNTDOWN_STEP_MS = 900;      // 3 steps < SW fallback of 3.5 s
  const TEMP_FADE_MS = 2500;
  const RING_MS = 650;
  const MAX_SHAPES = 400;

  const TOOLS = [
    { id: 'cursor', label: 'İmleç', icon: 'cursor' },
    { id: 'pen', label: 'Kalem', icon: 'pen' },
    { id: 'temp', label: 'Geçici kalem', icon: 'temp' },
    { id: 'arrow', label: 'Ok', icon: 'arrow' },
    { id: 'rect', label: 'Dikdörtgen', icon: 'rect' },
    { id: 'hl', label: 'Vurgulayıcı', icon: 'hl' },
    { id: 'spot', label: 'Spot ışığı', icon: 'spot' }
  ];
  const DRAW_TOOLS = new Set(['pen', 'temp', 'arrow', 'rect', 'hl']);
  const COLORS = [
    { v: '#ef4444', n: 'Kırmızı' },
    { v: '#facc15', n: 'Sarı' },
    { v: '#22c55e', n: 'Yeşil' },
    { v: '#3b82f6', n: 'Mavi' },
    { v: '#ffffff', n: 'Beyaz' }
  ];

  // ---------- module-level state (survives instance teardown) ----------
  let inst = null;
  let lastSettings = null;
  const countdownSent = new Set();

  function send(type) {
    try {
      const p = chrome.runtime.sendMessage({ type });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* extension reloaded / context invalidated */ }
  }

  function ssGet(key) {
    try { const v = sessionStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (_) { return null; }
  }
  function ssSet(key, val) {
    try { sessionStorage.setItem(key, JSON.stringify(val)); } catch (_) { /* ignore */ }
  }

  // ---------- icons (inline SVG via createElementNS – Trusted Types safe) ----------
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    grip: [['circle', { cx: 9, cy: 6, r: 1.4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 15, cy: 6, r: 1.4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 9, cy: 12, r: 1.4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 15, cy: 12, r: 1.4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 9, cy: 18, r: 1.4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 15, cy: 18, r: 1.4, fill: 'currentColor', stroke: 'none' }]],
    pause: [['rect', { x: 6.5, y: 5, width: 3.5, height: 14, rx: 1, fill: 'currentColor', stroke: 'none' }],
      ['rect', { x: 14, y: 5, width: 3.5, height: 14, rx: 1, fill: 'currentColor', stroke: 'none' }]],
    play: [['path', { d: 'M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z', fill: 'currentColor', stroke: 'none' }]],
    stop: [['rect', { x: 6.5, y: 6.5, width: 11, height: 11, rx: 2, fill: 'currentColor', stroke: 'none' }]],
    trash: [['path', { d: 'M4 7h16' }], ['path', { d: 'M10 11v6M14 11v6' }],
      ['path', { d: 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12' }], ['path', { d: 'M9 7V4h6v3' }]],
    cursor: [['path', { d: 'M5 3.5l13 6.2-5.6 1.9-2.1 5.7z', 'stroke-linejoin': 'round' }], ['path', { d: 'M12.6 11.8l5 5' }]],
    pen: [['path', { d: 'M4 20l1-4.5L15.5 5a2.1 2.1 0 0 1 3 3L8 18.5z', 'stroke-linejoin': 'round' }], ['path', { d: 'M13.5 7l3 3' }]],
    temp: [['path', { d: 'M9 15.5l1-3.8 8.3-8.3a1.9 1.9 0 0 1 2.7 2.7l-8.3 8.3z', 'stroke-linejoin': 'round' }],
      ['path', { d: 'M3 21h2.2M7.4 21h2.2M11.8 21h2.2', 'stroke-width': 2.2 }]],
    arrow: [['path', { d: 'M5 19L19 5' }], ['path', { d: 'M10 5h9v9', 'stroke-linejoin': 'round' }]],
    rect: [['rect', { x: 3.5, y: 6, width: 17, height: 12, rx: 2 }]],
    hl: [['path', { d: 'M14.5 4.5l5 5-7.5 7.5-5-5z', 'stroke-linejoin': 'round' }], ['path', { d: 'M7 12l-2 5 2 2 5-2' }],
      ['path', { d: 'M3 21h9', 'stroke-width': 2.6, opacity: 0.6 }]],
    spot: [['circle', { cx: 12, cy: 12, r: 4, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 12, cy: 12, r: 8.5, 'stroke-dasharray': '2.5 3' }]],
    rings: [['circle', { cx: 12, cy: 12, r: 2.5, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 12, cy: 12, r: 6 }], ['circle', { cx: 12, cy: 12, r: 9.5, opacity: 0.5 }]],
    halo: [['circle', { cx: 10, cy: 10, r: 7, fill: 'currentColor', stroke: 'none', opacity: 0.35 }],
      ['path', { d: 'M10 10l9.5 4.2-4 1.3-1.4 4z', 'stroke-linejoin': 'round', fill: 'currentColor' }]],
    clear: [['path', { d: 'M5 15.5L14.5 6a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L11 19.5H8z', 'stroke-linejoin': 'round' }],
      ['path', { d: 'M9.5 11l5 5' }], ['path', { d: 'M13 19.5h7' }]],
    minimize: [['path', { d: 'M6 12h12' }]],
    check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]]
  };
  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of ICONS[name]) {
      const n = document.createElementNS(SVG_NS, tag);
      for (const k in attrs) n.setAttribute(k, String(attrs[k]));
      svg.appendChild(n);
    }
    return svg;
  }

  function el(tag, cls, text) {
    const d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      position: fixed; inset: 0; pointer-events: none;
      font: 500 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #f4f4f5; -webkit-font-smoothing: antialiased;
    }
    canvas {
      position: fixed; left: 0; top: 0; width: 100vw; height: 100vh;
      pointer-events: none; touch-action: none; display: block;
    }
    canvas.drawing { pointer-events: auto; cursor: crosshair; }

    /* ---- countdown ---- */
    .cd {
      position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
      flex-direction: column; gap: 18px; pointer-events: auto;
      background: radial-gradient(circle at center, rgba(0,0,0,.35), rgba(0,0,0,.55));
    }
    .cd.show { display: flex; }
    .cd-circle {
      position: relative; width: 200px; height: 200px; border-radius: 50%;
      display: grid; place-items: center;
      background: rgba(24,24,27,.82); box-shadow: 0 20px 60px rgba(0,0,0,.45), 0 0 0 1px rgba(255,255,255,.08);
      backdrop-filter: blur(6px);
    }
    .cd-ring { position: absolute; inset: 0; width: 200px; height: 200px; transform: rotate(-90deg); }
    .cd-ring circle { fill: none; stroke-width: 6; }
    .cd-ring .track { stroke: rgba(255,255,255,.1); }
    .cd-ring .prog { stroke: #ef4444; stroke-linecap: round; stroke-dasharray: 578; stroke-dashoffset: 578; }
    .cd-ring .prog.run { animation: cd-prog ${COUNTDOWN_STEP_MS}ms linear forwards; }
    .cd-num {
      font: 700 108px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #fff;
      font-variant-numeric: tabular-nums; text-shadow: 0 4px 20px rgba(0,0,0,.4);
      animation: cd-pop ${COUNTDOWN_STEP_MS}ms cubic-bezier(.2,.8,.2,1) forwards;
    }
    .cd-label {
      padding: 7px 14px; border-radius: 999px; background: rgba(24,24,27,.82); color: #e4e4e7;
      font-size: 14px; box-shadow: 0 4px 16px rgba(0,0,0,.3);
    }
    @keyframes cd-pop {
      0% { transform: scale(1.7); opacity: 0; }
      22% { transform: scale(1); opacity: 1; }
      78% { transform: scale(.96); opacity: 1; }
      100% { transform: scale(.55); opacity: 0; }
    }
    @keyframes cd-prog { from { stroke-dashoffset: 578; } to { stroke-dashoffset: 0; } }

    /* ---- control bar ---- */
    .bar {
      position: fixed; left: 16px; top: 16px; display: none; align-items: center; gap: 2px;
      flex-wrap: wrap; max-width: calc(100vw - 16px);
      padding: 5px; border-radius: 22px; pointer-events: auto;
      background: rgba(24,24,27,.95); color: #f4f4f5;
      box-shadow: 0 8px 28px rgba(0,0,0,.38), 0 0 0 1px rgba(255,255,255,.09);
      user-select: none; -webkit-user-select: none; touch-action: none;
    }
    .bar.show { display: flex; }
    .grip {
      width: 18px; height: 32px; display: grid; place-items: center; cursor: grab;
      color: rgba(255,255,255,.45); border-radius: 8px;
    }
    .grip:hover { color: rgba(255,255,255,.8); }
    .grip svg { width: 16px; height: 16px; }
    .bar.dragging, .bar.dragging .grip { cursor: grabbing; }
    .rec {
      display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 10px 0 6px;
      font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: .2px;
      white-space: nowrap;
    }
    .dot {
      width: 10px; height: 10px; border-radius: 50%; background: #ef4444; flex: none;
      box-shadow: 0 0 0 0 rgba(239,68,68,.6); animation: pulse 1.5s ease-out infinite;
    }
    .bar.paused .dot { background: #f59e0b; animation: none; box-shadow: none; }
    .bar.paused .time { animation: blink 1s steps(1) infinite; }
    .bar.saving .dot { background: #a1a1aa; animation: none; box-shadow: none; }
    @keyframes pulse {
      0% { box-shadow: 0 0 0 0 rgba(239,68,68,.65); }
      70% { box-shadow: 0 0 0 7px rgba(239,68,68,0); }
      100% { box-shadow: 0 0 0 0 rgba(239,68,68,0); }
    }
    @keyframes blink { 0% { opacity: 1; } 50% { opacity: .25; } }
    .btn {
      appearance: none; -webkit-appearance: none; margin: 0; padding: 0; border: 0; outline: 0;
      width: 32px; height: 32px; flex: none; display: inline-grid; place-items: center;
      border-radius: 50%; background: transparent; color: inherit; cursor: pointer; position: relative;
      font: inherit; transition: background-color .12s, color .12s;
    }
    .btn svg { width: 18px; height: 18px; pointer-events: none; }
    .btn:hover { background: rgba(255,255,255,.11); }
    .btn:focus-visible { box-shadow: 0 0 0 2px #60a5fa; }
    .btn:disabled { opacity: .35; cursor: default; background: transparent; }
    .btn.stop { background: #ef4444; color: #fff; }
    .btn.stop:hover { background: #dc2626; }
    .btn.stop:disabled { background: #ef4444; }
    .btn.tool.active { background: #3b82f6; color: #fff; }
    .btn.toggle.on { color: #facc15; background: rgba(250,204,21,.16); }
    .btn.sw span {
      width: 16px; height: 16px; border-radius: 50%; display: block;
      box-shadow: inset 0 0 0 1px rgba(0,0,0,.25);
    }
    .btn.sw.active span { box-shadow: 0 0 0 2px rgba(24,24,27,1), 0 0 0 4px #fff; }
    .sep { width: 1px; height: 22px; background: rgba(255,255,255,.14); margin: 0 4px; flex: none; }
    .confirm { display: none; align-items: center; gap: 6px; padding: 0 4px 0 6px; white-space: nowrap; }
    .confirm .q { font-size: 13px; font-weight: 600; margin-right: 2px; }
    .tbtn {
      appearance: none; border: 0; margin: 0; height: 28px; padding: 0 12px; border-radius: 999px;
      font: 600 12px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; cursor: pointer;
      background: rgba(255,255,255,.12); color: #fff;
    }
    .tbtn:hover { background: rgba(255,255,255,.2); }
    .tbtn.danger { background: #ef4444; }
    .tbtn.danger:hover { background: #dc2626; }
    .bar.confirming .x { display: none; }
    .bar.confirming .confirm { display: flex; }
    .bar.min .x, .bar.min .confirm, .bar.min .grip { display: none; }
    .bar.min .rec { cursor: pointer; padding: 0 12px 0 8px; }
    .bar.min .rec:hover { opacity: .85; }

    /* tooltips */
    [data-tip]:hover::after {
      content: attr(data-tip); position: absolute; left: 50%; bottom: calc(100% + 9px);
      transform: translateX(-50%); white-space: nowrap; pointer-events: none; z-index: 2;
      padding: 5px 8px; border-radius: 6px; background: #09090b; color: #fafafa;
      font: 500 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 4px 14px rgba(0,0,0,.4), 0 0 0 1px rgba(255,255,255,.08);
    }
    .bar.tips-below [data-tip]:hover::after { bottom: auto; top: calc(100% + 9px); }
    .bar.dragging [data-tip]:hover::after, [data-tip]:disabled:hover::after { display: none; }
  `;

  // =====================================================================
  // Instance
  // =====================================================================
  function createInstance() {
    const listeners = [];
    const on = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      listeners.push(() => target.removeEventListener(type, fn, opts));
    };

    // ---------- state ----------
    let state = null;
    let destroyed = false;
    let tool = 'cursor';
    let color = COLORS[0].v;
    let clickRings = true;
    let cursorHighlight = false;
    let minimized = false;
    let prefsLoaded = false;
    let shapes = [];
    let current = null;          // shape in progress
    let rings = [];
    let pointer = null;          // {x,y} viewport coords
    let spotRadius = 140;
    let rafId = 0;
    let timerId = 0;
    let countdown = null;        // { id, timers:[] }
    let confirmTimer = 0;
    let busy = false;            // a control message was just sent
    let barPos = ssGet(POS_KEY); // {left, top} or null
    let vw = window.innerWidth, vh = window.innerHeight, dpr = window.devicePixelRatio || 1;

    // ---------- DOM ----------
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = [
      'all: initial', 'position: fixed', 'left: 0', 'top: 0', 'width: 0', 'height: 0',
      'z-index: 2147483647', 'display: block', 'margin: 0', 'padding: 0', 'border: 0',
      'pointer-events: none', 'overflow: visible'
    ].map(d => d + ' !important').join(';');
    const shadow = host.attachShadow({ mode: 'closed' });
    const styleEl = document.createElement('style');
    styleEl.textContent = CSS;
    const root = el('div', 'root');

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    // countdown
    const cd = el('div', 'cd');
    const cdCircle = el('div', 'cd-circle');
    const ring = document.createElementNS(SVG_NS, 'svg');
    ring.setAttribute('class', 'cd-ring');
    ring.setAttribute('viewBox', '0 0 200 200');
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('class', 'track');
    const prog = document.createElementNS(SVG_NS, 'circle');
    prog.setAttribute('class', 'prog');
    for (const c of [track, prog]) { c.setAttribute('cx', '100'); c.setAttribute('cy', '100'); c.setAttribute('r', '92'); }
    ring.append(track, prog);
    cdCircle.append(ring);
    cd.append(cdCircle, el('div', 'cd-label', 'Kayıt başlıyor…'));

    // control bar
    const bar = el('div', 'bar');
    const grip = el('div', 'grip');
    grip.appendChild(icon('grip'));
    grip.setAttribute('aria-label', 'Taşı');
    const rec = el('div', 'rec');
    const dot = el('span', 'dot');
    const timeEl = el('span', 'time', '00:00');
    rec.append(dot, timeEl);

    function mkBtn(cls, iconName, tip, onClick) {
      const b = el('button', 'btn ' + (cls || ''));
      b.type = 'button';
      if (iconName) b.appendChild(icon(iconName));
      if (tip) { b.setAttribute('data-tip', tip); b.setAttribute('aria-label', tip); }
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(e); });
      return b;
    }
    const sep = () => el('span', 'sep x');

    const pauseBtn = mkBtn('x', 'pause', 'Duraklat', () => {
      if (!state || busy) return;
      if (state.status === 'recording') { busy = true; send(MSG_PAUSE); }
      else if (state.status === 'paused') { busy = true; send(MSG_RESUME); }
      updateControls();
    });
    const stopBtn = mkBtn('stop x', 'stop', 'Durdur ve kaydet', () => {
      if (!state || busy) return;
      busy = true; send(MSG_STOP); updateControls();
    });
    const trashBtn = mkBtn('x', 'trash', 'Kaydı sil', () => openConfirm());

    const toolBtns = {};
    const toolEls = TOOLS.map((t, i) => {
      const b = mkBtn('tool x', t.icon, `${t.label} (Alt+${i + 1})`, () => setTool(t.id));
      toolBtns[t.id] = b;
      return b;
    });
    const swBtns = COLORS.map((c) => {
      const b = mkBtn('sw x', null, c.n, () => setColor(c.v));
      const s = el('span');
      s.style.background = c.v;
      b.appendChild(s);
      b.dataset.color = c.v;
      return b;
    });
    const ringsBtn = mkBtn('toggle x', 'rings', 'Tıklama halkaları', () => {
      clickRings = !clickRings; savePrefs(); updateControls();
    });
    const haloBtn = mkBtn('toggle x', 'halo', 'İmleç vurgusu', () => {
      cursorHighlight = !cursorHighlight; savePrefs(); updateControls(); requestRender();
    });
    const clearBtn = mkBtn('x', 'clear', 'Temizle (Alt+C)', () => clearAll());
    const minBtn = mkBtn('x', 'minimize', 'Küçült', () => setMinimized(true));

    const confirmEl = el('div', 'confirm');
    const yesBtn = el('button', 'tbtn danger', 'Evet');
    const noBtn = el('button', 'tbtn', 'Hayır');
    yesBtn.type = noBtn.type = 'button';
    yesBtn.addEventListener('click', (e) => {
      e.stopPropagation(); closeConfirm();
      if (state && !busy) { busy = true; send(MSG_CANCEL); updateControls(); }
    });
    noBtn.addEventListener('click', (e) => { e.stopPropagation(); closeConfirm(); });
    confirmEl.append(el('span', 'q', 'Kaydı sil?'), yesBtn, noBtn);

    bar.append(grip, rec, pauseBtn, stopBtn, trashBtn, confirmEl, sep(), ...toolEls, sep(), ...swBtns, sep(),
      ringsBtn, haloBtn, clearBtn, sep(), minBtn);
    const allButtons = [pauseBtn, stopBtn, trashBtn, ...toolEls, ...swBtns, ringsBtn, haloBtn, clearBtn, minBtn, yesBtn, noBtn];

    root.append(canvas, bar, cd);
    shadow.append(styleEl, root);
    attach();

    function attach() {
      if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    }

    // ---------- prefs ----------
    function loadPrefs() {
      if (prefsLoaded || !state) return;
      const p = ssGet(PREFS_KEY);
      if (p && p.recordingId && p.recordingId === state.recordingId) {
        if (TOOLS.some(t => t.id === p.tool)) tool = p.tool;
        if (COLORS.some(c => c.v === p.color)) color = p.color;
        clickRings = !!p.clickRings;
        cursorHighlight = !!p.cursorHighlight;
        minimized = !!p.minimized;
        prefsLoaded = true;
      } else if (lastSettings) {
        if (typeof lastSettings.clickRings === 'boolean') clickRings = lastSettings.clickRings;
        if (typeof lastSettings.cursorHighlight === 'boolean') cursorHighlight = lastSettings.cursorHighlight;
        prefsLoaded = true;
        savePrefs();
      }
    }
    function savePrefs() {
      if (!state) return;
      ssSet(PREFS_KEY, { recordingId: state.recordingId, tool, color, clickRings, cursorHighlight, minimized });
    }

    // ---------- canvas sizing ----------
    function resizeCanvas() {
      vw = window.innerWidth; vh = window.innerHeight; dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(vw * dpr));
      canvas.height = Math.max(1, Math.round(vh * dpr));
      requestRender();
    }
    resizeCanvas();

    // ---------- rendering ----------
    function requestRender() {
      if (!rafId && !destroyed) rafId = requestAnimationFrame(render);
    }

    function strokePath(pts) {
      ctx.beginPath();
      if (pts.length === 1) {
        ctx.moveTo(pts[0].x, pts[0].y);
        ctx.lineTo(pts[0].x + 0.01, pts[0].y + 0.01);
        return;
      }
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = (pts[i].x + pts[i + 1].x) / 2, my = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last.x, last.y);
    }

    function drawShape(s, alpha) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.globalAlpha = alpha;
      if (s.type === 'pen' || s.type === 'temp') {
        ctx.lineWidth = s.type === 'temp' ? 5 : 4;
        ctx.shadowColor = 'rgba(0,0,0,.25)';
        ctx.shadowBlur = 2;
        strokePath(s.points);
        ctx.stroke();
      } else if (s.type === 'hl') {
        ctx.globalAlpha = alpha * 0.38;
        ctx.globalCompositeOperation = 'multiply';
        ctx.lineWidth = 22;
        ctx.lineCap = 'butt';
        strokePath(s.points);
        ctx.stroke();
      } else if (s.type === 'rect') {
        ctx.lineWidth = 4;
        ctx.shadowColor = 'rgba(0,0,0,.25)';
        ctx.shadowBlur = 2;
        const x = Math.min(s.x1, s.x2), y = Math.min(s.y1, s.y2);
        const w = Math.abs(s.x2 - s.x1), h = Math.abs(s.y2 - s.y1);
        const r = Math.min(6, w / 2, h / 2);
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
        ctx.stroke();
      } else if (s.type === 'arrow') {
        const lw = 5;
        const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
        const len = Math.hypot(dx, dy);
        if (len < 1) { ctx.restore(); return; }
        const ang = Math.atan2(dy, dx);
        const head = Math.min(len * 0.6, Math.max(18, lw * 4.5));
        const spread = Math.PI / 7;
        // shaft stops inside the head so the tip stays sharp
        const sx = s.x2 - Math.cos(ang) * head * 0.7, sy = s.y2 - Math.sin(ang) * head * 0.7;
        ctx.shadowColor = 'rgba(0,0,0,.25)';
        ctx.shadowBlur = 2;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(sx, sy);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s.x2, s.y2);
        ctx.lineTo(s.x2 - head * Math.cos(ang - spread), s.y2 - head * Math.sin(ang - spread));
        ctx.lineTo(s.x2 - head * 0.78 * Math.cos(ang), s.y2 - head * 0.78 * Math.sin(ang));
        ctx.lineTo(s.x2 - head * Math.cos(ang + spread), s.y2 - head * Math.sin(ang + spread));
        ctx.closePath();
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    function tempAlpha(s, now) {
      if (!s.end) return 1;
      const t = (now - s.end) / TEMP_FADE_MS;
      if (t <= 0.35) return 1;
      return Math.max(0, 1 - (t - 0.35) / 0.65);
    }

    function render() {
      rafId = 0;
      if (destroyed) return;
      const now = performance.now();
      let animating = false;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // spotlight (drawn first: destination-out must not erase annotations)
      if (tool === 'spot' && pointer && isLive()) {
        ctx.save();
        ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.fillRect(0, 0, vw, vh);
        ctx.globalCompositeOperation = 'destination-out';
        const r = spotRadius;
        const g = ctx.createRadialGradient(pointer.x, pointer.y, r * 0.72, pointer.x, pointer.y, r);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // shapes
      if (shapes.length) {
        const keep = [];
        for (const s of shapes) {
          if (s.type === 'temp') {
            const a = tempAlpha(s, now);
            if (a <= 0) continue;
            if (s.end) animating = true;
            drawShape(s, a);
          } else {
            drawShape(s, 1);
          }
          keep.push(s);
        }
        shapes = keep;
      }
      if (current) drawShape(current, 1);

      // click rings
      if (rings.length) {
        rings = rings.filter(r => now - r.t0 < RING_MS);
        for (const r of rings) {
          const t = Math.max(0, (now - r.t0) / RING_MS);
          const e = 1 - Math.pow(1 - t, 3);
          ctx.save();
          ctx.globalAlpha = 1 - t;
          ctx.strokeStyle = r.color;
          ctx.lineWidth = 3.5 * (1 - t) + 1;
          ctx.beginPath();
          ctx.arc(r.x, r.y, 6 + e * 30, 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = (1 - t) * 0.35;
          ctx.fillStyle = r.color;
          ctx.beginPath();
          ctx.arc(r.x, r.y, 6 + e * 10, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        if (rings.length) animating = true;
      }

      // cursor halo
      if (cursorHighlight && pointer && isLive()) {
        ctx.save();
        ctx.fillStyle = 'rgba(250,204,21,.32)';
        ctx.strokeStyle = 'rgba(250,204,21,.85)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, 22, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      if (animating) requestRender();
    }

    // ---------- tools ----------
    function isLive() {
      return !!state && (state.status === 'recording' || state.status === 'paused');
    }
    function setTool(id) {
      if (!TOOLS.some(t => t.id === id)) return;
      if (current) finishShape();
      tool = id;
      savePrefs();
      updateControls();
      requestRender();
    }
    function setColor(c) {
      color = c;
      savePrefs();
      updateControls();
    }
    function clearAll() {
      shapes = [];
      current = null;
      requestRender();
    }
    function setMinimized(v) {
      minimized = v;
      if (v) closeConfirm();
      savePrefs();
      updateControls();
      requestAnimationFrame(() => placeBar());
    }
    function openConfirm() {
      if (!state || busy || state.status === 'saving') return;
      bar.classList.add('confirming');
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(closeConfirm, 6000);
      requestAnimationFrame(() => placeBar());
    }
    function closeConfirm() {
      clearTimeout(confirmTimer);
      if (bar.classList.contains('confirming')) {
        bar.classList.remove('confirming');
        requestAnimationFrame(() => placeBar());
      }
    }

    // ---------- canvas drawing ----------
    let drawPointerId = null;
    function finishShape() {
      const s = current;
      current = null;
      drawPointerId = null;
      if (!s) return;
      if (s.type === 'arrow' || s.type === 'rect') {
        if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 4) { requestRender(); return; }
      }
      if (s.type === 'temp') s.end = performance.now();
      shapes.push(s);
      if (shapes.length > MAX_SHAPES) shapes.splice(0, shapes.length - MAX_SHAPES);
      requestRender();
    }
    on(canvas, 'pointerdown', (e) => {
      if (!DRAW_TOOLS.has(tool) || e.button !== 0 || !isLive()) return;
      e.preventDefault();
      e.stopPropagation();
      if (current) finishShape();
      try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      drawPointerId = e.pointerId;
      const p = { x: e.clientX, y: e.clientY };
      if (tool === 'arrow' || tool === 'rect') current = { type: tool, color, x1: p.x, y1: p.y, x2: p.x, y2: p.y };
      else current = { type: tool, color, points: [p] };
      requestRender();
    });
    on(canvas, 'pointermove', (e) => {
      if (!current || e.pointerId !== drawPointerId) return;
      if (current.points) {
        const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
        for (const ce of (evs && evs.length ? evs : [e])) {
          const last = current.points[current.points.length - 1];
          if (Math.abs(ce.clientX - last.x) + Math.abs(ce.clientY - last.y) >= 1.5) {
            current.points.push({ x: ce.clientX, y: ce.clientY });
          }
        }
      } else {
        current.x2 = e.clientX;
        current.y2 = e.clientY;
      }
      requestRender();
    });
    const endDraw = (e) => {
      if (!current || e.pointerId !== drawPointerId) return;
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      finishShape();
    };
    on(canvas, 'pointerup', endDraw);
    on(canvas, 'pointercancel', endDraw);
    on(canvas, 'contextmenu', (e) => e.preventDefault());

    // ---------- global pointer tracking: rings, halo, spotlight ----------
    on(window, 'pointerdown', (e) => {
      if (!clickRings || !isLive()) return;
      if (e.target === host) return; // our bar or canvas (closed shadow retargets to host)
      rings.push({ x: e.clientX, y: e.clientY, t0: performance.now(), color });
      requestRender();
    }, { capture: true, passive: true });
    on(window, 'pointermove', (e) => {
      pointer = { x: e.clientX, y: e.clientY };
      if ((cursorHighlight || tool === 'spot') && isLive()) requestRender();
    }, { capture: true, passive: true });
    on(document, 'mouseout', (e) => {
      if (!e.relatedTarget) {
        pointer = null;
        requestRender();
      }
    }, true);
    on(window, 'wheel', (e) => {
      if (tool !== 'spot' || !isLive()) return;
      e.preventDefault();
      const f = e.deltaY > 0 ? 0.9 : e.deltaY < 0 ? 1.1 : 1;
      spotRadius = Math.max(40, Math.min(700, spotRadius * f));
      pointer = { x: e.clientX, y: e.clientY };
      requestRender();
    }, { capture: true, passive: false });

    // ---------- keyboard ----------
    function isEditable(t) {
      let n = t;
      // descend into open shadow roots to the real focused element
      while (n && n.shadowRoot && n.shadowRoot.activeElement) n = n.shadowRoot.activeElement;
      if (!n || n === host) return false;
      if (n.isContentEditable) return true;
      const tag = (n.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'select') return true;
      if (tag === 'input') {
        const type = (n.type || 'text').toLowerCase();
        return !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image'].includes(type);
      }
      return false;
    }
    on(window, 'keydown', (e) => {
      if (!isLive() || e.isComposing) return;
      if (isEditable(e.target) || isEditable(document.activeElement)) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const m = /^(?:Digit|Numpad)([1-7])$/.exec(e.code);
        if (m) {
          e.preventDefault(); e.stopPropagation();
          setTool(TOOLS[Number(m[1]) - 1].id);
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault(); e.stopPropagation();
          clearAll();
          return;
        }
      }
      if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        if (bar.classList.contains('confirming')) {
          e.preventDefault(); e.stopPropagation(); closeConfirm();
        } else if (tool !== 'cursor') {
          e.preventDefault(); e.stopPropagation();
          if (current) { current = null; drawPointerId = null; }
          setTool('cursor');
        }
      }
    }, true);

    // ---------- bar dragging / placement ----------
    let userMoved = !!barPos;
    let drag = null;
    function clampPos(left, top) {
      const r = bar.getBoundingClientRect();
      const m = 8;
      return {
        left: Math.round(Math.max(m, Math.min(left, vw - r.width - m))),
        top: Math.round(Math.max(m, Math.min(top, vh - r.height - m)))
      };
    }
    function placeBar() {
      if (destroyed || !bar.classList.contains('show')) return;
      let p;
      if (userMoved && barPos) p = clampPos(barPos.left, barPos.top);
      else {
        const r = bar.getBoundingClientRect();
        p = clampPos(16, vh - r.height - 16);
      }
      bar.style.left = p.left + 'px';
      bar.style.top = p.top + 'px';
      bar.classList.toggle('tips-below', p.top < 56);
    }
    function startDrag(e) {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const r = bar.getBoundingClientRect();
      drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false, el: e.currentTarget };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    }
    function moveDrag(e) {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return;
      drag.moved = true;
      bar.classList.add('dragging');
      const p = clampPos(e.clientX - drag.dx, e.clientY - drag.dy);
      bar.style.left = p.left + 'px';
      bar.style.top = p.top + 'px';
      bar.classList.toggle('tips-below', p.top < 56);
      barPos = p;
    }
    function endDrag(e) {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      bar.classList.remove('dragging');
      try { d.el.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      if (d.moved) {
        userMoved = true;
        ssSet(POS_KEY, barPos);
      } else if (d.el === rec && minimized) {
        setMinimized(false);
      }
    }
    for (const t of [grip, rec]) {
      t.addEventListener('pointerdown', (e) => {
        if (t === rec && !minimized) return;
        startDrag(e);
      });
      t.addEventListener('pointermove', moveDrag);
      t.addEventListener('pointerup', endDrag);
      t.addEventListener('pointercancel', endDrag);
    }
    // keep page from reacting to clicks on the bar
    bar.addEventListener('pointerdown', (e) => e.stopPropagation());
    bar.addEventListener('mousedown', (e) => e.stopPropagation());

    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => placeBar());
      ro.observe(bar);
    }
    on(window, 'resize', () => { resizeCanvas(); placeBar(); });

    // ---------- timer ----------
    function fmt(ms) {
      const s = Math.max(0, Math.floor(ms / 1000));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
      const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
      return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
    }
    function tick() {
      if (!state) return;
      if (state.status === 'saving') { timeEl.textContent = 'Kaydediliyor…'; return; }
      let ms = state.elapsedMs || 0;
      if (state.status === 'recording' && state.startedAt) ms = Date.now() - state.startedAt;
      timeEl.textContent = fmt(ms);
    }
    function ensureTimer(run) {
      if (run && !timerId) timerId = setInterval(tick, 250);
      if (!run && timerId) { clearInterval(timerId); timerId = 0; }
    }

    // ---------- countdown ----------
    function runCountdown(id) {
      if (countdown && countdown.id === id) return;
      stopCountdown();
      const c = { id, timers: [] };
      countdown = c;
      cd.classList.add('show');
      const showNum = (n) => {
        const old = cdCircle.querySelector('.cd-num');
        if (old) old.remove();
        cdCircle.appendChild(el('div', 'cd-num', String(n)));
        prog.classList.remove('run');
        void prog.getBoundingClientRect(); // restart CSS animation
        prog.classList.add('run');
      };
      showNum(3);
      c.timers.push(setTimeout(() => showNum(2), COUNTDOWN_STEP_MS));
      c.timers.push(setTimeout(() => showNum(1), COUNTDOWN_STEP_MS * 2));
      c.timers.push(setTimeout(() => {
        if (countdown !== c) return;
        hideCountdown();
        // let the hidden state reach the compositor before the recorder starts
        let done = false;
        const fire = () => {
          if (done || countdown !== c) return;
          done = true;
          countdown = null;
          if (!countdownSent.has(id)) {
            countdownSent.add(id);
            send(MSG_COUNTDOWN_DONE);
          }
        };
        requestAnimationFrame(() => requestAnimationFrame(fire));
        c.timers.push(setTimeout(fire, 300)); // rAF is throttled in hidden tabs
      }, COUNTDOWN_STEP_MS * 3));
    }
    function hideCountdown() {
      cd.classList.remove('show');
      const old = cdCircle.querySelector('.cd-num');
      if (old) old.remove();
      prog.classList.remove('run');
    }
    function stopCountdown() {
      if (countdown) {
        for (const t of countdown.timers) clearTimeout(t);
        countdown = null;
      }
      hideCountdown();
    }

    // ---------- controls ----------
    function updateControls() {
      const st = state ? state.status : 'idle';
      const saving = st === 'saving';
      const live = st === 'recording' || st === 'paused';
      bar.classList.toggle('paused', st === 'paused');
      bar.classList.toggle('saving', saving);
      bar.classList.toggle('min', minimized);

      pauseBtn.textContent = '';
      pauseBtn.appendChild(icon(st === 'paused' ? 'play' : 'pause'));
      const pTip = st === 'paused' ? 'Devam et' : 'Duraklat';
      pauseBtn.setAttribute('data-tip', pTip);
      pauseBtn.setAttribute('aria-label', pTip);

      for (const b of allButtons) b.disabled = saving;
      pauseBtn.disabled = stopBtn.disabled = trashBtn.disabled = yesBtn.disabled = saving || busy || !live;

      for (const t of TOOLS) {
        toolBtns[t.id].classList.toggle('active', t.id === tool);
        toolBtns[t.id].setAttribute('aria-pressed', String(t.id === tool));
      }
      for (const b of swBtns) b.classList.toggle('active', b.dataset.color === color);
      ringsBtn.classList.toggle('on', clickRings);
      ringsBtn.setAttribute('aria-pressed', String(clickRings));
      haloBtn.classList.toggle('on', cursorHighlight);
      haloBtn.setAttribute('aria-pressed', String(cursorHighlight));
      minBtn.setAttribute('data-tip', 'Küçült');
      rec.title = minimized ? 'Genişletmek için tıklayın' : '';

      canvas.classList.toggle('drawing', live && DRAW_TOOLS.has(tool));
    }

    // ---------- state updates ----------
    function update(st) {
      if (destroyed) return;
      attach();
      const prev = state;
      state = st;
      if (!prev || prev.status !== st.status || prev.elapsedMs !== st.elapsedMs) busy = false;
      loadPrefs();

      if (st.status === 'countdown') {
        bar.classList.remove('show');
        if (st.recordingId && countdownSent.has(st.recordingId)) {
          stopCountdown(); // already done for this recording; wait for 'recording'
        } else {
          runCountdown(st.recordingId);
        }
      } else {
        stopCountdown();
        const wasShown = bar.classList.contains('show');
        bar.classList.add('show');
        if (!wasShown) placeBar();
      }
      if (st.status === 'saving') {
        if (current) { current = null; drawPointerId = null; }
        closeConfirm();
      }
      updateControls();
      tick();
      ensureTimer(st.status === 'recording' || st.status === 'paused');
      requestRender();
    }

    function setSettings() {
      if (!prefsLoaded) loadPrefs();
      updateControls();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopCountdown();
      ensureTimer(false);
      clearTimeout(confirmTimer);
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      if (ro) ro.disconnect();
      for (const off of listeners) off();
      listeners.length = 0;
      host.remove();
    }

    return { update, setSettings, destroy };
  }

  // =====================================================================
  // Message routing (installed once, survives teardown)
  // =====================================================================
  function handle(msg) {
    if (msg.settings && typeof msg.settings === 'object') {
      lastSettings = Object.assign({}, lastSettings || {}, msg.settings);
    }
    const st = msg.state;
    if (!st || !st.status || st.status === 'idle') {
      if (inst) { inst.destroy(); inst = null; }
      return;
    }
    if (!inst) inst = createInstance();
    inst.update(st);
    if (msg.settings) inst.setSettings();
  }

  const api = { handle };
  window.__fullssRecOverlay = api;

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== MSG_STATE) return false;
      try { api.handle(msg); } catch (e) { console.warn('[FullSS] record overlay:', e); }
      return false;
    });
  } catch (_) { /* no runtime (shouldn't happen) */ }
})();
