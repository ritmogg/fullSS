import { MODE, MSG, REC_MODE, REC_STATUS, SETTINGS_KEY, getSettings } from '../shared/constants.js';

const $ = (sel) => document.querySelector(sel);
const buttons = [...document.querySelectorAll('.action')];

const DEFAULT_SHORTCUTS = {
  'capture-full': 'Alt+Shift+F',
  'capture-visible': 'Alt+Shift+V',
  'capture-selection': 'Alt+Shift+S',
  'record-toggle': 'Alt+Shift+R'
};

const RESTRICTED = [
  /^chrome:/i, /^edge:/i, /^about:/i, /^view-source:/i, /^chrome-extension:/i,
  /^devtools:/i, /^brave:/i, /^opera:/i, /^vivaldi:/i,
  /^https?:\/\/chrome\.google\.com\/webstore/i,
  /^https?:\/\/chromewebstore\.google\.com/i,
  /^https?:\/\/microsoftedge\.microsoft\.com\/addons/i
];

let restricted = false;
let busy = false;
let pollTimer = null;

// ---------- helpers ----------

function setButtonsDisabled(disabled) {
  for (const b of buttons) b.disabled = disabled;
}

function refreshButtons() {
  setButtonsDisabled(restricted || busy);
}

function showError(message) {
  const el = $('#error');
  el.textContent = message;
  el.hidden = !message;
}

function showNotice(message) {
  $('#notice-text').textContent = message;
  $('#notice').hidden = !message;
}

function setProgress(done, total) {
  const fill = $('#progress-fill');
  const pct = $('#progress-pct');
  if (total > 0) {
    const p = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
    fill.classList.remove('indeterminate');
    fill.style.width = p + '%';
    pct.textContent = '%' + p;
    $('#progress-label').textContent = done >= total ? 'İşleniyor…' : `Yakalanıyor… (${done}/${total})`;
  } else {
    fill.classList.add('indeterminate');
    fill.style.width = '';
    pct.textContent = '';
    $('#progress-label').textContent = 'Yakalanıyor…';
  }
}

function setBusy(value, progress) {
  busy = value;
  $('#progress').hidden = !value;
  if (value) {
    setProgress(progress?.done ?? 0, progress?.total ?? 0);
    startPolling();
  } else {
    stopPolling();
  }
  refreshButtons();
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const status = await getStatus();
    if (status && !status.busy) setBusy(false);
  }, 1000);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

async function getStatus() {
  try {
    return await chrome.runtime.sendMessage({ type: MSG.GET_STATUS });
  } catch {
    return null;
  }
}

function isRestrictedUrl(url) {
  if (!url) return false; // unknown URL: let the service worker decide
  return RESTRICTED.some((re) => re.test(url));
}

// ---------- init ----------

async function loadShortcuts() {
  let commands = [];
  try { commands = await chrome.commands.getAll(); } catch { /* ignore */ }
  const byName = Object.fromEntries(commands.map((c) => [c.name, c.shortcut]));
  for (const kbd of document.querySelectorAll('.shortcut')) {
    const name = kbd.dataset.command;
    const shortcut = name in byName ? byName[name] : DEFAULT_SHORTCUTS[name];
    if (shortcut) {
      kbd.textContent = shortcut;
      kbd.classList.remove('unset');
      kbd.title = 'Klavye kısayolu';
    } else {
      kbd.textContent = 'Atanmadı';
      kbd.classList.add('unset');
      kbd.title = 'Kısayol atanmadı – "Kısayolları düzenle" ile atayabilirsiniz';
    }
  }
}

async function checkActiveTab() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch { /* ignore */ }
  const url = tab?.url || tab?.pendingUrl || '';
  if (isRestrictedUrl(url)) {
    restricted = true;
    setVideoRestricted(true);
    showNotice('Bu sayfa tarayıcı tarafından korunuyor (ör. chrome:// sayfaları veya Chrome Web Mağazası); ekran görüntüsü alınamaz.');
  }
  refreshButtons();
}

async function checkStatus() {
  const status = await getStatus();
  if (status?.busy) setBusy(true, status.progress);
}

// ---------- actions ----------

async function startCapture(mode) {
  if (busy || restricted) return;
  showError('');

  if (mode === MODE.FULL || mode === MODE.SELECTION) {
    // Fire and forget – the service worker keeps working after the popup closes.
    chrome.runtime.sendMessage({ type: MSG.START_CAPTURE, mode }).catch(() => {});
    window.close();
    return;
  }

  // VISIBLE: wait for the result so errors can be shown inline.
  setBusy(true);
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: MSG.START_CAPTURE, mode });
  } catch (e) {
    res = { ok: false, error: e?.message || String(e) };
  }
  if (res && res.ok === false) {
    setBusy(false);
    showError(res.error || 'Ekran görüntüsü alınamadı.');
    return;
  }
  window.close();
}

for (const btn of buttons) {
  btn.addEventListener('click', () => startCapture(btn.dataset.mode));
}

$('#open-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

$('#open-shortcuts').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === MSG.REC_STATE) {
    if (msg.state) applyRecState(msg.state);
    return;
  }
  if (msg?.type !== MSG.PROGRESS) return;
  if (!busy) setBusy(true);
  setProgress(msg.done ?? 0, msg.total ?? 0);
});

// =====================================================================
// Tabs
// =====================================================================

const TAB_KEY = 'fullss:popup-tab';
const tabs = [...document.querySelectorAll('.tab')];

function selectTab(name, { persist = true, focus = false } = {}) {
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $('#' + t.getAttribute('aria-controls')).hidden = !on;
    if (on && focus) t.focus();
  }
  if (persist) {
    try { localStorage.setItem(TAB_KEY, name); } catch { /* ignore */ }
  }
}

for (const t of tabs) {
  t.addEventListener('click', () => selectTab(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const i = tabs.indexOf(t);
    let next = i;
    if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = tabs.length - 1;
    selectTab(tabs[next].dataset.tab, { focus: true });
  });
}

{
  let last = 'shot';
  try { last = localStorage.getItem(TAB_KEY) || 'shot'; } catch { /* ignore */ }
  selectTab(last === 'video' ? 'video' : 'shot', { persist: false });
}

// =====================================================================
// Video recording
// =====================================================================

const rec = {
  mode: $$('input[name="rec-mode"]'),
  mic: $('#rec-mic'),
  tabAudio: $('#rec-tab-audio'),
  countdown: $('#rec-countdown'),
  quality: $('#rec-quality'),
  fps: $('#rec-fps'),
  start: $('#rec-start'),
  startLabel: $('#rec-start-label')
};

let settings = null;
let videoRestricted = false;
let recStarting = false;
let recState = null;
let timerHandle = null;
let actionPending = false;

function $$(sel) { return [...document.querySelectorAll(sel)]; }

function selectedMode() {
  return rec.mode.find((r) => r.checked)?.value === REC_MODE.SCREEN ? REC_MODE.SCREEN : REC_MODE.TAB;
}

function showRecError(message) {
  const el = $('#rec-error');
  el.textContent = message || '';
  el.hidden = !message;
}

function showActiveError(message) {
  const el = $('#rec-active-error');
  el.textContent = message || '';
  el.hidden = !message;
}

function setVideoRestricted(value) {
  videoRestricted = value;
  refreshVideoIdle();
}

function refreshVideoIdle() {
  const mode = selectedMode();
  const tabBlocked = videoRestricted && mode === REC_MODE.TAB;
  $('#rec-notice').hidden = !tabBlocked;
  rec.start.disabled = tabBlocked || recStarting;
  rec.start.classList.toggle('busy', recStarting);
  rec.startLabel.textContent = recStarting ? 'Başlatılıyor…' : 'Kaydı başlat';
  rec.start.setAttribute('aria-busy', String(recStarting));

  // Countdown is shown by the on-page overlay, which exists only in tab mode.
  const cdLabel = rec.countdown.closest('.toggle');
  rec.countdown.disabled = mode === REC_MODE.SCREEN;
  cdLabel.classList.toggle('disabled', mode === REC_MODE.SCREEN);
  cdLabel.title = mode === REC_MODE.SCREEN ? 'Geri sayım yalnızca sekme kaydında gösterilir' : '';

  const audioLabel = rec.tabAudio.closest('.toggle').querySelector('.toggle-label');
  audioLabel.textContent = mode === REC_MODE.SCREEN ? 'Sistem / sekme sesi' : 'Sekme sesi';

  for (const el of [...rec.mode, rec.mic, rec.tabAudio, rec.quality, rec.fps]) el.disabled = recStarting;
  if (recStarting) rec.countdown.disabled = true;
}

function renderVideoSettings(s) {
  const mode = s.videoMode === REC_MODE.SCREEN ? REC_MODE.SCREEN : REC_MODE.TAB;
  for (const r of rec.mode) r.checked = r.value === mode;
  rec.mic.checked = !!s.recordMic;
  rec.tabAudio.checked = !!s.recordTabAudio;
  rec.countdown.checked = !!s.countdown;
  rec.quality.value = ['720p', '1080p', '1440p'].includes(s.videoQuality) ? s.videoQuality : '1080p';
  rec.fps.value = [15, 24, 30, 60].includes(Number(s.videoFps)) ? String(Number(s.videoFps)) : '30';
  refreshVideoIdle();
}

function readVideoForm() {
  return {
    videoMode: selectedMode(),
    recordMic: rec.mic.checked,
    recordTabAudio: rec.tabAudio.checked,
    countdown: rec.countdown.checked,
    videoQuality: rec.quality.value,
    videoFps: Number(rec.fps.value)
  };
}

async function saveVideoSettings() {
  const patch = readVideoForm();
  settings = { ...(settings || {}), ...patch };
  try {
    // Merge with the stored object so other fields are kept intact.
    const { [SETTINGS_KEY]: stored } = await chrome.storage.sync.get(SETTINGS_KEY);
    await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...(stored || {}), ...patch } });
  } catch (e) {
    console.warn('FullSS: video ayarları kaydedilemedi', e);
  }
}

for (const el of [...rec.mode, rec.mic, rec.tabAudio, rec.countdown, rec.quality, rec.fps]) {
  el.addEventListener('change', () => {
    showRecError('');
    refreshVideoIdle();
    saveVideoSettings();
  });
}

async function startRecording() {
  if (recStarting) return;
  const mode = selectedMode();
  if (mode === REC_MODE.TAB && videoRestricted) return;
  showRecError('');

  const options = {
    mode,
    mic: rec.mic.checked,
    tabAudio: rec.tabAudio.checked,
    quality: rec.quality.value,
    fps: Number(rec.fps.value),
    format: settings?.videoFormat === 'webm' ? 'webm' : 'mp4',
    countdown: mode === REC_MODE.TAB && rec.countdown.checked
  };

  if (mode === REC_MODE.SCREEN) {
    // The desktop picker would close the popup anyway; the SW handles everything.
    chrome.runtime.sendMessage({ type: MSG.REC_START, options }).catch(() => {});
    window.close();
    return;
  }

  recStarting = true;
  refreshVideoIdle();
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: MSG.REC_START, options });
  } catch (e) {
    res = { ok: false, error: e?.message || String(e) };
  }
  recStarting = false;
  if (res?.ok) {
    window.close();
    return;
  }
  refreshVideoIdle();
  if (res?.cancelled) return;
  showRecError(res?.error || 'Kayıt başlatılamadı.');
}

rec.start.addEventListener('click', startRecording);

$('#open-recordings').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/video/video.html') });
  window.close();
});

// ---------- active recording ----------

const STATUS_LABEL = {
  [REC_STATUS.RECORDING]: 'Kaydediliyor',
  [REC_STATUS.PAUSED]: 'Duraklatıldı',
  [REC_STATUS.COUNTDOWN]: 'Geri sayım',
  [REC_STATUS.SAVING]: 'Kaydediliyor…'
};

function elapsedOf(state) {
  if (!state) return 0;
  if (state.status === REC_STATUS.RECORDING && state.startedAt) {
    return Math.max(0, Date.now() - state.startedAt);
  }
  return Math.max(0, state.elapsedMs || 0);
}

function formatTime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function tick() {
  $('#rec-timer').textContent = formatTime(elapsedOf(recState));
}

function applyRecState(state) {
  const wasActive = !!recState && recState.status !== REC_STATUS.IDLE;
  recState = state;
  const status = state?.status || REC_STATUS.IDLE;
  const active = status !== REC_STATUS.IDLE;

  $('#rec-idle').hidden = active;
  $('#rec-active').hidden = !active;
  $('#tab-rec-dot').hidden = !active;

  if (!active) {
    clearInterval(timerHandle);
    timerHandle = null;
    hideCancelConfirm();
    actionPending = false;
    // Only surface an error that ended a recording while the popup was open.
    if (wasActive && state?.error) showRecError(state.error);
    return;
  }

  const panel = $('#rec-active');
  panel.dataset.status = status;
  $('#rec-status-label').textContent = STATUS_LABEL[status] || 'Kaydediliyor';

  $('#chip-mode').textContent = state.mode === REC_MODE.SCREEN ? 'Ekran' : 'Sekme';
  const micChip = $('#chip-mic');
  micChip.textContent = state.mic ? 'Mikrofon açık' : 'Mikrofon kapalı';
  micChip.classList.toggle('on', !!state.mic);

  const pauseBtn = $('#rec-pause');
  const paused = status === REC_STATUS.PAUSED;
  pauseBtn.querySelector('span').textContent = paused ? 'Devam' : 'Duraklat';
  pauseBtn.querySelector('svg').innerHTML = paused
    ? '<path d="M7 4v16l13-8L7 4Z"/>'
    : '<path d="M9 5v14M15 5v14"/>';
  const saving = status === REC_STATUS.SAVING;
  pauseBtn.disabled = actionPending || saving || status === REC_STATUS.COUNTDOWN;
  $('#rec-stop').disabled = actionPending || saving;
  $('#rec-cancel').disabled = actionPending || saving;
  $('#cancel-yes').disabled = actionPending || saving;
  if (saving) hideCancelConfirm();

  tick();
  if (status === REC_STATUS.RECORDING) {
    if (!timerHandle) timerHandle = setInterval(tick, 250);
  } else {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}

async function sendRec(type) {
  try {
    return await chrome.runtime.sendMessage({ type });
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

$('#rec-pause').addEventListener('click', async () => {
  if (!recState) return;
  showActiveError('');
  const type = recState.status === REC_STATUS.PAUSED ? MSG.REC_RESUME : MSG.REC_PAUSE;
  const res = await sendRec(type);
  if (res && res.ok === false) showActiveError(res.error || 'İşlem yapılamadı.');
  await refreshRecState();
});

async function finish(type, fallbackError) {
  showActiveError('');
  actionPending = true;
  if (recState) applyRecState(recState);
  const res = await sendRec(type);
  if (res && res.ok === false) {
    actionPending = false;
    await refreshRecState();
    showActiveError(res.error || fallbackError);
    return;
  }
  window.close();
}

$('#rec-stop').addEventListener('click', () => finish(MSG.REC_STOP, 'Kayıt durdurulamadı.'));

function hideCancelConfirm() {
  $('#cancel-confirm').hidden = true;
  $('#rec-cancel').hidden = false;
}

$('#rec-cancel').addEventListener('click', () => {
  $('#rec-cancel').hidden = true;
  $('#cancel-confirm').hidden = false;
  $('#cancel-no').focus();
});
$('#cancel-no').addEventListener('click', () => {
  hideCancelConfirm();
  $('#rec-cancel').focus();
});
$('#cancel-yes').addEventListener('click', () => finish(MSG.REC_CANCEL, 'Kayıt iptal edilemedi.'));

async function refreshRecState() {
  let state = null;
  try { state = await chrome.runtime.sendMessage({ type: MSG.REC_GET_STATE }); } catch { /* recorder unavailable */ }
  if (state && typeof state.status === 'string') applyRecState(state);
  else applyRecState({ status: REC_STATUS.IDLE });
  return state;
}

async function initVideo() {
  try {
    settings = await getSettings();
  } catch {
    settings = null;
  }
  if (settings) renderVideoSettings(settings);
  else refreshVideoIdle();

  const state = await refreshRecState();
  if (state && state.status && state.status !== REC_STATUS.IDLE) {
    selectTab('video', { persist: false });
  }
}

loadShortcuts();
checkActiveTab();
checkStatus();
initVideo();
