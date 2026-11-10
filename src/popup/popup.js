import { MODE, MSG } from '../shared/constants.js';

const $ = (sel) => document.querySelector(sel);
const buttons = [...document.querySelectorAll('.action')];

const DEFAULT_SHORTCUTS = {
  'capture-full': 'Alt+Shift+F',
  'capture-visible': 'Alt+Shift+V',
  'capture-selection': 'Alt+Shift+S'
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
  if (msg?.type !== MSG.PROGRESS) return;
  if (!busy) setBusy(true);
  setProgress(msg.done ?? 0, msg.total ?? 0);
});

loadShortcuts();
checkActiveTab();
checkStatus();
