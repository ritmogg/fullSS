import { DEFAULT_SETTINGS, SETTINGS_KEY, MODE, getSettings } from '../shared/constants.js';
import { buildFilename } from '../shared/filename.js';

const $ = (sel) => document.querySelector(sel);
const form = $('#form');

const el = {
  format: $('#format'),
  jpegQuality: $('#jpegQuality'),
  jpegQualityOut: $('#jpegQuality-out'),
  qualityRow: $('#quality-row'),
  hideFixedElements: $('#hideFixedElements'),
  hideScrollbars: $('#hideScrollbars'),
  captureDelayMs: $('#captureDelayMs'),
  filenameTemplate: $('#filenameTemplate'),
  preview: $('#filename-preview'),
  saveAs: $('#saveAs'),
  saved: $('#saved')
};

const EXT = { png: 'png', jpeg: 'jpg', pdf: 'pdf' };
let savedTimer = null;

// ---------- form <-> settings ----------

function render(s) {
  el.format.value = s.format;
  el.jpegQuality.value = Math.round(s.jpegQuality * 100);
  el.hideFixedElements.checked = !!s.hideFixedElements;
  el.hideScrollbars.checked = !!s.hideScrollbars;
  el.captureDelayMs.value = s.captureDelayMs;
  el.filenameTemplate.value = s.filenameTemplate;
  el.saveAs.checked = !!s.saveAs;
  for (const r of form.elements.openEditor) r.checked = r.value === String(!!s.openEditor);
  updateDerived();
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function readForm() {
  const format = ['png', 'jpeg', 'pdf'].includes(el.format.value) ? el.format.value : DEFAULT_SETTINGS.format;
  return {
    format,
    jpegQuality: clampInt(el.jpegQuality.value, 10, 100, 92) / 100,
    hideFixedElements: el.hideFixedElements.checked,
    hideScrollbars: el.hideScrollbars.checked,
    captureDelayMs: clampInt(el.captureDelayMs.value, 0, 3000, DEFAULT_SETTINGS.captureDelayMs),
    filenameTemplate: el.filenameTemplate.value.trim() || DEFAULT_SETTINGS.filenameTemplate,
    openEditor: form.elements.openEditor.value !== 'false',
    saveAs: el.saveAs.checked
  };
}

function updateDerived() {
  el.jpegQualityOut.value = '%' + el.jpegQuality.value;
  el.jpegQualityOut.textContent = '%' + el.jpegQuality.value;
  el.qualityRow.classList.toggle('disabled', el.format.value === 'png');

  const template = el.filenameTemplate.value.trim() || DEFAULT_SETTINGS.filenameTemplate;
  const name = buildFilename(template, {
    url: 'https://www.ornek.com/blog/yazi',
    title: 'Örnek Sayfa Başlığı',
    mode: MODE.FULL,
    date: new Date()
  });
  el.preview.textContent = `${name}.${EXT[el.format.value] || 'png'}`;
}

// ---------- persistence ----------

async function save() {
  const settings = readForm();
  try {
    await chrome.storage.sync.set({ [SETTINGS_KEY]: settings });
    flashSaved();
  } catch (e) {
    console.error('FullSS: ayarlar kaydedilemedi', e);
  }
}

function flashSaved() {
  el.saved.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => el.saved.classList.remove('show'), 1600);
}

let debounceTimer = null;
function saveDebounced(delay = 400) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(save, delay);
}

// ---------- events ----------

form.addEventListener('submit', (e) => e.preventDefault());

form.addEventListener('input', (e) => {
  updateDerived();
  // text/number/range fire many input events → debounce
  if (e.target.matches('input[type="text"], input[type="number"], input[type="range"]')) saveDebounced();
});

form.addEventListener('change', (e) => {
  if (e.target === el.captureDelayMs) {
    el.captureDelayMs.value = clampInt(el.captureDelayMs.value, 0, 3000, DEFAULT_SETTINGS.captureDelayMs);
  }
  if (e.target === el.filenameTemplate && !el.filenameTemplate.value.trim()) {
    el.filenameTemplate.value = DEFAULT_SETTINGS.filenameTemplate;
  }
  updateDerived();
  clearTimeout(debounceTimer);
  save();
});

$('#tokens').addEventListener('click', (e) => {
  const btn = e.target.closest('.token');
  if (!btn) return;
  const input = el.filenameTemplate;
  const token = btn.dataset.token;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(token, start, end, 'end');
  input.focus();
  updateDerived();
  save();
});

$('#reset').addEventListener('click', async () => {
  render({ ...DEFAULT_SETTINGS });
  clearTimeout(debounceTimer);
  await save();
});

$('#open-shortcuts').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

// Reflect changes made in another options tab / device.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes[SETTINGS_KEY]) return;
  if (form.contains(document.activeElement) && document.activeElement.matches('input[type="text"], input[type="number"]')) return;
  render({ ...DEFAULT_SETTINGS, ...(changes[SETTINGS_KEY].newValue || {}) });
});

async function loadShortcuts() {
  try {
    const commands = await chrome.commands.getAll();
    const order = ['capture-full', 'capture-visible', 'capture-selection'];
    const map = Object.fromEntries(commands.map((c) => [c.name, c.shortcut]));
    $('#shortcut-list').textContent = order.map((n) => map[n] || 'Atanmadı').join(' · ');
  } catch { /* keep defaults */ }
}

// ---------- init ----------

render(await getSettings());
loadShortcuts();
