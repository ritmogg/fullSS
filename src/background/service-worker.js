// FullSS service worker (ES module). See CONTRACT.md section 3.
import { MODE, MSG, getSettings } from '../shared/constants.js';
import { putCapture, pruneCaptures, newCaptureId } from '../shared/db.js';
import { buildFilename } from '../shared/filename.js';
import { stitchCapture, canvasToBlob, blobToDataUrl } from '../shared/stitch.js';
import { canvasToPdfBlob } from '../shared/pdf.js';
import './recorder.js';

// ---------------------------------------------------------------------------
// Constants / state
// ---------------------------------------------------------------------------
const AGENT_FILE = 'src/content/capture-agent.js';
const OVERLAY_FILE = 'src/content/selection-overlay.js';
const EDITOR_PAGE = 'src/editor/editor.html';

const MIN_CAPTURE_INTERVAL_MS = 550;
const CAPTURE_RETRIES = 6;
const SELECTION_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_FRAMES = 600;
const BADGE_COLOR = '#1a73e8';
const BADGE_ERR_COLOR = '#d93025';

const MENU_ROOT = 'fullss-root';
const MENU_TO_MODE = {
  'fullss-full': MODE.FULL,
  'fullss-visible': MODE.VISIBLE,
  'fullss-selection': MODE.SELECTION
};
const COMMAND_TO_MODE = {
  'capture-full': MODE.FULL,
  'capture-visible': MODE.VISIBLE,
  'capture-selection': MODE.SELECTION
};

const ERR = {
  busy: 'Başka bir ekran görüntüsü işlemi sürüyor. Lütfen bitmesini bekleyin.',
  noTab: 'Etkin sekme bulunamadı.',
  restricted: 'Bu sayfanın ekran görüntüsü alınamıyor (tarayıcı, mağaza veya PDF görüntüleyici sayfası).',
  inject: 'Sayfaya erişilemedi; bu sayfada ekran görüntüsü alınamıyor.',
  agent: 'Yakalama betiği sayfada çalışmadı.',
  tabChanged: 'Yakalama sırasında sekme değişti. Lütfen yakalama bitene kadar sekmeyi açık tutun.',
  tabClosed: 'Sekme kapatıldı veya başka bir sayfaya geçildi.',
  selCancel: 'Seçim iptal edildi.',
  selTimeout: 'Seçim zaman aşımına uğradı.',
  selInvalid: 'Seçilen alan geçersiz veya sayfanın dışında.',
  capture: 'Ekran görüntüsü alınamadı.',
  save: 'Görüntü kaydedilemedi.',
  badMode: 'Geçersiz yakalama modu.'
};

class CaptureError extends Error {
  constructor(message, { cancelled = false } = {}) {
    super(message);
    this.cancelled = cancelled;
  }
}

const state = {
  busy: false,
  captureId: null,
  progress: { done: 0, total: 0 }
};

let lastCaptureAt = 0;
let pendingSelection = null; // { tabId, resolve, reject, timer }
let keepAliveTimer = null;

// ---------------------------------------------------------------------------
// Listeners (registered synchronously at top level)
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  pruneCaptures().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  pruneCaptures().catch(() => {});
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
});

chrome.commands.onCommand.addListener((command, tab) => {
  const mode = COMMAND_TO_MODE[command];
  if (!mode) return;
  startCapture(mode, tab).catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const mode = MENU_TO_MODE[info.menuItemId];
  if (!mode) return;
  startCapture(mode, tab).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case MSG.START_CAPTURE:
      startCapture(msg.mode, msg.tabId != null ? { id: msg.tabId } : null)
        .then(sendResponse, e => sendResponse({ ok: false, error: e?.message || ERR.capture }));
      return true;
    case MSG.GET_STATUS:
      sendResponse({ busy: state.busy, progress: { ...state.progress } });
      return false;
    case MSG.SELECTION_DONE:
    case MSG.SELECTION_CANCEL:
      handleSelectionMessage(msg, sender);
      return false;
    default:
      return false;
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  if (pendingSelection && pendingSelection.tabId === tabId) finishSelection(new CaptureError(ERR.tabClosed));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (pendingSelection && pendingSelection.tabId === tabId && changeInfo.status === 'loading') {
    finishSelection(new CaptureError(ERR.tabClosed));
  }
});

// ---------------------------------------------------------------------------
// Context menus
// ---------------------------------------------------------------------------
function setupContextMenus() {
  const contexts = ['page', 'frame', 'selection', 'link', 'image', 'editable', 'video', 'audio'];
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const create = props => chrome.contextMenus.create(props, () => void chrome.runtime.lastError);
    create({ id: MENU_ROOT, title: 'FullSS ile ekran görüntüsü al', contexts });
    create({ id: 'fullss-full', parentId: MENU_ROOT, title: 'Tüm sayfa', contexts });
    create({ id: 'fullss-visible', parentId: MENU_ROOT, title: 'Görünen alan', contexts });
    create({ id: 'fullss-selection', parentId: MENU_ROOT, title: 'Seçili alan', contexts });
  });
}

// ---------------------------------------------------------------------------
// Selection handling
// ---------------------------------------------------------------------------
function handleSelectionMessage(msg, sender) {
  if (!pendingSelection) return;
  if (!sender.tab || sender.tab.id !== pendingSelection.tabId) return;
  if (msg.type === MSG.SELECTION_CANCEL) {
    finishSelection(new CaptureError(ERR.selCancel, { cancelled: true }));
    return;
  }
  const r = msg.rect;
  const ok = r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
  finishSelection(ok ? null : new CaptureError(ERR.selInvalid), ok ? r : undefined);
}

function finishSelection(error, rect) {
  const p = pendingSelection;
  if (!p) return;
  pendingSelection = null;
  clearTimeout(p.timer);
  if (error) p.reject(error);
  else p.resolve(rect);
}

function waitForSelection(tabId) {
  if (pendingSelection) finishSelection(new CaptureError(ERR.selCancel, { cancelled: true }));
  return new Promise((resolve, reject) => {
    pendingSelection = {
      tabId, resolve, reject,
      timer: setTimeout(() => finishSelection(new CaptureError(ERR.selTimeout)), SELECTION_TIMEOUT_MS)
    };
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));

function isRestrictedUrl(url) {
  if (!url) return false; // unknown: try, injection errors are handled
  const u = url.toLowerCase();
  if (/^(chrome|edge|brave|opera|vivaldi|about|view-source|devtools|chrome-extension|chrome-untrusted|chrome-search|extension|moz-extension|data|javascript|blob):/.test(u)) {
    return true;
  }
  if (/^https?:\/\/chrome\.google\.com\/webstore/.test(u)) return true;
  if (/^https?:\/\/chromewebstore\.google\.com/.test(u)) return true;
  if (/^https?:\/\/microsoftedge\.microsoft\.com\/addons/.test(u)) return true;
  // Chrome's built-in PDF viewer (content scripts cannot run there)
  if (/\.pdf([?#]|$)/.test(u)) return true;
  return false;
}

async function resolveTab(tabHint) {
  if (tabHint && tabHint.id != null && tabHint.id >= 0) {
    try { return await chrome.tabs.get(tabHint.id); } catch { /* fall through */ }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function injectFile(tabId, file) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
  } catch (e) {
    console.warn('[FullSS] inject failed', e);
    throw new CaptureError(ERR.inject);
  }
}

async function runInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return results && results[0] ? results[0].result : undefined;
}

async function agent(tabId, cmd, arg = null) {
  let res;
  try {
    res = await chrome.scripting.executeScript({
      target: { tabId },
      func: (c, a) => {
        if (!window.__fullss || typeof window.__fullss[c] !== 'function') {
          return { __fullssError: 'missing' };
        }
        return Promise.resolve(window.__fullss[c](a)).then(v => (v === undefined ? null : v));
      },
      args: [cmd, arg]
    });
  } catch (e) {
    console.warn(`[FullSS] agent.${cmd} failed`, e);
    throw new CaptureError(ERR.agent);
  }
  const r = res && res[0] ? res[0].result : undefined;
  if (r && r.__fullssError) throw new CaptureError(ERR.agent);
  return r;
}

async function getWindowMetrics(tabId) {
  try {
    return await runInTab(tabId, () => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY
    }));
  } catch {
    return null;
  }
}

async function ensureTabActive(tabId) {
  let t;
  try { t = await chrome.tabs.get(tabId); } catch { throw new CaptureError(ERR.tabClosed); }
  if (!t.active) throw new CaptureError(ERR.tabChanged);
  return t;
}

// captureVisibleTab with throttling (>= 550 ms between calls) and quota retry.
async function captureFrame(tabId, windowId) {
  let lastErr;
  for (let attempt = 0; attempt < CAPTURE_RETRIES; attempt++) {
    await ensureTabActive(tabId);
    const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCaptureAt = Date.now();
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      lastCaptureAt = Date.now();
      if (!dataUrl) throw new Error('empty capture');
      return dataUrl;
    } catch (e) {
      lastErr = e;
      const m = String(e?.message || e);
      if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(m)) {
        await sleep(600 * (attempt + 1));
        continue;
      }
      if (/dragging|cannot be edited right now|user may be dragging/i.test(m)) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      console.warn('[FullSS] captureVisibleTab failed', e);
      throw new CaptureError(/permission|cannot be scripted|chrome:\/\//i.test(m) ? ERR.restricted : ERR.capture);
    }
  }
  console.warn('[FullSS] captureVisibleTab retries exhausted', lastErr);
  throw new CaptureError(ERR.capture);
}

async function dataUrlToBlob(dataUrl) {
  return (await fetch(dataUrl)).blob();
}

async function measureDpr(blob, cssWidth, fallback) {
  if (cssWidth > 0) {
    try {
      const bmp = await createImageBitmap(blob);
      const w = bmp.width;
      bmp.close?.();
      if (w > 0) return w / cssWidth;
    } catch { /* ignore */ }
  }
  return fallback > 0 ? fallback : 1;
}

function intersect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.width, b.x + b.width);
  const btm = Math.min(a.y + a.height, b.y + b.height);
  if (r <= x || btm <= y) return null;
  return { x, y, width: r - x, height: btm - y };
}

// Integer-align a rect outward (floor start, ceil end).
function alignRect(r) {
  const x = Math.floor(r.x), y = Math.floor(r.y);
  return { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
}

// ---------------------------------------------------------------------------
// Badge / progress
// ---------------------------------------------------------------------------
function setProgress(done, total) {
  state.progress = { done: Math.min(done, total), total };
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR }).catch(() => {});
  chrome.action.setBadgeText({ text: `${pct}%` }).catch(() => {});
  chrome.runtime.sendMessage({ type: MSG.PROGRESS, captureId: state.captureId, done: state.progress.done, total })
    .catch(() => {});
}

function clearBadge() {
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
}

function showErrorBadge() {
  chrome.action.setBadgeBackgroundColor({ color: BADGE_ERR_COLOR }).catch(() => {});
  chrome.action.setBadgeText({ text: 'ERR' }).catch(() => {});
  setTimeout(() => { if (!state.busy) clearBadge(); }, 3000);
}

function startKeepAlive() {
  stopKeepAlive();
  // Extension API calls reset the SW idle timer (selection may take > 30 s).
  keepAliveTimer = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

// ---------------------------------------------------------------------------
// Capture orchestration
// ---------------------------------------------------------------------------
async function startCapture(mode, tabHint) {
  if (![MODE.FULL, MODE.VISIBLE, MODE.SELECTION].includes(mode)) {
    return { ok: false, error: ERR.badMode };
  }
  if (state.busy) return { ok: false, error: ERR.busy };
  state.busy = true;
  state.captureId = newCaptureId();
  state.progress = { done: 0, total: 0 };
  startKeepAlive();
  let failed = false;
  try {
    const tab = await resolveTab(tabHint);
    if (!tab) throw new CaptureError(ERR.noTab);
    if (isRestrictedUrl(tab.url || tab.pendingUrl)) throw new CaptureError(ERR.restricted);
    const settings = await getSettings();
    const captureId = state.captureId;

    const record = await captureTab(tab, mode, settings, captureId);
    await putCapture(record);

    if (settings.openEditor) {
      const url = chrome.runtime.getURL(`${EDITOR_PAGE}?id=${encodeURIComponent(captureId)}`);
      const props = { url, openerTabId: tab.id, windowId: tab.windowId };
      if (typeof tab.index === 'number') props.index = tab.index + 1;
      await chrome.tabs.create(props);
    } else {
      await downloadRecord(record, settings);
    }
    return { ok: true, captureId };
  } catch (e) {
    const cancelled = e instanceof CaptureError && e.cancelled;
    if (!cancelled) {
      failed = true;
      console.warn('[FullSS] capture failed', e);
    }
    const error = e instanceof CaptureError ? e.message : `${ERR.capture} ${e?.message || ''}`.trim();
    return cancelled ? { ok: false, error, cancelled: true } : { ok: false, error };
  } finally {
    if (pendingSelection) finishSelection(new CaptureError(ERR.selCancel, { cancelled: true }));
    stopKeepAlive();
    state.busy = false;
    state.progress = { done: 0, total: 0 };
    if (failed) showErrorBadge();
    else clearBadge();
  }
}

async function captureTab(tab, mode, settings, captureId) {
  const tabId = tab.id;
  await injectFile(tabId, AGENT_FILE);
  try {
    const info = await agent(tabId, 'prepare', { hideScrollbars: !!settings.hideScrollbars });
    if (!info || !info.clipRect) throw new CaptureError(ERR.agent);

    let selRect = null;
    if (mode === MODE.SELECTION) {
      const wait = waitForSelection(tabId);
      try {
        await injectFile(tabId, OVERLAY_FILE);
      } catch (e) {
        finishSelection(e);
      }
      selRect = await wait;
    }

    const base = {
      id: captureId,
      createdAt: Date.now(),
      mode,
      url: info.url || tab.url || '',
      title: info.title || tab.title || ''
    };

    const singleFrame = mode === MODE.VISIBLE || (mode === MODE.SELECTION && info.scroller !== 'window');
    const result = singleFrame
      ? await captureSingleFrame(tab, mode, info, selRect, settings)
      : await captureScrolling(tab, mode, info, selRect, settings);
    return { ...base, ...result };
  } finally {
    // Always restore (safe even if prepare failed half-way).
    try { await agent(tabId, 'restore'); } catch { /* tab may be gone */ }
  }
}

// VISIBLE (whole tab viewport) or SELECTION on element-scroller pages (rect relative to viewport).
async function captureSingleFrame(tab, mode, info, selRect, settings) {
  const tabId = tab.id;
  const metrics = await getWindowMetrics(tabId);
  const vw = metrics?.innerWidth || info.viewportWidth;
  const vh = metrics?.innerHeight || info.viewportHeight;
  const frameRect = { x: 0, y: 0, width: vw, height: vh };

  let target = frameRect;
  if (mode === MODE.SELECTION) {
    const wx = metrics?.scrollX || 0, wy = metrics?.scrollY || 0;
    const rel = alignRect({ x: selRect.x - wx, y: selRect.y - wy, width: selRect.width, height: selRect.height });
    target = intersect(rel, frameRect);
    if (!target) throw new CaptureError(ERR.selInvalid);
  }

  setProgress(0, 1);
  if (settings.captureDelayMs > 0) await sleep(settings.captureDelayMs);
  const dataUrl = await captureFrame(tabId, tab.windowId);
  const blob = await dataUrlToBlob(dataUrl);
  const dpr = await measureDpr(blob, vw, info.dpr);
  setProgress(1, 1);

  return {
    dpr,
    totalWidth: target.width,
    totalHeight: target.height,
    tiles: [{ blob, x: 0, y: 0, srcX: target.x, srcY: target.y, srcWidth: target.width, srcHeight: target.height }]
  };
}

// FULL, or SELECTION on window-scroller pages: scroll the scroller row by row / column by column.
async function captureScrolling(tab, mode, info, selRect, settings) {
  const tabId = tab.id;
  const clip = info.clipRect;
  const vw = Math.max(1, Math.floor(clip.width || info.viewportWidth));
  const vh = Math.max(1, Math.floor(clip.height || info.viewportHeight));
  const content = { x: 0, y: 0, width: Math.max(1, info.scrollWidth), height: Math.max(1, info.scrollHeight) };

  let target;
  if (mode === MODE.SELECTION) {
    target = intersect(alignRect(selRect), content);
    if (!target) throw new CaptureError(ERR.selInvalid);
  } else {
    target = { ...content };
  }
  const tRight = target.x + target.width;
  const tBottom = target.y + target.height;

  const metrics = await getWindowMetrics(tabId);
  const frameCssWidth = metrics?.innerWidth || 0;

  const estCols = Math.max(1, Math.ceil(target.width / vw));
  const estRows = Math.max(1, Math.ceil(target.height / vh));
  let total = Math.min(MAX_FRAMES, estCols * estRows);
  let done = 0;
  setProgress(0, total);

  const tiles = [];
  let dpr = 0;
  let fixedHidden = false;
  const delay = Math.max(0, Number(settings.captureDelayMs) || 0);

  let desiredY = target.y;
  let coveredY = target.y; // target is covered for y < coveredY
  let frames = 0;

  rows:
  while (coveredY < tBottom) {
    let desiredX = target.x;
    let coveredX = target.x;
    let rowCoveredY = coveredY;
    let rowTop = coveredY;

    while (coveredX < tRight) {
      if (frames >= MAX_FRAMES) break rows;
      const pos = await agent(tabId, 'scrollTo', { x: desiredX, y: desiredY });
      const ax = Number.isFinite(pos?.x) ? pos.x : desiredX;
      const ay = Number.isFinite(pos?.y) ? pos.y : desiredY;

      // Part of the content shown by this frame, in content coords.
      const visible = { x: ax, y: ay, width: vw, height: vh };
      // Only take what is not already covered (rows above, columns to the left).
      const need = { x: coveredX, y: rowTop, width: tRight - coveredX, height: tBottom - rowTop };
      const part = intersect(visible, need);

      if (part) {
        if (delay) await sleep(delay);
        const dataUrl = await captureFrame(tabId, tab.windowId);
        const blob = await dataUrlToBlob(dataUrl);
        if (!dpr) dpr = await measureDpr(blob, frameCssWidth, info.dpr);
        tiles.push({
          blob,
          x: part.x - target.x,
          y: part.y - target.y,
          srcX: clip.x + (part.x - ax),
          srcY: clip.y + (part.y - ay),
          srcWidth: part.width,
          srcHeight: part.height
        });
        frames++;
        if (frames === 1 && settings.hideFixedElements) {
          try { await agent(tabId, 'hideFixed'); fixedHidden = true; } catch { /* non fatal */ }
        }
      }
      done++;
      if (done > total) total = done;
      setProgress(done, total);

      const newCoveredX = part ? part.x + part.width : ax + vw;
      if (part) rowCoveredY = Math.max(rowCoveredY, part.y + part.height);
      if (newCoveredX <= coveredX) break; // no horizontal progress (cannot scroll further)
      coveredX = newCoveredX;
      desiredX = coveredX;
    }

    if (rowCoveredY <= coveredY) break; // no vertical progress
    coveredY = rowCoveredY;
    desiredY = coveredY;
  }

  if (fixedHidden) {
    try { await agent(tabId, 'showFixed'); } catch { /* restore() will also do it */ }
  }
  if (!tiles.length) throw new CaptureError(ERR.capture);

  return {
    dpr: dpr || info.dpr || 1,
    totalWidth: target.width,
    totalHeight: target.height,
    tiles
  };
}

// ---------------------------------------------------------------------------
// Direct download (settings.openEditor === false)
// ---------------------------------------------------------------------------
async function downloadRecord(record, settings) {
  try {
    const canvas = await stitchCapture(record);
    const format = ['png', 'jpeg', 'pdf'].includes(settings.format) ? settings.format : 'png';
    const quality = Number(settings.jpegQuality) || 0.92;
    let blob, ext;
    if (format === 'pdf') {
      blob = await canvasToPdfBlob(canvas, { quality });
      ext = 'pdf';
    } else if (format === 'jpeg') {
      blob = await canvasToBlob(canvas, 'jpeg', quality);
      ext = 'jpg';
    } else {
      blob = await canvasToBlob(canvas, 'png');
      ext = 'png';
    }
    const url = await blobToDataUrl(blob);
    const name = buildFilename(settings.filenameTemplate, {
      url: record.url, title: record.title, mode: record.mode, date: new Date(record.createdAt)
    });
    await chrome.downloads.download({ url, filename: `${name}.${ext}`, saveAs: !!settings.saveAs });
  } catch (e) {
    console.warn('[FullSS] download failed', e);
    throw new CaptureError(ERR.save);
  }
}
