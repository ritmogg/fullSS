// FullSS video recorder – service worker side (ES module, imported for side effects by
// service-worker.js). See VIDEO-CONTRACT.md "Message flow".
// All listeners are registered synchronously at module top level. Only MSG.REC_* messages and the
// internal engine messages (target:'sw') are handled; everything else returns false.
//
// Engines: tab mode records in the offscreen document (target 'offscreen'); screen mode records in an
// extension popup window (src/recorder/screen.html, target 'screen') because getDisplayMedia needs a
// visible page with a user gesture. Both answer the same OFF.* commands.
import { MSG, REC_MODE, REC_STATUS, getSettings } from '../shared/constants.js';
import { getRecording, putRecording, getChunks, deleteRecording, pruneRecordings } from '../shared/db.js';
import {
  OFF, TARGET_OFFSCREEN, TARGET_SW, TARGET_SCREEN, OFFSCREEN_PATH, SCREEN_PATH, QUALITY
} from './rec-protocol.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const STORE_KEY = 'fullss:recState';
const OVERLAY_FILE = 'src/content/record-overlay.js';
const VIDEO_PAGE = 'src/video/video.html';
const PERMISSIONS_PAGE = 'src/permissions/permissions.html?for=mic';
const COUNTDOWN_FALLBACK_MS = 3500;
const BADGE_REC = '#d93025';
const BADGE_PAUSE = '#f29900';
const SCREEN_WIN = { width: 460, height: 340 };

const E = {
  busy: 'Zaten devam eden bir kayıt var.',
  noTab: 'Etkin sekme bulunamadı.',
  restricted: 'Bu sayfa kaydedilemiyor (tarayıcı, uzantı veya mağaza sayfası). Ekran modunu deneyebilirsiniz.',
  cancelled: 'İptal edildi',
  notInvoked: 'Sekme kaydı başlatılamadı. Uzantı simgesine tıklayıp kaydı oradan başlatın.',
  alreadyCaptured: 'Bu sekme zaten kaydediliyor veya paylaşılıyor.',
  tabCapture: 'Sekme yakalanamadı.',
  screenWindow: 'Ekran kaydı penceresi açılamadı.',
  offscreen: 'Kayıt bileşeni başlatılamadı.',
  mic: 'Mikrofon izni gerekiyor. Açılan sekmeden izin verip kaydı yeniden başlatın.',
  stream: 'Görüntü akışı alınamadı.',
  recorder: 'Kayıt başlatılamadı.',
  notRecording: 'Devam eden bir kayıt yok.',
  notStarted: 'Kayıt henüz başlamadı.',
  notPaused: 'Kayıt duraklatılmış değil.',
  save: 'Kayıt kaydedilemedi.',
  recError: 'Kayıt sırasında bir hata oluştu; kaydedilen kısım saklandı.'
};

class RecError extends Error {
  constructor(message, { cancelled = false } = {}) {
    super(message);
    this.cancelled = cancelled;
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const idleState = (error = null) => ({
  status: REC_STATUS.IDLE, recordingId: null, mode: null, tabId: null,
  elapsedMs: 0, startedAt: null, mic: false, error
});

let state = idleState();
let overlaySettings = { clickRings: true, cursorHighlight: false };
let starting = false;
let beginPromise = null;
let stopPromise = null;
let finishPromise = null;
let countdownTimer = null;
let badgeTimer = null;
let badgeOwned = false;
let creatingOffscreen = null;
// Screen mode window: { windowId, recordingId, tabId, meta:{url,title}, pending }.
// pending = window open, user hasn't picked a screen yet (RecState stays 'idle' meanwhile).
let screen = null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const isActive = () => state.status !== REC_STATUS.IDLE;

// Restore persisted state after a SW restart. Every handler awaits this first.
const ready = restore().catch(() => {});

// ---------------------------------------------------------------------------
// Listeners (registered synchronously at top level)
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => { pruneRecordings().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { pruneRecordings().catch(() => {}); });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.target === TARGET_SW) {
    if (!isExtensionPage(sender)) return false;
    return handleEngineMessage(msg, sendResponse);
  }
  if (msg.target === TARGET_OFFSCREEN || msg.target === TARGET_SCREEN) return false;

  const respond = promise => {
    promise.then(sendResponse, e => sendResponse({ ok: false, error: e?.message || E.recorder }));
    return true;
  };

  switch (msg.type) {
    case MSG.REC_START: {
      const hint = msg.tabId != null ? { id: msg.tabId } : (sender.tab || null);
      return respond(startRecording(msg.options || {}, hint));
    }
    case MSG.REC_PAUSE:
      return respond(pauseRecording());
    case MSG.REC_RESUME:
      return respond(resumeRecording());
    case MSG.REC_STOP:
      return respond(ready.then(() => {
        if (state.status === REC_STATUS.IDLE && screen?.pending) return cancelScreenPending().then(() => ({ ok: true }));
        return stopRecording();
      }));
    case MSG.REC_CANCEL:
      return respond(ready.then(() => {
        if (state.status === REC_STATUS.IDLE && screen?.pending) return cancelScreenPending();
        return stopRecording({ discard: true });
      }).then(() => ({ ok: true })));
    case MSG.REC_GET_STATE:
      return respond(ready.then(snapshot));
    case MSG.REC_COUNTDOWN_DONE:
      ready.then(() => {
        if (state.status === REC_STATUS.COUNTDOWN && (!sender.tab || sender.tab.id === state.tabId)) {
          beginRecording().catch(() => {});
        }
      });
      return false;
    default:
      return false;
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'record-toggle') return;
  ready.then(async () => {
    if (state.status === REC_STATUS.IDLE) {
      const r = await startRecording({ mode: REC_MODE.TAB }, tab);
      if (!r.ok && !r.cancelled) flashErrorBadge();
    } else if (state.status !== REC_STATUS.SAVING) {
      await stopRecording();
    }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  ready.then(() => {
    if (state.mode === REC_MODE.TAB && state.tabId === tabId && isActive()) stopRecording().catch(() => {});
  });
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url && info.status !== 'complete') return;
  ready.then(async () => {
    if (state.mode !== REC_MODE.TAB || state.tabId !== tabId || !isActive()) return;
    if (state.status === REC_STATUS.SAVING) return;
    if (info.url && isRestrictedUrl(info.url)) {
      stopRecording().catch(() => {});
      return;
    }
    if (info.status === 'complete') {
      if (await injectOverlay(tabId)) sendToTab(tabId);
    }
  });
});

chrome.windows.onRemoved.addListener(windowId => {
  ready.then(() => {
    if (!screen || screen.windowId !== windowId) return;
    if (screen.pending) {
      screen = null;
      persist();
      return;
    }
    // Recording window closed by the user: save what reached IndexedDB.
    screen = { ...screen, windowId: null };
    persist();
    if (isActive() && state.mode === REC_MODE.SCREEN) stopRecording().catch(() => {});
  });
});

// Messages from the engines (offscreen document / screen window). Returns true when answering async.
function handleEngineMessage(msg, sendResponse) {
  switch (msg.type) {
    case OFF.PING:
      // Receiving the event is enough to keep the SW alive.
      return false;
    case OFF.ENDED:
    case OFF.ERROR:
      ready.then(() => {
        if (!isActive() || msg.recordingId !== state.recordingId) return;
        stopRecording({ error: msg.type === OFF.ERROR ? E.recError : null }).catch(() => {});
      });
      return false;
    case OFF.SCREEN_ACQUIRED:
      ready.then(() => screenAcquired(msg)).then(sendResponse, e => sendResponse({ ok: false, error: e?.message }));
      return true;
    case OFF.SCREEN_CANCEL:
      ready.then(async () => {
        if (state.status !== REC_STATUS.IDLE || !screen?.pending || screen.recordingId !== msg.recordingId) return;
        await cancelScreenPending();
        setState(idleState());
      }).catch(() => {});
      return false;
    default:
      return false;
  }
}

function isExtensionPage(sender) {
  return sender.id === chrome.runtime.id && (!sender.url || sender.url.startsWith(chrome.runtime.getURL('')));
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function startRecording(rawOptions, tabHint) {
  await ready;
  if (state.status !== REC_STATUS.IDLE || starting) return { ok: false, error: E.busy };
  starting = true;
  let offscreenUsed = false;
  try {
    const settings = await getSettings();
    const o = normalizeOptions(rawOptions, settings);
    overlaySettings = { clickRings: !!settings.clickRings, cursorHighlight: !!settings.cursorHighlight };

    if (screen?.pending) {
      if (o.mode === REC_MODE.SCREEN && await windowExists(screen.windowId)) {
        chrome.windows.update(screen.windowId, { focused: true, state: 'normal' }).catch(() => {});
        return { ok: true, pending: true };
      }
      await cancelScreenPending();
    }

    const tab = await resolveTab(tabHint);
    if (o.mode === REC_MODE.SCREEN) return await openScreenWindow(o, tab);
    if (!tab) throw new RecError(E.noTab);

    if (isRestrictedUrl(tab.url || tab.pendingUrl)) throw new RecError(E.restricted);
    const streamId = await getTabStreamId(tab.id);

    // Stream ids expire within seconds: create the offscreen doc and acquire immediately.
    try {
      await ensureOffscreen();
    } catch {
      throw new RecError(E.offscreen);
    }
    offscreenUsed = true;

    const recordingId = newRecordingId();
    const res = await sendToOffscreen({
      type: OFF.ACQUIRE,
      recordingId,
      streamId,
      mode: o.mode,
      quality: o.quality,
      fps: o.fps,
      format: o.format,
      tabAudio: o.tabAudio,
      mic: o.mic,
      meta: {
        id: recordingId,
        createdAt: Date.now(),
        mode: o.mode,
        url: tab.url || tab.pendingUrl || '',
        title: tab.title || ''
      }
    }, 20000).catch(() => null);

    if (!res || !res.ok) {
      if (res?.micDenied) {
        openPermissionsPage(tab);
        throw new RecError(E.mic);
      }
      throw new RecError(res?.error || E.stream);
    }

    // Stream acquired. Not broadcast yet: the overlay must be injected first.
    state = {
      ...idleState(), status: REC_STATUS.COUNTDOWN, recordingId, mode: REC_MODE.TAB, tabId: tab.id, mic: !!res.mic
    };
    persist();

    const injected = await injectOverlay(tab.id);
    if (injected && o.countdown) {
      setState({});                      // broadcasts status 'countdown' → overlay shows 3-2-1
      clearCountdownTimer();
      countdownTimer = setTimeout(() => { beginRecording().catch(() => {}); }, COUNTDOWN_FALLBACK_MS);
      return { ok: true };
    }
    const b = await beginRecording();
    return b.ok ? { ok: true } : { ok: false, error: b.error || E.recorder };
  } catch (e) {
    if (offscreenUsed && state.status === REC_STATUS.IDLE) await closeOffscreen();
    const error = e?.message || E.recorder;
    if (state.status === REC_STATUS.IDLE) setState(idleState(error));
    return { ok: false, error, cancelled: !!e?.cancelled };
  } finally {
    starting = false;
  }
}

// Screen mode: open the recording window; the user picks the screen there (user gesture).
async function openScreenWindow(o, tab) {
  const recordingId = newRecordingId();
  const q = new URLSearchParams({
    id: recordingId, quality: o.quality, fps: String(o.fps), format: o.format,
    mic: o.mic ? '1' : '0', audio: o.tabAudio ? '1' : '0'
  });
  const props = { url: `${chrome.runtime.getURL(SCREEN_PATH)}?${q}`, type: 'popup', focused: true, ...SCREEN_WIN };
  if (tab?.windowId != null) {
    try {
      const w = await chrome.windows.get(tab.windowId);
      if (w.left != null && w.width) {
        props.left = Math.max(0, Math.round(w.left + (w.width - SCREEN_WIN.width) / 2));
        props.top = Math.max(0, Math.round(w.top + (w.height - SCREEN_WIN.height) / 2));
      }
    } catch { /* ignore */ }
  }
  let win;
  try {
    win = await chrome.windows.create(props);
  } catch {
    try {
      win = await chrome.windows.create({ url: props.url, type: 'popup', focused: true, ...SCREEN_WIN });
    } catch {
      throw new RecError(E.screenWindow);
    }
  }
  screen = {
    windowId: win.id, recordingId, tabId: tab?.id ?? null, pending: true,
    meta: { url: tab?.url || tab?.pendingUrl || '', title: tab?.title || '' }
  };
  setState(idleState());   // clears a previous error, persists `screen`
  return { ok: true, pending: true };
}

// Screen window acquired the display stream: start recording right away (no overlay / countdown).
function screenAcquired(msg) {
  if (!screen?.pending || msg.recordingId !== screen.recordingId) return { ok: false, error: E.busy };
  if (state.status !== REC_STATUS.IDLE || starting) return { ok: false, error: E.busy };
  screen = { ...screen, pending: false };
  state = {
    ...idleState(), status: REC_STATUS.COUNTDOWN, recordingId: screen.recordingId,
    mode: REC_MODE.SCREEN, tabId: screen.tabId, mic: !!msg.mic
  };
  persist();
  setTimeout(() => { beginRecording().catch(() => {}); }, 0);
  return { ok: true };
}

async function cancelScreenPending() {
  const id = screen?.windowId;
  screen = null;
  persist();
  if (id != null) await chrome.windows.remove(id).catch(() => {});
}

async function windowExists(id) {
  if (id == null) return false;
  try { await chrome.windows.get(id); return true; } catch { return false; }
}

// Countdown finished (or fallback / no countdown): start the MediaRecorder.
function beginRecording() {
  if (beginPromise) return beginPromise;
  if (state.status !== REC_STATUS.COUNTDOWN) {
    return Promise.resolve(isActive() && state.status !== REC_STATUS.SAVING ? { ok: true } : { ok: false, error: E.notRecording });
  }
  clearCountdownTimer();
  const recordingId = state.recordingId;
  beginPromise = (async () => {
    const meta = state.mode === REC_MODE.SCREEN && screen ? screen.meta : undefined;
    const res = await sendToEngine({ type: OFF.START, recordingId, meta }, 10000)
      .catch(e => ({ ok: false, error: e?.message }));
    if (state.status !== REC_STATUS.COUNTDOWN || state.recordingId !== recordingId) {
      return { ok: false, error: E.notRecording };
    }
    if (!res?.ok) {
      const error = res?.error || E.recorder;
      await finish({ discard: true, error });
      return { ok: false, error };
    }
    setState({ status: REC_STATUS.RECORDING, startedAt: Date.now(), elapsedMs: 0 });
    return { ok: true };
  })().finally(() => { beginPromise = null; });
  return beginPromise;
}

// ---------------------------------------------------------------------------
// Pause / resume
// ---------------------------------------------------------------------------
async function pauseRecording() {
  await ready;
  if (state.status === REC_STATUS.COUNTDOWN) return { ok: false, error: E.notStarted };
  if (state.status === REC_STATUS.PAUSED) return { ok: true };
  if (state.status !== REC_STATUS.RECORDING) return { ok: false, error: E.notRecording };
  const res = await sendToEngine({ type: OFF.PAUSE }).catch(e => ({ ok: false, error: e?.message }));
  if (!res?.ok) return { ok: false, error: res?.error || E.recorder };
  if (state.status !== REC_STATUS.RECORDING) return { ok: false, error: E.notRecording };
  setState({ status: REC_STATUS.PAUSED, elapsedMs: currentElapsed() });
  return { ok: true };
}

async function resumeRecording() {
  await ready;
  if (state.status === REC_STATUS.RECORDING) return { ok: true };
  if (state.status !== REC_STATUS.PAUSED) return { ok: false, error: E.notPaused };
  const res = await sendToEngine({ type: OFF.RESUME }).catch(e => ({ ok: false, error: e?.message }));
  if (!res?.ok) return { ok: false, error: res?.error || E.recorder };
  if (state.status !== REC_STATUS.PAUSED) return { ok: false, error: E.notPaused };
  setState({ status: REC_STATUS.RECORDING, startedAt: Date.now() - state.elapsedMs });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Stop / cancel
// ---------------------------------------------------------------------------
function stopRecording(opts = {}) {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    await ready;
    if (beginPromise) await beginPromise.catch(() => {});
    return finish(opts);
  })().finally(() => { stopPromise = null; });
  return stopPromise;
}

function finish({ discard = false, error = null } = {}) {
  if (finishPromise) return finishPromise;
  if (state.status === REC_STATUS.IDLE) return Promise.resolve({ ok: false, error: E.notRecording });
  finishPromise = (async () => {
    clearCountdownTimer();
    const { recordingId, tabId, mode } = state;
    const neverStarted = state.status === REC_STATUS.COUNTDOWN;
    const elapsedMs = currentElapsed();
    setState({ status: REC_STATUS.SAVING, elapsedMs, startedAt: null });

    let res = null;
    try {
      res = await sendToEngine({ type: OFF.STOP, recordingId, discard: discard || neverStarted }, 30000);
    } catch {
      res = null;
    }
    await closeEngine(mode);

    let saved = false;
    let finalError = error;
    if (discard || neverStarted || res?.empty || res?.discarded) {
      await deleteRecording(recordingId).catch(() => {});
    } else if (res?.ok) {
      saved = true;
    } else {
      saved = await salvage(recordingId, elapsedMs).catch(() => false);
      if (!saved) finalError = finalError || E.save;
    }

    if (saved) await openVideoPage(recordingId, tabId);
    setState(idleState(finalError));
    if (saved) return { ok: true, recordingId };
    if (discard || neverStarted || res?.empty) return { ok: true };
    return { ok: false, error: finalError };
  })().finally(() => { finishPromise = null; });
  return finishPromise;
}

// Engine vanished (offscreen doc gone / screen window closed): finalize the chunks in IndexedDB.
async function salvage(recordingId, elapsedMs) {
  if (!recordingId) return false;
  const meta = await getRecording(recordingId);
  if (!meta) return false;
  const chunks = await getChunks(recordingId);
  if (!chunks.length) {
    await deleteRecording(recordingId).catch(() => {});
    return false;
  }
  await putRecording({
    ...meta,
    complete: true,
    chunkCount: chunks.length,
    size: chunks.reduce((n, b) => n + (b.size || 0), 0),
    durationMs: Math.max(meta.durationMs || 0, elapsedMs || 0)
  });
  return true;
}

// ---------------------------------------------------------------------------
// State helpers / broadcast / persistence
// ---------------------------------------------------------------------------
function currentElapsed() {
  if (state.status === REC_STATUS.RECORDING && state.startedAt) return Math.max(0, Date.now() - state.startedAt);
  return state.elapsedMs || 0;
}

function snapshot() {
  return { ...state, elapsedMs: currentElapsed() };
}

function setState(patch) {
  const prev = state;
  state = { ...state, ...patch };
  persist();
  updateBadge();
  syncBadgeTimer();
  const s = snapshot();
  chrome.runtime.sendMessage({ type: MSG.REC_STATE, state: s }).catch(() => {});
  const tabId = state.mode === REC_MODE.TAB && state.tabId != null ? state.tabId
    : (prev.mode === REC_MODE.TAB && prev.tabId != null ? prev.tabId : null);
  if (tabId != null) sendToTab(tabId, s);
}

function sendToTab(tabId, s = snapshot()) {
  return chrome.tabs.sendMessage(tabId, { type: MSG.REC_STATE, state: s, settings: overlaySettings })
    .catch(() => {});
}

function persist() {
  chrome.storage.session.set({ [STORE_KEY]: { state, overlaySettings, screen } }).catch(() => {});
}

async function restore() {
  const data = (await chrome.storage.session.get(STORE_KEY))[STORE_KEY];
  if (!data || !data.state) return;
  screen = data.screen || null;
  if (screen && !(await windowExists(screen.windowId))) screen = { ...screen, windowId: null };
  if (data.state.status === REC_STATUS.IDLE) {
    state = idleState(data.state.error ?? null);
    if (screen && (!screen.pending || screen.windowId == null)) {
      screen = null;
      persist();
    }
    return;
  }
  state = { ...idleState(), ...data.state };
  overlaySettings = { ...overlaySettings, ...(data.overlaySettings || {}) };

  let off = null;
  if (await hasEngine(state.mode)) {
    off = await sendToEngine({ type: OFF.STATUS }, 3000).catch(() => null);
  }
  const alive = off?.ok && off.recordingId === state.recordingId &&
    ['acquired', 'recording', 'paused', 'stopped'].includes(off.phase);

  if (alive) {
    const stored = off.phase === 'stopped' ? REC_STATUS.SAVING : state.status;
    if (off.phase === 'stopped') {
      state.status = REC_STATUS.RECORDING;
    } else if (off.phase === 'acquired') {
      state.status = REC_STATUS.COUNTDOWN;
    } else if (off.phase === 'paused' && stored === REC_STATUS.RECORDING) {
      state = { ...state, status: REC_STATUS.PAUSED, elapsedMs: currentElapsed() };
    } else if (off.phase === 'recording' && stored === REC_STATUS.PAUSED) {
      state = { ...state, status: REC_STATUS.RECORDING, startedAt: Date.now() - (state.elapsedMs || 0) };
    } else if (stored !== REC_STATUS.SAVING) {
      state.status = off.phase;
    } else {
      state.status = off.phase === 'paused' ? REC_STATUS.PAUSED : REC_STATUS.RECORDING;
    }
    if (state.status === REC_STATUS.RECORDING && !state.startedAt) {
      state.startedAt = Date.now() - (state.elapsedMs || 0);
    }
    persist();
    badgeOwned = true;
    updateBadge();
    syncBadgeTimer();
    // Continue interrupted transitions once `ready` resolved.
    if (stored === REC_STATUS.SAVING) ready.then(() => stopRecording()).catch(() => {});
    else if (state.status === REC_STATUS.COUNTDOWN) ready.then(() => beginRecording()).catch(() => {});
    return;
  }

  // Engine is gone: the recording stopped. Keep what was written.
  const prevTab = state.mode === REC_MODE.TAB ? state.tabId : null;
  await salvage(state.recordingId, currentElapsed()).catch(() => {});
  await closeEngine(state.mode);
  state = idleState();
  persist();
  badgeOwned = true;
  updateBadge();
  syncBadgeTimer();
  if (prevTab != null) sendToTab(prevTab);
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------
function formatElapsed(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 100) return `${m}:${String(s).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}`;
}

function setBadge(text, color) {
  badgeOwned = true;
  if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text }).catch(() => {});
}

function updateBadge() {
  switch (state.status) {
    case REC_STATUS.RECORDING:
      setBadge(formatElapsed(currentElapsed()), BADGE_REC);
      break;
    case REC_STATUS.PAUSED:
      setBadge('❚❚', BADGE_PAUSE);
      break;
    case REC_STATUS.COUNTDOWN:
      setBadge('REC', BADGE_REC);
      break;
    case REC_STATUS.SAVING:
      setBadge('…', BADGE_REC);
      break;
    default:
      if (badgeOwned) {
        chrome.action.setBadgeText({ text: '' }).catch(() => {});
        badgeOwned = false;
      }
  }
}

function syncBadgeTimer() {
  if (state.status === REC_STATUS.RECORDING) {
    if (!badgeTimer) badgeTimer = setInterval(updateBadge, 1000);
  } else if (badgeTimer) {
    clearInterval(badgeTimer);
    badgeTimer = null;
  }
}

function flashErrorBadge() {
  if (isActive()) return;
  setBadge('ERR', BADGE_REC);
  setTimeout(() => { if (!isActive()) updateBadge(); }, 3000);
}

function clearCountdownTimer() {
  if (countdownTimer) {
    clearTimeout(countdownTimer);
    countdownTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Offscreen document
// ---------------------------------------------------------------------------
async function hasOffscreen() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

async function ensureOffscreen() {
  if (creatingOffscreen) return creatingOffscreen;
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'],
      justification: 'Sekme veya ekran görüntüsünü ve sesi MediaRecorder ile video olarak kaydetmek için.'
    }).catch(e => {
      if (!/single offscreen|only a single|already/i.test(e?.message || '')) throw e;
    }).finally(() => { creatingOffscreen = null; });
  }
  return creatingOffscreen;
}

async function closeOffscreen() {
  if (creatingOffscreen) await creatingOffscreen.catch(() => {});
  if (!(await hasOffscreen())) return;
  await chrome.offscreen.closeDocument().catch(() => {});
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error('Zaman aşımı')), ms); })
  ]).finally(() => clearTimeout(t));
}

// Engine of the current recording: offscreen document (tab mode) or screen window (screen mode).
async function hasEngine(mode) {
  if (mode === REC_MODE.SCREEN) return windowExists(screen?.windowId);
  return hasOffscreen();
}

async function closeEngine(mode) {
  if (mode !== REC_MODE.SCREEN) return closeOffscreen();
  const id = screen?.windowId;
  screen = null;
  persist();
  if (id != null) await chrome.windows.remove(id).catch(() => {});
}

function sendToEngine(msg, timeoutMs) {
  if (state.mode === REC_MODE.SCREEN) {
    if (screen?.windowId == null) return Promise.reject(new Error('Kayıt penceresi kapalı.'));
    return sendToTarget(TARGET_SCREEN, msg, timeoutMs);
  }
  return sendToTarget(TARGET_OFFSCREEN, msg, timeoutMs);
}

function sendToOffscreen(msg, timeoutMs) {
  return sendToTarget(TARGET_OFFSCREEN, msg, timeoutMs);
}

async function sendToTarget(target, msg, timeoutMs = 10000) {
  const payload = { ...msg, target };
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      return await withTimeout(chrome.runtime.sendMessage(payload), timeoutMs);
    } catch (e) {
      lastErr = e;
      if (!/Receiving end does not exist|Could not establish connection/i.test(e?.message || '')) throw e;
      await sleep(150);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Capture sources
// ---------------------------------------------------------------------------
function getTabStreamId(tabId) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, id => {
        const err = chrome.runtime.lastError;
        if (err || !id) reject(new RecError(mapTabCaptureError(err?.message)));
        else resolve(id);
      });
    } catch (e) {
      reject(new RecError(mapTabCaptureError(e?.message)));
    }
  });
}

function mapTabCaptureError(message = '') {
  if (/active stream/i.test(message)) return E.alreadyCaptured;
  if (/not been invoked|activeTab|permission/i.test(message)) return E.notInvoked;
  if (/chrome:\/\/|cannot be captured|restricted/i.test(message)) return E.restricted;
  return E.tabCapture;
}

// ---------------------------------------------------------------------------
// Tabs / pages
// ---------------------------------------------------------------------------
function isRestrictedUrl(url) {
  if (!url) return false;
  const u = url.toLowerCase();
  if (/^(chrome|edge|brave|opera|vivaldi|about|view-source|devtools|chrome-extension|chrome-untrusted|chrome-search|extension):/.test(u)) {
    return true;
  }
  if (/^https?:\/\/chrome\.google\.com\/webstore/.test(u)) return true;
  if (/^https?:\/\/chromewebstore\.google\.com/.test(u)) return true;
  if (/^https?:\/\/microsoftedge\.microsoft\.com\/addons/.test(u)) return true;
  return false;
}

async function resolveTab(hint) {
  if (hint && hint.id != null && hint.id >= 0) {
    try { return await chrome.tabs.get(hint.id); } catch { /* fall through */ }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function injectOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [OVERLAY_FILE] });
    return true;
  } catch {
    return false;
  }
}

async function openVideoPage(recordingId, tabId) {
  const url = chrome.runtime.getURL(`${VIDEO_PAGE}?id=${encodeURIComponent(recordingId)}`);
  let props = { url };
  if (tabId != null) {
    try {
      const t = await chrome.tabs.get(tabId);
      props = { url, index: t.index + 1, windowId: t.windowId, openerTabId: t.id };
    } catch { /* tab closed */ }
  }
  try {
    await chrome.tabs.create(props);
  } catch {
    await chrome.tabs.create({ url }).catch(() => {});
  }
}

function openPermissionsPage(tab) {
  const props = { url: chrome.runtime.getURL(PERMISSIONS_PAGE) };
  if (tab && tab.index != null) Object.assign(props, { index: tab.index + 1, windowId: tab.windowId });
  chrome.tabs.create(props).catch(() => chrome.tabs.create({ url: props.url }).catch(() => {}));
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
function normalizeOptions(o, s) {
  const pick = (v, allowed, def) => (allowed.includes(v) ? v : def);
  const bool = (v, def) => (typeof v === 'boolean' ? v : !!def);
  const modes = [REC_MODE.TAB, REC_MODE.SCREEN];
  const qualities = Object.keys(QUALITY);
  const fpsList = [15, 24, 30, 60];
  const formats = ['mp4', 'webm'];
  return {
    mode: pick(o.mode, modes, pick(s.videoMode, modes, REC_MODE.TAB)),
    mic: bool(o.mic, s.recordMic),
    tabAudio: bool(o.tabAudio, s.recordTabAudio),
    quality: pick(o.quality, qualities, pick(s.videoQuality, qualities, '1080p')),
    fps: pick(Number(o.fps), fpsList, pick(Number(s.videoFps), fpsList, 30)),
    format: pick(o.format, formats, pick(s.videoFormat, formats, 'mp4')),
    countdown: bool(o.countdown, s.countdown)
  };
}

function newRecordingId() {
  return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
