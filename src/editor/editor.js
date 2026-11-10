// FullSS editor page (ES module).
import { getCapture } from '../shared/db.js';
import { getSettings, DEFAULT_SETTINGS } from '../shared/constants.js';
import { buildFilename } from '../shared/filename.js';
import { stitchCapture, canvasToBlob } from '../shared/stitch.js';
import { canvasToPdfBlob } from '../shared/pdf.js';
import {
  drawAnnotations, drawAnnotation, hitTest, translate, bbox, normRect, measureText,
  cloneAnnotations, newId
} from './annotations.js';

// ---------------------------------------------------------------- DOM
const $ = id => document.getElementById(id);
const els = {
  workspace: $('workspace'), viewport: $('viewport'), stage: $('stage'), overlay: $('overlay'), rail: $('rail'),
  loading: $('loading'), loadingText: $('loadingText'),
  errorState: $('errorState'), errorIcon: $('errorIcon'), errorTitle: $('errorTitle'), errorText: $('errorText'),
  metaTitle: $('metaTitle'), metaUrl: $('metaUrl'), metaSize: $('metaSize'),
  zoomLabel: $('zoomLabel'), undoBtn: $('undoBtn'), redoBtn: $('redoBtn'), deleteBtn: $('deleteBtn'),
  color: $('color'), swatches: $('swatches'), widths: $('widths'),
  cropBtn: $('cropBtn'), cropBar: $('cropBar'), cropInfo: $('cropInfo'),
  cropApply: $('cropApply'), cropCancel: $('cropCancel'), cropDownload: $('cropDownload'),
  busy: $('busy'), busyText: $('busyText'), toasts: $('toasts'),
  printImg: $('printImg'), saveMenu: $('saveMenu'), saveMenuBtn: $('saveMenuBtn'), saveFmt: $('saveFmt')
};
const octx = els.overlay.getContext('2d');

// ---------------------------------------------------------------- state
const state = {
  ready: false,
  record: null,
  settings: { ...DEFAULT_SETTINGS },
  base: null,          // HTMLCanvasElement currently displayed (treated as immutable)
  annotations: [],
  tool: 'select',
  color: '#ff3b30',
  width: 4,            // UI stroke unit (CSS px); multiplied by unitScale for image px
  unitScale: 1,        // image px per CSS px of the original page
  zoom: 1,             // 1 == one image px per device px
  selectedId: null,
  draft: null,         // annotation being drawn
  cropMode: false,
  crop: null,          // {x,y,w,h} crop selection in image px
  busy: false
};
const history = { stack: [], index: -1, max: 60 };
let textEditor = null; // { input, x, y, size }
let pointer = null;    // active pointer interaction

const MIN_ZOOM = 0.03;
const MAX_ZOOM = 8;
const PAD = 28;        // .stage horizontal padding
const FORMAT_LABEL = { png: 'PNG', jpeg: 'JPEG', pdf: 'PDF' };

const ICONS = {
  error: '<svg viewBox="0 0 24 24"><path d="M12 3 2 21h20L12 3Z"/><path d="M12 10v4M12 17.5v.01"/></svg>',
  empty: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 15 5-5 4 4 3-3 6 6"/><circle cx="16" cy="9" r="1.5"/></svg>'
};

// ---------------------------------------------------------------- toasts / busy / states
function toast(message, type = 'info', ms = 3500) {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = message;
  els.toasts.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}
function setExportEnabled(on) {
  document.querySelectorAll('[data-export]').forEach(b => { b.disabled = !on; });
  els.saveMenuBtn.disabled = !on;
  els.cropBtn.disabled = !on;
}
function setBusy(text) {
  state.busy = !!text;
  els.busy.hidden = !text;
  if (text) els.busyText.textContent = text;
  setExportEnabled(!text && state.ready);
  updateCropBar();
}
function showError(title, text, kind = 'error') {
  els.loading.hidden = true;
  els.errorState.hidden = false;
  els.errorIcon.className = `state-icon ${kind}`;
  els.errorIcon.innerHTML = ICONS[kind] || ICONS.error;
  els.errorTitle.textContent = title;
  els.errorText.textContent = text || '';
  els.metaTitle.textContent = 'FullSS';
  setExportEnabled(false);
}
const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));
const errMsg = err => String((err && err.message) || err);

// ---------------------------------------------------------------- geometry helpers
const imgW = () => state.base.width;
const imgH = () => state.base.height;
const screenDpr = () => window.devicePixelRatio || 1;
/** CSS px per image px at the current zoom. */
const displayScale = () => state.zoom / screenDpr();

function clientToImage(clientX, clientY) {
  const r = state.base.getBoundingClientRect();
  return { x: (clientX - r.left) * imgW() / r.width, y: (clientY - r.top) * imgH() / r.height };
}
const clampX = x => Math.max(0, Math.min(imgW(), x));
const clampY = y => Math.max(0, Math.min(imgH(), y));
const insideImage = p => p.x >= 0 && p.y >= 0 && p.x <= imgW() && p.y <= imgH();
const strokePx = () => Math.max(1, Math.round(state.width * state.unitScale));
const fontPx = () => Math.round((10 + state.width * 3) * state.unitScale);
const blurBlockPx = () => Math.max(3, Math.round((4 + state.width * 2) * state.unitScale));

// ---------------------------------------------------------------- base canvas / zoom
function setBase(canvas) {
  canvas.className = 'base';
  if (state.base && state.base.parentNode) state.base.replaceWith(canvas);
  else els.stage.appendChild(canvas);
  state.base = canvas;
  els.metaSize.hidden = false;
  els.metaSize.textContent = `${canvas.width.toLocaleString('tr-TR')} × ${canvas.height.toLocaleString('tr-TR')} px`;
  applyZoomSize();
}

function applyZoomSize() {
  const s = displayScale();
  state.base.style.width = `${imgW() * s}px`;
  state.base.style.height = `${imgH() * s}px`;
  els.zoomLabel.textContent = `%${Math.round(state.zoom * 100)}`;
}

/**
 * Change zoom keeping the image point under (clientX, clientY) fixed.
 * Only the CSS size changes – the canvases are never redrawn for zooming.
 */
function setZoom(z, clientX, clientY) {
  if (!state.base) return;
  z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
  const vp = els.viewport;
  const vr = vp.getBoundingClientRect();
  if (clientX == null) { clientX = vr.left + vp.clientWidth / 2; clientY = vr.top + vp.clientHeight / 2; }
  const anchor = clientToImage(clientX, clientY);
  commitText();
  state.zoom = z;
  applyZoomSize();
  const r = state.base.getBoundingClientRect();
  const s = r.width / imgW();
  vp.scrollLeft += r.left + anchor.x * s - clientX;
  vp.scrollTop += r.top + anchor.y * s - clientY;
  render();
}

function fitZoom() {
  const vp = els.viewport;
  const availW = Math.max(50, vp.clientWidth - PAD * 2);
  const availH = Math.max(50, vp.clientHeight - PAD * 2 - 44);
  const d = screenDpr();
  const fitW = availW * d / imgW();
  const fitH = availH * d / imgH();
  // Tall pages: fit width (scroll vertically). Short images: fit entirely. Never enlarge.
  const tall = imgH() * fitW / d > availH * 1.15;
  return Math.min(1, tall ? fitW : Math.min(fitW, fitH));
}
function zoomFit() { setZoom(fitZoom()); els.viewport.scrollTop = 0; render(); }
function zoomStep(dir, clientX, clientY) {
  setZoom(state.zoom * (dir > 0 ? 1.25 : 1 / 1.25), clientX, clientY);
}

// ---------------------------------------------------------------- overlay rendering
let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderNow(); });
}

function resizeOverlay() {
  const vp = els.viewport;
  const d = screenDpr();
  const w = vp.clientWidth, h = vp.clientHeight; // excludes scrollbars
  if (els.overlay.width !== Math.round(w * d) || els.overlay.height !== Math.round(h * d)) {
    els.overlay.width = Math.round(w * d);
    els.overlay.height = Math.round(h * d);
    els.overlay.style.width = `${w}px`;
    els.overlay.style.height = `${h}px`;
  }
}

function renderNow() {
  if (!state.base) return;
  resizeOverlay();
  const d = screenDpr();
  const ctx = octx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, els.overlay.width, els.overlay.height);
  const r = state.base.getBoundingClientRect();
  const o = els.viewport.getBoundingClientRect();
  const s = r.width / imgW();
  ctx.setTransform(d * s, 0, 0, d * s, d * (r.left - o.left), d * (r.top - o.top));

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, imgW(), imgH());
  ctx.clip();
  drawAnnotations(ctx, state.annotations, state.base);
  if (state.draft) drawAnnotation(ctx, state.draft, state.base);
  ctx.restore();

  const px = 1 / s; // one CSS px in image units
  const sel = !state.cropMode && state.selectedId && state.annotations.find(a => a.id === state.selectedId);
  if (sel) {
    const b = bbox(sel);
    const pad = 4 * px + (sel.width || 0) / 2;
    ctx.save();
    ctx.lineWidth = 1.5 * px;
    ctx.setLineDash([5 * px, 4 * px]);
    ctx.strokeStyle = '#2f6fec';
    ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
    ctx.restore();
  }
  if (state.cropMode) drawCropOverlay(ctx, px);
}

function drawCropOverlay(ctx, px) {
  const c = state.crop;
  ctx.save();
  ctx.fillStyle = 'rgba(10, 12, 16, .55)';
  ctx.beginPath();
  ctx.rect(0, 0, imgW(), imgH());
  if (c) ctx.rect(c.x, c.y, c.w, c.h);
  ctx.fill('evenodd');
  if (!c) { ctx.restore(); return; }

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.5 * px;
  ctx.strokeRect(c.x, c.y, c.w, c.h);
  // rule-of-thirds guides
  ctx.globalAlpha = 0.4;
  ctx.lineWidth = px;
  ctx.beginPath();
  for (let i = 1; i < 3; i++) {
    ctx.moveTo(c.x + (c.w * i) / 3, c.y); ctx.lineTo(c.x + (c.w * i) / 3, c.y + c.h);
    ctx.moveTo(c.x, c.y + (c.h * i) / 3); ctx.lineTo(c.x + c.w, c.y + (c.h * i) / 3);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;

  // 8 handles
  const hs = 9 * px;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#2f6fec';
  ctx.lineWidth = 1.5 * px;
  for (const h of cropHandles(c)) {
    ctx.fillRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
    ctx.strokeRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
  }

  // live size label
  const label = `${Math.round(c.w)} × ${Math.round(c.h)}`;
  const fs = 12 * px;
  ctx.font = `600 ${fs}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  const tw = ctx.measureText(label).width + 12 * px;
  const th = 20 * px;
  let lx = c.x;
  let ly = c.y - th - 8 * px;
  if (ly < 0) ly = c.y + 8 * px; // no room above: put inside
  if (lx + tw > imgW()) lx = imgW() - tw;
  ctx.fillStyle = '#2f6fec';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(lx, ly, tw, th, 4 * px); else ctx.rect(lx, ly, tw, th);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, lx + 6 * px, ly + th / 2);
  ctx.restore();
}

// ---------------------------------------------------------------- history
function snapshot() {
  return { base: state.base, annotations: cloneAnnotations(state.annotations) };
}
function pushHistory() {
  history.stack.length = history.index + 1;
  history.stack.push(snapshot());
  if (history.stack.length > history.max) history.stack.shift();
  history.index = history.stack.length - 1;
  updateButtons();
}
function restore(snap) {
  if (snap.base !== state.base) setBase(snap.base);
  state.annotations = cloneAnnotations(snap.annotations);
  state.selectedId = null;
  updateButtons();
  render();
}
function undo() {
  commitText();
  exitCropMode();
  if (history.index <= 0) return;
  history.index--;
  restore(history.stack[history.index]);
}
function redo() {
  commitText();
  exitCropMode();
  if (history.index >= history.stack.length - 1) return;
  history.index++;
  restore(history.stack[history.index]);
}
function updateButtons() {
  els.undoBtn.disabled = history.index <= 0;
  els.redoBtn.disabled = history.index >= history.stack.length - 1;
  els.deleteBtn.disabled = !state.selectedId || state.cropMode;
}

function addAnnotation(a) {
  state.annotations.push(a);
  pushHistory();
  render();
}
function deleteSelected() {
  if (!state.selectedId) return;
  const i = state.annotations.findIndex(a => a.id === state.selectedId);
  if (i >= 0) state.annotations.splice(i, 1);
  state.selectedId = null;
  pushHistory();
  render();
}
const selectedAnnotation = () => (state.selectedId && state.annotations.find(a => a.id === state.selectedId)) || null;

// ---------------------------------------------------------------- tools / style
function setTool(tool) {
  if (state.cropMode) return;
  commitText();
  if (tool !== 'select') state.selectedId = null;
  state.tool = tool;
  els.viewport.dataset.tool = tool;
  document.querySelectorAll('.tool').forEach(b => {
    const on = b.dataset.tool === tool;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
  updateButtons();
  render();
}

function setColor(c) {
  state.color = c;
  els.color.value = c;
  els.swatches.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.color.toLowerCase() === c.toLowerCase()));
  const sel = selectedAnnotation();
  if (sel && 'color' in sel && sel.color !== c) { sel.color = c; pushHistory(); render(); }
  if (textEditor) textEditor.input.style.color = c;
}

function setWidth(w) {
  state.width = w;
  els.widths.querySelectorAll('button').forEach(b => b.classList.toggle('active', Number(b.dataset.width) === w));
  const sel = selectedAnnotation();
  if (sel && (sel.type === 'rect' || sel.type === 'arrow' || sel.type === 'pen')) { sel.width = strokePx(); pushHistory(); render(); }
}

// ---------------------------------------------------------------- crop mode
function cropHandles(c) {
  const x1 = c.x, x2 = c.x + c.w, y1 = c.y, y2 = c.y + c.h, mx = c.x + c.w / 2, my = c.y + c.h / 2;
  return [
    { id: 'nw', x: x1, y: y1 }, { id: 'n', x: mx, y: y1 }, { id: 'ne', x: x2, y: y1 }, { id: 'e', x: x2, y: my },
    { id: 'se', x: x2, y: y2 }, { id: 's', x: mx, y: y2 }, { id: 'sw', x: x1, y: y2 }, { id: 'w', x: x1, y: my }
  ];
}
const HANDLE_CURSOR = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };

/** What a pointer at image point p would grab in crop mode: handle id, 'move' or 'new'. */
function cropHitTest(p) {
  const c = state.crop;
  if (!c) return 'new';
  const tol = 9 / displayScale();
  for (const h of cropHandles(c)) {
    if (Math.abs(p.x - h.x) <= tol && Math.abs(p.y - h.y) <= tol) return h.id;
  }
  if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) return 'move';
  return 'new';
}

function enterCropMode() {
  if (!state.ready || state.busy || state.cropMode) return;
  commitText();
  state.draft = null;
  state.selectedId = null;
  state.cropMode = true;
  state.crop = null;
  els.viewport.dataset.tool = 'crop';
  els.cropBtn.classList.add('active');
  els.rail.classList.add('disabled');
  els.rail.querySelectorAll('.tool, .swatches button, .widths button, #deleteBtn').forEach(b => { b.disabled = true; });
  els.color.disabled = true;
  updateCropBar();
  updateButtons();
  render();
}

function exitCropMode() {
  if (!state.cropMode) return;
  state.cropMode = false;
  state.crop = null;
  if (pointer && pointer.kind === 'crop') pointer = null;
  els.viewport.dataset.tool = state.tool;
  els.viewport.style.cursor = '';
  els.cropBtn.classList.remove('active');
  els.rail.classList.remove('disabled');
  els.rail.querySelectorAll('.tool, .swatches button, .widths button').forEach(b => { b.disabled = false; });
  els.color.disabled = false;
  updateCropBar();
  updateButtons();
  render();
}

function updateCropBar() {
  els.cropBar.hidden = !state.cropMode;
  if (!state.cropMode) return;
  const c = state.crop;
  const valid = !!c && c.w >= 2 && c.h >= 2;
  els.cropInfo.textContent = valid
    ? `Seçim: ${Math.round(c.w)} × ${Math.round(c.h)} px`
    : 'Kırpmak istediğiniz alanı sürükleyerek seçin';
  els.cropApply.disabled = !valid || state.busy;
  els.cropDownload.disabled = !valid || state.busy;
}

/** Integer crop rect clamped to the image, or null if too small. */
function cropRectInt() {
  const c = state.crop;
  if (!c) return null;
  const x = Math.round(clampX(c.x)), y = Math.round(clampY(c.y));
  const w = Math.round(clampX(c.x + c.w)) - x, h = Math.round(clampY(c.y + c.h)) - y;
  return w >= 2 && h >= 2 ? { x, y, w, h } : null;
}

function applyCrop() {
  const c = cropRectInt();
  if (!c) return;
  const canvas = document.createElement('canvas');
  canvas.width = c.w;
  canvas.height = c.h;
  canvas.getContext('2d', { alpha: false }).drawImage(state.base, c.x, c.y, c.w, c.h, 0, 0, c.w, c.h);
  state.annotations.forEach(a => translate(a, -c.x, -c.y));
  exitCropMode();
  setBase(canvas);
  pushHistory();
  state.zoom = fitZoom();
  applyZoomSize();
  els.viewport.scrollLeft = 0;
  els.viewport.scrollTop = 0;
  render();
  toast(`Görüntü kırpıldı: ${c.w} × ${c.h} px (Ctrl+Z ile geri alabilirsiniz)`, 'success');
}

function onCropPointerDown(e, p) {
  const hit = cropHitTest(p);
  const c = state.crop;
  if (hit === 'new') {
    const x = clampX(p.x), y = clampY(p.y);
    state.crop = { x, y, w: 0, h: 0 };
    pointer = { kind: 'crop', mode: 'new', start: { x, y } };
  } else if (hit === 'move') {
    pointer = { kind: 'crop', mode: 'move', start: p, orig: { ...c } };
  } else {
    pointer = { kind: 'crop', mode: 'resize', handle: hit, orig: { l: c.x, t: c.y, r: c.x + c.w, b: c.y + c.h } };
  }
  updateCropBar();
  render();
}

function onCropPointerMove(e, p) {
  const x = clampX(p.x), y = clampY(p.y);
  if (pointer.mode === 'new') {
    let ex = x, ey = y;
    const s = pointer.start;
    if (e.shiftKey) {
      const side = Math.min(Math.max(Math.abs(x - s.x), Math.abs(y - s.y)));
      ex = clampX(s.x + Math.sign(x - s.x || 1) * side);
      ey = clampY(s.y + Math.sign(y - s.y || 1) * side);
    }
    state.crop = normRect(s.x, s.y, ex, ey);
  } else if (pointer.mode === 'move') {
    const o = pointer.orig;
    state.crop = {
      x: Math.max(0, Math.min(imgW() - o.w, o.x + p.x - pointer.start.x)),
      y: Math.max(0, Math.min(imgH() - o.h, o.y + p.y - pointer.start.y)),
      w: o.w, h: o.h
    };
  } else {
    let { l, t, r, b } = pointer.orig;
    const h = pointer.handle;
    if (h.includes('w')) l = x;
    if (h.includes('e')) r = x;
    if (h.includes('n')) t = y;
    if (h.includes('s')) b = y;
    state.crop = normRect(l, t, r, b);
  }
  updateCropBar();
  render();
}

function onCropPointerUp() {
  const c = state.crop;
  if (c && (c.w < 3 / displayScale() || c.h < 3 / displayScale())) state.crop = null;
  updateCropBar();
  render();
}

function updateCropCursor(p) {
  const hit = cropHitTest(p);
  els.viewport.style.cursor = hit === 'move' ? 'move' : hit === 'new' ? 'crosshair' : HANDLE_CURSOR[hit];
}

// ---------------------------------------------------------------- text
function openText(clientX, clientY) {
  commitText();
  const p = clientToImage(clientX, clientY);
  const size = fontPx();
  const s = displayScale();
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'text-input';
  input.placeholder = 'Metin yazın…';
  input.spellcheck = false;
  const top = p.y - size * 0.6; // centre the line on the click
  const wr = els.workspace.getBoundingClientRect();
  const r = state.base.getBoundingClientRect();
  input.style.left = `${r.left - wr.left + p.x * s}px`;
  input.style.top = `${r.top - wr.top + top * s}px`;
  input.style.fontSize = `${size * s}px`;
  input.style.height = `${size * 1.2 * s + 4}px`;
  input.style.color = state.color;
  const fit = () => { input.style.width = `${Math.max(80, (measureText(input.value || input.placeholder, size).w + size) * s)}px`; };
  fit();
  input.addEventListener('input', fit);
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commitText(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelText(); }
  });
  input.addEventListener('blur', () => commitText());
  els.workspace.appendChild(input);
  textEditor = { input, x: p.x, y: top, size };
  setTimeout(() => input.focus(), 0);
}
function commitText() {
  if (!textEditor) return;
  const { input, x, y, size } = textEditor;
  const text = input.value.trim();
  textEditor = null;
  input.remove();
  if (!text) return;
  const m = measureText(text, size);
  addAnnotation({ id: newId(), type: 'text', x, y, text, color: state.color, size, w: m.w, h: m.h });
}
function cancelText() {
  if (!textEditor) return;
  textEditor.input.remove();
  textEditor = null;
}

// ---------------------------------------------------------------- pointer interaction
function onPointerDown(e) {
  if (!state.ready || e.button !== 0 || state.busy) return;
  // ignore clicks on the scrollbars
  const vr = els.viewport.getBoundingClientRect();
  if (e.clientX - vr.left > els.viewport.clientWidth || e.clientY - vr.top > els.viewport.clientHeight) return;
  const p = clientToImage(e.clientX, e.clientY);

  if (state.cropMode) {
    els.viewport.focus({ preventScroll: true });
    onCropPointerDown(e, p);
    els.viewport.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  const tool = state.tool;
  if (tool === 'text') {
    e.preventDefault();
    if (textEditor) { commitText(); return; }
    if (insideImage(p)) openText(e.clientX, e.clientY);
    return;
  }
  commitText();
  els.viewport.focus({ preventScroll: true });

  if (tool === 'select') {
    const hit = hitTest(state.annotations, p.x, p.y, 6 / displayScale());
    if (hit) {
      state.selectedId = hit.id;
      pointer = { kind: 'move', start: p, item: hit, orig: cloneAnnotations([hit])[0], moved: false };
    } else {
      state.selectedId = null;
      pointer = { kind: 'pan', sx: e.clientX, sy: e.clientY, sl: els.viewport.scrollLeft, st: els.viewport.scrollTop };
      els.viewport.classList.add('panning');
    }
    updateButtons();
    render();
  } else {
    if (!insideImage(p)) return; // drawing starts only on the image
    const x = p.x, y = p.y;
    const id = newId();
    const color = state.color;
    const width = strokePx();
    switch (tool) {
      case 'rect': state.draft = { id, type: 'rect', x, y, w: 0, h: 0, color, width }; break;
      case 'highlight': state.draft = { id, type: 'highlight', x, y, w: 0, h: 0, color }; break;
      case 'blur': state.draft = { id, type: 'blur', x, y, w: 0, h: 0, block: blurBlockPx() }; break;
      case 'arrow': state.draft = { id, type: 'arrow', x1: x, y1: y, x2: x, y2: y, color, width }; break;
      case 'pen': state.draft = { id, type: 'pen', points: [x, y], color, width }; break;
      default: return;
    }
    pointer = { kind: 'draw', tool, start: { x, y } };
  }
  els.viewport.setPointerCapture(e.pointerId);
  e.preventDefault();
}

function onPointerMove(e) {
  if (!state.ready) return;
  if (!pointer) {
    const p = clientToImage(e.clientX, e.clientY);
    if (state.cropMode) updateCropCursor(p);
    else if (state.tool === 'select') {
      els.viewport.classList.toggle('over-item', !!hitTest(state.annotations, p.x, p.y, 6 / displayScale()));
    }
    return;
  }
  if (pointer.kind === 'pan') {
    els.viewport.scrollLeft = pointer.sl - (e.clientX - pointer.sx);
    els.viewport.scrollTop = pointer.st - (e.clientY - pointer.sy);
    return;
  }
  const p = clientToImage(e.clientX, e.clientY);
  if (pointer.kind === 'crop') { onCropPointerMove(e, p); return; }
  if (pointer.kind === 'move') {
    const dx = p.x - pointer.start.x, dy = p.y - pointer.start.y;
    const fresh = translate(cloneAnnotations([pointer.orig])[0], dx, dy);
    Object.assign(pointer.item, fresh);
    pointer.moved = pointer.moved || Math.abs(dx) + Math.abs(dy) > 0.5;
    render();
    return;
  }
  // draw
  let x = clampX(p.x), y = clampY(p.y);
  const s = pointer.start;
  const d = state.draft;
  if (!d) return;
  if (e.shiftKey && (pointer.tool === 'rect' || pointer.tool === 'highlight' || pointer.tool === 'blur')) {
    const side = Math.max(Math.abs(x - s.x), Math.abs(y - s.y));
    x = s.x + Math.sign(x - s.x || 1) * side;
    y = s.y + Math.sign(y - s.y || 1) * side;
  }
  switch (pointer.tool) {
    case 'rect': case 'highlight': case 'blur':
      Object.assign(d, normRect(s.x, s.y, x, y));
      break;
    case 'arrow':
      if (e.shiftKey) { // snap to 45°
        const ang = Math.round(Math.atan2(y - s.y, x - s.x) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(x - s.x, y - s.y);
        x = s.x + Math.cos(ang) * len; y = s.y + Math.sin(ang) * len;
      }
      d.x2 = x; d.y2 = y;
      break;
    case 'pen': {
      const pts = d.points;
      const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
      if (Math.hypot(x - lx, y - ly) >= 1.5 / displayScale()) pts.push(x, y);
      break;
    }
  }
  render();
}

function onPointerUp(e) {
  if (!pointer) return;
  const ptr = pointer;
  pointer = null;
  try { els.viewport.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  els.viewport.classList.remove('panning');
  if (ptr.kind === 'crop') { onCropPointerUp(); return; }
  if (ptr.kind === 'move') { if (ptr.moved) pushHistory(); return; }
  if (ptr.kind !== 'draw') return;
  const minSize = 3 / displayScale();
  const d = state.draft;
  state.draft = null;
  if (!d) return;
  switch (ptr.tool) {
    case 'rect': case 'highlight': case 'blur':
      if (d.w >= minSize && d.h >= minSize) addAnnotation(d); else render();
      break;
    case 'arrow':
      if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) >= minSize * 2) addAnnotation(d); else render();
      break;
    case 'pen':
      addAnnotation(d);
      break;
  }
}

// ---------------------------------------------------------------- export
/** Flatten base + annotations (optionally only a region) into a new OffscreenCanvas at full resolution. */
function flatten(region) {
  const rg = region || { x: 0, y: 0, w: imgW(), h: imgH() };
  const out = new OffscreenCanvas(rg.w, rg.h);
  const ctx = out.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, rg.w, rg.h);
  ctx.translate(-rg.x, -rg.y);
  ctx.drawImage(state.base, 0, 0);
  drawAnnotations(ctx, state.annotations, state.base);
  return out;
}

function makeFilename(ext, suffix = '') {
  const r = state.record;
  const name = buildFilename(state.settings.filenameTemplate, {
    url: r.url, title: r.title, mode: r.mode, date: new Date(r.createdAt || Date.now())
  });
  return `${name}${suffix}.${ext}`;
}

async function downloadBlob(blob, ext, suffix) {
  const url = URL.createObjectURL(blob);
  const filename = makeFilename(ext, suffix);
  try {
    await chrome.downloads.download({ url, filename, saveAs: !!state.settings.saveAs });
    toast(`Kaydedildi: ${filename}`, 'success');
  } catch (err) {
    if (/cancel/i.test(errMsg(err))) toast('Kaydetme iptal edildi.', 'info');
    else throw err;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

const defaultFormat = () => (state.settings.format === 'jpeg' ? 'jpeg' : state.settings.format === 'pdf' ? 'pdf-fit' : 'png');

async function encode(canvas, kind) {
  const q = Number(state.settings.jpegQuality) || 0.92;
  if (kind === 'png') return { blob: await canvasToBlob(canvas, 'png'), ext: 'png' };
  if (kind === 'jpeg') return { blob: await canvasToBlob(canvas, 'jpeg', q), ext: 'jpg' };
  return { blob: await canvasToPdfBlob(canvas, { quality: q, pageSize: kind === 'pdf-a4' ? 'a4' : 'fit' }), ext: 'pdf' };
}

const BUSY_LABEL = { png: 'PNG hazırlanıyor…', jpeg: 'JPEG hazırlanıyor…', 'pdf-fit': 'PDF oluşturuluyor…', 'pdf-a4': 'PDF (A4) oluşturuluyor…' };

async function saveImage(kind, region, suffix = '') {
  setBusy(BUSY_LABEL[kind] || 'İşleniyor…');
  await nextFrame();
  try {
    const flat = flatten(region);
    const { blob, ext } = await encode(flat, kind);
    flat.width = flat.height = 0;
    await downloadBlob(blob, ext, suffix);
  } catch (err) {
    console.error(err);
    toast(`Kaydedilemedi: ${errMsg(err)}`, 'error', 6000);
  } finally {
    setBusy(null);
  }
}

function closeSaveMenu() {
  els.saveMenu.hidden = true;
  els.saveMenuBtn.setAttribute('aria-expanded', 'false');
}

async function runExport(kind) {
  if (!state.ready || state.busy) return;
  closeSaveMenu();
  commitText();
  exitCropMode();
  if (kind === 'clipboard') return copyToClipboard();
  if (kind === 'print') return printImage();
  if (kind === 'default') kind = defaultFormat();
  if (kind === 'pdf') kind = 'pdf-fit';
  return saveImage(kind);
}

async function downloadSelection() {
  const c = cropRectInt();
  if (!c || state.busy) return;
  await saveImage(defaultFormat(), c, '-secim');
}

async function copyToClipboard() {
  setBusy('Panoya kopyalanıyor…');
  try {
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') throw new Error('Tarayıcı pano API\'sini desteklemiyor.');
    // Pass a promise so the user activation is not lost while encoding.
    const blobPromise = (async () => {
      await nextFrame();
      const f = flatten();
      const b = await canvasToBlob(f, 'png');
      f.width = f.height = 0;
      return b;
    })();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })]);
    toast('Görüntü panoya kopyalandı.', 'success');
  } catch (err) {
    console.error(err);
    toast(`Panoya kopyalanamadı: ${errMsg(err)}`, 'error', 6000);
  } finally {
    setBusy(null);
  }
}

let printUrl = null;
async function printImage() {
  setBusy('Yazdırma hazırlanıyor…');
  try {
    await nextFrame();
    const f = flatten();
    const blob = await canvasToBlob(f, 'png');
    f.width = f.height = 0;
    if (printUrl) URL.revokeObjectURL(printUrl);
    printUrl = URL.createObjectURL(blob);
    els.printImg.src = printUrl;
    await els.printImg.decode();
    setBusy(null);
    window.print();
  } catch (err) {
    console.error(err);
    toast(`Yazdırılamadı: ${errMsg(err)}`, 'error', 6000);
    setBusy(null);
  }
}
window.addEventListener('afterprint', () => {
  if (printUrl) { els.printImg.removeAttribute('src'); URL.revokeObjectURL(printUrl); printUrl = null; }
});

// ---------------------------------------------------------------- keyboard
function onKeyDown(e) {
  if (textEditor && e.target === textEditor.input) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (!state.ready) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();

  if (mod) {
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
    else if (k === 's') { e.preventDefault(); runExport('default'); }
    else if (k === 'c' && !String(window.getSelection() || '')) { e.preventDefault(); runExport('clipboard'); }
    else if (k === 'p') { e.preventDefault(); runExport('print'); }
    else if (k === '=' || k === '+') { e.preventDefault(); zoomStep(1); }
    else if (k === '-') { e.preventDefault(); zoomStep(-1); }
    else if (k === '0') { e.preventDefault(); zoomFit(); }
    else if (k === '1') { e.preventDefault(); setZoom(1); }
    return;
  }
  if (e.altKey) return;

  if (k === 'escape') {
    if (!els.saveMenu.hidden) closeSaveMenu();
    else if (state.cropMode) exitCropMode();
    else if (pointer && state.draft) { state.draft = null; pointer = null; render(); }
    else if (state.selectedId) { state.selectedId = null; updateButtons(); render(); }
    return;
  }
  if (state.cropMode) {
    if (k === 'enter') { e.preventDefault(); applyCrop(); }
    return; // drawing shortcuts are disabled in crop mode
  }
  if ((k === 'delete' || k === 'backspace') && state.selectedId) { e.preventDefault(); deleteSelected(); return; }
  if (k === 'c') { e.preventDefault(); enterCropMode(); return; }
  const tools = { v: 'select', r: 'rect', a: 'arrow', p: 'pen', t: 'text', h: 'highlight', b: 'blur' };
  if (tools[k]) { e.preventDefault(); setTool(tools[k]); }
}

// ---------------------------------------------------------------- wiring
function wireUi() {
  document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
  document.querySelectorAll('[data-export]').forEach(b => b.addEventListener('click', () => runExport(b.dataset.export)));
  els.saveMenuBtn.addEventListener('click', e => {
    e.stopPropagation();
    const open = els.saveMenu.hidden;
    els.saveMenu.hidden = !open;
    els.saveMenuBtn.setAttribute('aria-expanded', String(open));
    if (open) els.saveMenu.querySelector('button')?.focus();
  });
  document.addEventListener('click', e => {
    if (!els.saveMenu.hidden && !els.saveMenu.contains(e.target)) closeSaveMenu();
  });
  els.cropBtn.addEventListener('click', () => (state.cropMode ? exitCropMode() : enterCropMode()));
  els.cropApply.addEventListener('click', applyCrop);
  els.cropCancel.addEventListener('click', exitCropMode);
  els.cropDownload.addEventListener('click', downloadSelection);

  els.color.addEventListener('input', () => setColor(els.color.value));
  els.swatches.addEventListener('click', e => { const c = e.target.dataset && e.target.dataset.color; if (c) setColor(c); });
  els.widths.addEventListener('click', e => {
    const b = e.target.closest('button[data-width]');
    if (b) setWidth(Number(b.dataset.width));
  });
  els.undoBtn.addEventListener('click', undo);
  els.redoBtn.addEventListener('click', redo);
  els.deleteBtn.addEventListener('click', deleteSelected);
  $('zoomIn').addEventListener('click', () => zoomStep(1));
  $('zoomOut').addEventListener('click', () => zoomStep(-1));
  $('zoomFit').addEventListener('click', zoomFit);
  $('zoom100').addEventListener('click', () => setZoom(1));

  const vp = els.viewport;
  vp.addEventListener('pointerdown', onPointerDown);
  vp.addEventListener('pointermove', onPointerMove);
  vp.addEventListener('pointerup', onPointerUp);
  vp.addEventListener('pointercancel', onPointerUp);
  vp.addEventListener('scroll', () => { if (textEditor) commitText(); render(); }, { passive: true });
  vp.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey) || !state.ready) return;
    e.preventDefault();
    // trackpad pinch sends small deltas; scale smoothly
    const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
    setZoom(state.zoom * factor, e.clientX, e.clientY);
  }, { passive: false });
  new ResizeObserver(() => render()).observe(vp);
  window.addEventListener('keydown', onKeyDown);
  // Re-layout when moving between screens with a different DPR.
  matchMedia(`(resolution: ${screenDpr()}dppx)`).addEventListener('change', () => { if (state.base) { applyZoomSize(); render(); } });
}

// ---------------------------------------------------------------- init
async function init() {
  wireUi();
  setTool('select');
  setColor(state.color);
  setWidth(state.width);
  setExportEnabled(false);

  const id = new URLSearchParams(location.search).get('id');
  if (!id) {
    showError('Gösterilecek ekran görüntüsü yok',
      'Bu sayfa bir yakalama yapıldıktan sonra otomatik olarak açılır. Araç çubuğundaki FullSS simgesine tıklayarak yeni bir ekran görüntüsü alın.', 'empty');
    return;
  }
  try {
    state.settings = await getSettings();
  } catch (err) {
    console.warn('Ayarlar okunamadı, varsayılanlar kullanılıyor.', err);
  }
  const def = defaultFormat();
  els.saveFmt.textContent = FORMAT_LABEL[def.startsWith('pdf') ? 'pdf' : def];
  els.saveMenu.querySelectorAll('[data-export]').forEach(b => b.classList.toggle('is-default', b.dataset.export === def));

  let record;
  try {
    record = await getCapture(id);
  } catch (err) {
    showError('Yakalama okunamadı', errMsg(err));
    return;
  }
  if (!record) {
    showError('Yakalama bulunamadı',
      'Bu ekran görüntüsü artık mevcut değil. Kayıtlar 24 saat sonra otomatik olarak silinir. Lütfen sayfayı yeniden yakalayın.');
    return;
  }
  state.record = record;
  document.title = `${record.title || 'Ekran görüntüsü'} – FullSS`;
  els.metaTitle.textContent = record.title || 'Başlıksız sayfa';
  els.metaTitle.title = record.title || '';
  els.metaUrl.textContent = record.url || '';
  els.metaUrl.title = record.url || '';
  if (/^https?:/i.test(record.url || '')) els.metaUrl.href = record.url;
  else els.metaUrl.removeAttribute('href');

  const n = record.tiles ? record.tiles.length : 0;
  els.loadingText.textContent = `${n} parça birleştiriliyor…`;
  await nextFrame();
  let stitched;
  try {
    stitched = await stitchCapture(record);
  } catch (err) {
    console.error(err);
    showError('Görüntü oluşturulamadı', errMsg(err));
    return;
  }

  // Copy into a DOM canvas (displayed and CSS-scaled for zooming).
  const canvas = document.createElement('canvas');
  canvas.width = stitched.width;
  canvas.height = stitched.height;
  canvas.getContext('2d', { alpha: false }).drawImage(stitched, 0, 0);
  stitched.width = stitched.height = 0;

  const fullW = Math.round((record.totalWidth || canvas.width) * (record.dpr || 1));
  state.unitScale = Math.max(1, canvas.width / Math.max(1, record.totalWidth || canvas.width));
  setBase(canvas);
  history.stack = [];
  history.index = -1;
  pushHistory();

  els.loading.hidden = true;
  state.ready = true;
  setExportEnabled(true);
  state.zoom = fitZoom();
  applyZoomSize();
  els.viewport.scrollTop = 0;
  els.viewport.focus({ preventScroll: true });
  render();

  if (canvas.width < fullW - 1) {
    toast(`Sayfa çok büyük olduğu için görüntü %${Math.round(canvas.width / fullW * 100)} oranında küçültüldü.`, 'info', 6000);
  }
}

init().catch(err => {
  console.error(err);
  showError('Beklenmeyen hata', errMsg(err));
});
