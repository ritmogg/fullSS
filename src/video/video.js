// FullSS video page (ES module): player, trim/export, downloads, recordings list.
import { getRecording, getRecordingBlob, listRecordings, deleteRecording } from '../shared/db.js';
import { getSettings, DEFAULT_SETTINGS, MSG, REC_STATUS } from '../shared/constants.js';
import { buildFilename } from '../shared/filename.js';
import { fixWebmDuration, readWebmDuration, isWebm } from './webm-duration.js';
import { reencode, canEncode } from './reencode.js';

// ---------------------------------------------------------------- DOM
const $ = id => document.getElementById(id);
const els = {
  metaTitle: $('metaTitle'), metaSub: $('metaSub'), metaUrl: $('metaUrl'), metaDuration: $('metaDuration'),
  metaRes: $('metaRes'), metaSize: $('metaSize'), metaFormat: $('metaFormat'), metaPartial: $('metaPartial'),
  listToggle: $('listToggle'), deleteBtn: $('deleteBtn'),
  dlBtn: $('dlBtn'), dlFmt: $('dlFmt'), dlMenuBtn: $('dlMenuBtn'), dlMenu: $('dlMenu'),
  dlOrigInfo: $('dlOrigInfo'), dlMp4Info: $('dlMp4Info'), dlWebmInfo: $('dlWebmInfo'),
  sidebar: $('sidebar'), recList: $('recList'), recCount: $('recCount'), sideEmpty: $('sideEmpty'), scrim: $('scrim'),
  content: $('content'), loading: $('loading'), loadingText: $('loadingText'),
  msgState: $('msgState'), msgIcon: $('msgIcon'), msgTitle: $('msgTitle'), msgText: $('msgText'),
  player: $('player'), video: $('video'), bigPlay: $('bigPlay'), seek: $('seek'), playBtn: $('playBtn'),
  timeLabel: $('timeLabel'), muteBtn: $('muteBtn'), volume: $('volume'), speedBtn: $('speedBtn'),
  speedMenu: $('speedMenu'), fsBtn: $('fsBtn'),
  timeline: $('timeline'), thumbs: $('thumbs'), hStart: $('hStart'), hEnd: $('hEnd'),
  startLabel: $('startLabel'), endLabel: $('endLabel'), lenLabel: $('lenLabel'),
  resetTrim: $('resetTrim'), previewBtn: $('previewBtn'), trimFormat: $('trimFormat'), trimDl: $('trimDl'),
  exportModal: $('exportModal'), exportTitle: $('exportTitle'), exportBar: $('exportBar'),
  exportLabel: $('exportLabel'), exportCancel: $('exportCancel'),
  toasts: $('toasts')
};
const video = els.video;

const ICONS = {
  error: '<svg viewBox="0 0 24 24"><path d="M12 3 2 21h20L12 3Z"/><path d="M12 10v4M12 17.5v.01"/></svg>',
  empty: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>',
  deleted: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  tab: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>',
  screen: '<svg viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>'
};

const MIN_RANGE = 0.1; // seconds
const NUDGE = 0.1;

// ---------------------------------------------------------------- state
const state = {
  settings: { ...DEFAULT_SETTINGS },
  id: null,
  meta: null,
  blob: null,          // playable blob (WebM duration-patched when needed)
  url: null,           // object URL of `blob` for the player
  duration: 0,         // seconds
  start: 0, end: 0,    // trim range (seconds)
  selHandle: null,     // 'start' | 'end' | null
  previewing: false,
  exporting: null,     // AbortController
  loadToken: 0,
  recordings: []
};

// ---------------------------------------------------------------- utils
function fmtTime(sec, tenths = false) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  if (tenths) {
    const t = Math.round(sec * 10) / 10;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    const h = Math.floor(m / 60);
    const ss = s.toFixed(1).padStart(4, '0').replace('.', ',');
    return h ? `${h}:${String(m % 60).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }
  const t = Math.floor(sec);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toLocaleString('tr-TR', { maximumFractionDigits: i >= 2 ? 1 : 0 })} ${u[i]}`;
}

function fmtDate(ms) {
  try {
    return new Date(ms).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch { return ''; }
}

const containerOf = mime => (/mp4/i.test(mime || '') ? 'mp4' : 'webm');
const extOf = mime => (containerOf(mime) === 'mp4' ? '.mp4' : '.webm');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function lsGet(k, def) { try { const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch { return def; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }

function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  els.toasts.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, kind === 'error' ? 5000 : 3000);
}

function once(target, event) {
  return new Promise((resolve, reject) => {
    const ok = () => { off(); resolve(); };
    const bad = () => { off(); reject(new Error('media error')); };
    const off = () => { target.removeEventListener(event, ok); target.removeEventListener('error', bad); };
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });
}

// ---------------------------------------------------------------- view states
function showState(kind, { title = '', text = '' } = {}) {
  els.loading.hidden = kind !== 'loading';
  els.msgState.hidden = !['error', 'empty', 'deleted'].includes(kind);
  els.content.hidden = kind !== 'content';
  if (kind === 'error' || kind === 'empty' || kind === 'deleted') {
    els.msgIcon.className = `state-icon ${kind === 'error' ? 'error' : 'empty'}`;
    els.msgIcon.innerHTML = ICONS[kind === 'error' ? 'error' : kind === 'deleted' ? 'deleted' : 'empty'];
    els.msgTitle.textContent = title;
    els.msgText.textContent = text;
  }
}

function setHeaderEnabled(on) {
  els.deleteBtn.disabled = !on;
  els.dlBtn.disabled = !on;
  els.dlMenuBtn.disabled = !on;
}

function resetHeader() {
  els.metaTitle.textContent = 'Kayıtlarım';
  els.metaSub.hidden = true;
  document.title = 'FullSS – Kayıtlarım';
  setHeaderEnabled(false);
}

function updateHeader() {
  const m = state.meta;
  els.metaTitle.textContent = m.title || 'Adsız kayıt';
  els.metaTitle.title = m.title || '';
  document.title = `${m.title || 'Video kaydı'} – FullSS`;
  els.metaSub.hidden = false;
  if (m.url && /^https?:/i.test(m.url)) { els.metaUrl.href = m.url; } else { els.metaUrl.removeAttribute('href'); }
  els.metaUrl.textContent = m.url || '';
  els.metaUrl.title = m.url || '';
  els.metaUrl.hidden = !m.url;
  els.metaDuration.textContent = fmtTime(state.duration || (m.durationMs || 0) / 1000);
  const w = video.videoWidth || m.width, h = video.videoHeight || m.height;
  els.metaRes.hidden = !(w && h);
  els.metaRes.textContent = `${w}×${h}`;
  els.metaSize.textContent = fmtBytes(state.blob?.size ?? m.size);
  const c = containerOf(state.blob?.type || m.mimeType).toUpperCase();
  els.metaFormat.textContent = c;
  els.metaFormat.title = m.mimeType || '';
  els.metaPartial.hidden = !!m.complete;
  els.dlFmt.textContent = c;
  els.dlOrigInfo.textContent = `${c} · ${fmtBytes(state.blob?.size ?? m.size)} · yeniden kodlama yok`;
  const orig = containerOf(state.blob?.type || m.mimeType);
  for (const [fmt, info] of [['mp4', els.dlMp4Info], ['webm', els.dlWebmInfo]]) {
    const btn = els.dlMenu.querySelector(`[data-dl="${fmt}"]`);
    if (fmt === orig) { info.textContent = 'Orijinal biçim – hemen indirilir'; btn.disabled = false; }
    else if (!canEncode(fmt)) { info.textContent = 'Bu tarayıcıda desteklenmiyor'; btn.disabled = true; }
    else { info.textContent = `Dönüştürülür (gerçek zamanlı, ~${fmtTime(state.duration)})`; btn.disabled = false; }
  }
}

// ---------------------------------------------------------------- recordings list
async function refreshList() {
  try {
    state.recordings = await listRecordings();
  } catch (e) {
    console.error(e);
    state.recordings = [];
  }
  renderList();
}

function renderList() {
  const list = state.recordings;
  els.recList.textContent = '';
  els.recCount.textContent = list.length ? String(list.length) : '';
  els.sideEmpty.hidden = list.length > 0;
  for (const r of list) {
    const b = document.createElement('button');
    b.className = 'rec-item' + (r.id === state.id ? ' active' : '');
    b.setAttribute('role', 'listitem');
    b.dataset.id = r.id;
    b.title = [r.title, r.url].filter(Boolean).join('\n');
    const ico = document.createElement('span');
    ico.className = 'rec-ico';
    ico.innerHTML = r.mode === 'screen' ? ICONS.screen : ICONS.tab;
    const body = document.createElement('span');
    body.className = 'rec-body';
    const title = document.createElement('div');
    title.className = 'rec-title';
    title.textContent = r.title || 'Adsız kayıt';
    const sub = document.createElement('div');
    sub.className = 'rec-sub';
    const parts = [fmtDate(r.createdAt), fmtTime((r.durationMs || 0) / 1000), fmtBytes(r.size || 0)];
    for (const p of parts) { const s = document.createElement('span'); s.textContent = p; sub.appendChild(s); }
    if (!r.complete) {
      const tag = document.createElement('span');
      tag.className = 'tag-partial';
      tag.textContent = 'yarım';
      tag.title = 'Kayıt düzgün tamamlanmamış veya hâlâ sürüyor';
      sub.appendChild(tag);
    }
    body.append(title, sub);
    b.append(ico, body);
    els.recList.appendChild(b);
  }
}

els.recList.addEventListener('click', e => {
  const item = e.target.closest('.rec-item');
  if (!item) return;
  document.body.classList.remove('list-open');
  if (item.dataset.id !== state.id) openRecording(item.dataset.id);
});

function setListVisible(show) {
  const narrow = matchMedia('(max-width: 900px)').matches;
  if (narrow) {
    document.body.classList.toggle('list-open', show);
  } else {
    document.body.classList.toggle('list-hidden', !show);
    lsSet('fullss.video.listHidden', !show);
  }
  els.listToggle.setAttribute('aria-pressed', String(show));
}
els.listToggle.addEventListener('click', () => {
  const narrow = matchMedia('(max-width: 900px)').matches;
  const visible = narrow ? document.body.classList.contains('list-open') : !document.body.classList.contains('list-hidden');
  setListVisible(!visible);
});
els.scrim.addEventListener('click', () => setListVisible(false));

// ---------------------------------------------------------------- loading a recording
function releaseCurrent() {
  stopPreview();
  cancelThumbs();
  video.pause();
  video.removeAttribute('src');
  try { video.load(); } catch { /* ignore */ }
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = null;
  state.blob = null;
  state.meta = null;
  state.duration = 0;
}

async function openRecording(id) {
  if (state.exporting) { toast('Önce dışa aktarma işleminin bitmesini bekleyin', 'error'); return; }
  const token = ++state.loadToken;
  releaseCurrent();
  state.id = id || null;
  const url = new URL(location.href);
  if (id) url.searchParams.set('id', id); else url.searchParams.delete('id');
  history.replaceState(null, '', url);
  renderList();

  if (!id) {
    resetHeader();
    if (state.recordings.length) {
      showState('empty', { title: 'Bir kayıt seçin', text: 'Oynatmak, kırpmak veya indirmek için soldaki listeden bir kayıt seçin.' });
    } else {
      showState('empty', { title: 'Henüz kayıt yok', text: 'Araç çubuğundaki FullSS simgesinden “Video kaydı” sekmesini açın veya Alt+Shift+R ile kayda başlayın.' });
    }
    return;
  }

  resetHeader();
  els.metaTitle.textContent = 'Yükleniyor…';
  els.loadingText.textContent = 'Video parçaları birleştiriliyor…';
  showState('loading');
  try {
    const meta = await getRecording(id);
    if (token !== state.loadToken) return;
    if (!meta) {
      resetHeader();
      showState('error', { title: 'Kayıt bulunamadı', text: 'Bu kayıt silinmiş veya 7 günden eski olduğu için otomatik olarak temizlenmiş olabilir.' });
      return;
    }
    let blob = await getRecordingBlob(id);
    if (token !== state.loadToken) return;
    if (!blob || !blob.size) {
      resetHeader();
      els.metaTitle.textContent = meta.title || 'Adsız kayıt';
      showState('error', {
        title: meta.complete ? 'Kayıt verisi boş' : 'Kayıt henüz hazır değil',
        text: meta.complete ? 'Bu kayda ait video verisi bulunamadı.' : 'Kayıt hâlâ sürüyor olabilir. Kayıt bittiğinde bu sayfa otomatik olarak yenilenir.'
      });
      state.meta = meta;
      return;
    }
    // WebM from MediaRecorder has no Duration – patch the EBML header.
    if (isWebm(blob.type) && meta.durationMs > 0 && (await readWebmDuration(blob)) == null) {
      els.loadingText.textContent = 'Video süresi düzeltiliyor…';
      blob = await fixWebmDuration(blob, meta.durationMs);
      if (token !== state.loadToken) return;
    }
    state.meta = meta;
    state.blob = blob;
    state.url = URL.createObjectURL(blob);
    video.src = state.url;
    await once(video, 'loadedmetadata');
    if (token !== state.loadToken) return;
    state.duration = await resolveDuration(token);
    if (token !== state.loadToken) return;
    // Still no usable duration (e.g. crashed recording without meta.durationMs): patch with the probed one
    // so downloads get a seekable file too.
    if (isWebm(blob.type) && (await readWebmDuration(state.blob)) == null && state.duration > 0) {
      state.blob = await fixWebmDuration(state.blob, state.duration * 1000);
    }
    state.start = 0;
    state.end = state.duration;
    state.selHandle = null;
    updateHeader();
    setHeaderEnabled(true);
    els.trimFormat.value = canEncode(containerOf(blob.type)) ? containerOf(blob.type) : (canEncode('mp4') ? 'mp4' : 'webm');
    for (const opt of els.trimFormat.options) opt.disabled = !canEncode(opt.value);
    showState('content');
    renderTrim();
    updatePlayerUi();
    requestAnimationFrame(() => buildThumbs(token));
  } catch (e) {
    console.error(e);
    if (token !== state.loadToken) return;
    resetHeader();
    showState('error', { title: 'Video açılamadı', text: 'Kayıt okunamadı veya bu tarayıcı videoyu çözemiyor.' });
  }
}

// Returns the duration in seconds. Falls back to the "seek to the end" trick and finally to meta.durationMs.
async function resolveDuration(token) {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  try {
    const got = new Promise(resolve => {
      const onChange = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) { video.removeEventListener('durationchange', onChange); resolve(video.duration); }
      };
      video.addEventListener('durationchange', onChange);
      setTimeout(() => { video.removeEventListener('durationchange', onChange); resolve(null); }, 5000);
    });
    video.currentTime = 1e101;
    const d = await got;
    if (token === state.loadToken) { video.currentTime = 0; }
    if (d) return d;
  } catch { /* ignore */ }
  return (state.meta?.durationMs || 0) / 1000;
}

// ---------------------------------------------------------------- player
let speed = clamp(Number(lsGet('fullss.video.speed', 1)) || 1, 0.5, 2);
video.volume = clamp(Number(lsGet('fullss.video.volume', 1)), 0, 1);
video.muted = !!lsGet('fullss.video.muted', false);

function setRangeFill(input) {
  const min = Number(input.min), max = Number(input.max), v = Number(input.value);
  input.style.setProperty('--p', `${((v - min) / (max - min || 1)) * 100}%`);
}

let seeking = false;
function updatePlayerUi() {
  const d = state.duration || 0;
  const t = video.currentTime || 0;
  els.player.classList.toggle('playing', !video.paused && !video.ended);
  els.player.classList.toggle('muted', video.muted || video.volume === 0);
  els.playBtn.setAttribute('aria-label', video.paused ? 'Oynat' : 'Duraklat');
  els.timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
  if (!seeking) {
    els.seek.value = d ? String(Math.round((t / d) * 1000)) : '0';
    setRangeFill(els.seek);
  }
  els.volume.value = String(video.muted ? 0 : video.volume);
  setRangeFill(els.volume);
  els.speedBtn.textContent = `${String(speed).replace('.', ',')}×`;
  for (const b of els.speedMenu.querySelectorAll('button')) b.classList.toggle('active', Number(b.dataset.rate) === speed);
  els.timeline.style.setProperty('--ph', `${d ? clamp(t / d, 0, 1) * 100 : 0}%`);
}

function togglePlay() {
  if (els.content.hidden) return;
  if (video.paused || video.ended) {
    if (state.previewing && (video.currentTime >= state.end - 0.02 || video.currentTime < state.start)) video.currentTime = state.start;
    video.play().catch(() => {});
  } else {
    video.pause();
  }
}

video.playbackRate = speed;
video.addEventListener('play', updatePlayerUi);
video.addEventListener('pause', () => { updatePlayerUi(); });
video.addEventListener('ended', () => { stopPreview(); updatePlayerUi(); });
video.addEventListener('timeupdate', () => { checkPreviewEnd(); updatePlayerUi(); });
video.addEventListener('seeked', updatePlayerUi);
video.addEventListener('volumechange', updatePlayerUi);
video.addEventListener('ratechange', () => { if (video.playbackRate !== speed) video.playbackRate = speed; });
video.addEventListener('loadedmetadata', () => { video.playbackRate = speed; });
video.addEventListener('click', togglePlay);
video.addEventListener('dblclick', toggleFullscreen);
els.bigPlay.addEventListener('click', togglePlay);
els.playBtn.addEventListener('click', togglePlay);

// smooth playhead while playing
(function tick() {
  if (!video.paused && !els.content.hidden) {
    checkPreviewEnd();
    els.timeline.style.setProperty('--ph', `${state.duration ? clamp(video.currentTime / state.duration, 0, 1) * 100 : 0}%`);
  }
  requestAnimationFrame(tick);
})();

els.seek.addEventListener('input', () => {
  seeking = true;
  setRangeFill(els.seek);
  const t = (Number(els.seek.value) / 1000) * state.duration;
  video.currentTime = t;
  els.timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(state.duration)}`;
});
els.seek.addEventListener('change', () => { seeking = false; updatePlayerUi(); });

els.muteBtn.addEventListener('click', () => {
  if (video.muted || video.volume === 0) { video.muted = false; if (video.volume === 0) video.volume = 0.5; }
  else video.muted = true;
  lsSet('fullss.video.muted', video.muted);
  lsSet('fullss.video.volume', video.volume);
});
els.volume.addEventListener('input', () => {
  const v = Number(els.volume.value);
  video.volume = v;
  video.muted = v === 0;
  lsSet('fullss.video.muted', video.muted);
  lsSet('fullss.video.volume', v);
});

els.speedBtn.addEventListener('click', e => { e.stopPropagation(); els.speedMenu.hidden = !els.speedMenu.hidden; });
els.speedMenu.addEventListener('click', e => {
  const b = e.target.closest('button[data-rate]');
  if (!b) return;
  speed = Number(b.dataset.rate);
  video.playbackRate = speed;
  lsSet('fullss.video.speed', speed);
  els.speedMenu.hidden = true;
  updatePlayerUi();
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else els.player.requestFullscreen().catch(() => {});
}
els.fsBtn.addEventListener('click', toggleFullscreen);

// auto-hide controls while playing
let idleTimer = 0;
function poke() {
  els.player.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!video.paused && els.speedMenu.hidden) els.player.classList.add('idle'); }, 2200);
}
els.player.addEventListener('pointermove', poke);
els.player.addEventListener('pointerleave', () => { if (!video.paused) els.player.classList.add('idle'); });
video.addEventListener('play', poke);
video.addEventListener('pause', () => els.player.classList.remove('idle'));

// ---------------------------------------------------------------- trim
function renderTrim() {
  const d = state.duration || 1;
  els.timeline.style.setProperty('--s', `${(state.start / d) * 100}%`);
  els.timeline.style.setProperty('--e', `${(state.end / d) * 100}%`);
  els.startLabel.textContent = fmtTime(state.start, true);
  els.endLabel.textContent = fmtTime(state.end, true);
  els.lenLabel.textContent = fmtTime(state.end - state.start, true);
  els.hStart.classList.toggle('selected', state.selHandle === 'start');
  els.hEnd.classList.toggle('selected', state.selHandle === 'end');
  for (const [h, v] of [[els.hStart, state.start], [els.hEnd, state.end]]) {
    h.setAttribute('aria-valuemin', '0');
    h.setAttribute('aria-valuemax', String(Math.round(state.duration * 10) / 10));
    h.setAttribute('aria-valuenow', String(Math.round(v * 10) / 10));
    h.setAttribute('aria-valuetext', fmtTime(v, true));
  }
  const full = state.start <= 0.001 && state.end >= state.duration - 0.001;
  els.resetTrim.disabled = full;
  els.trimDl.title = full ? 'Tüm videoyu seçili biçimde yeniden kodlayıp indir' : 'Seçili aralığı yeniden kodlayıp indir';
}

function setHandle(which, t, { seekVideo = true } = {}) {
  const d = state.duration;
  if (which === 'start') state.start = clamp(t, 0, Math.max(0, state.end - MIN_RANGE));
  else state.end = clamp(t, Math.min(d, state.start + MIN_RANGE), d);
  renderTrim();
  if (seekVideo && video.paused) video.currentTime = which === 'start' ? state.start : state.end;
}

function timeAt(clientX) {
  const r = els.timeline.getBoundingClientRect();
  return clamp((clientX - r.left) / r.width, 0, 1) * state.duration;
}

function selectHandle(which) {
  state.selHandle = which;
  renderTrim();
}

for (const [el, which] of [[els.hStart, 'start'], [els.hEnd, 'end']]) {
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    el.focus({ preventScroll: true });
    selectHandle(which);
    stopPreview();
    video.pause();
    el.setPointerCapture(e.pointerId);
    const r = el.getBoundingClientRect();
    // keep the grab offset so the handle doesn't jump
    const edge = which === 'start' ? r.right : r.left;
    const offset = e.clientX - edge;
    const move = ev => setHandle(which, timeAt(ev.clientX - offset));
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('focus', () => selectHandle(which));
}

// click / drag on the strip scrubs the playhead
els.timeline.addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.target.closest('.handle') || !state.duration) return;
  e.preventDefault();
  state.selHandle = null;
  renderTrim();
  stopPreview();
  const wasPlaying = !video.paused;
  video.pause();
  els.timeline.setPointerCapture(e.pointerId);
  const scrub = ev => { video.currentTime = timeAt(ev.clientX); updatePlayerUi(); };
  scrub(e);
  const up = () => {
    els.timeline.removeEventListener('pointermove', scrub);
    els.timeline.removeEventListener('pointerup', up);
    els.timeline.removeEventListener('pointercancel', up);
    if (wasPlaying) video.play().catch(() => {});
  };
  els.timeline.addEventListener('pointermove', scrub);
  els.timeline.addEventListener('pointerup', up);
  els.timeline.addEventListener('pointercancel', up);
});

els.resetTrim.addEventListener('click', () => {
  state.start = 0;
  state.end = state.duration;
  renderTrim();
});

// preview: play only the selected range
function startPreview() {
  state.previewing = true;
  els.previewBtn.classList.add('active');
  els.previewBtn.querySelector('span').textContent = 'Durdur';
  video.currentTime = state.start;
  video.play().catch(() => stopPreview());
}
function stopPreview() {
  if (!state.previewing) return;
  state.previewing = false;
  els.previewBtn.classList.remove('active');
  els.previewBtn.querySelector('span').textContent = 'Önizle';
}
function checkPreviewEnd() {
  if (state.previewing && !video.paused && video.currentTime >= state.end) {
    video.pause();
    video.currentTime = state.end;
    stopPreview();
  }
}
els.previewBtn.addEventListener('click', () => {
  if (state.previewing) { video.pause(); stopPreview(); } else startPreview();
});

// ---------------------------------------------------------------- thumbnails
let thumbJob = null;
function cancelThumbs() {
  if (thumbJob) { thumbJob.cancelled = true; thumbJob.cleanup(); thumbJob = null; }
  els.thumbs.textContent = '';
}

async function buildThumbs(token) {
  cancelThumbs();
  if (!state.url || !state.duration) return;
  const aspect = (video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 16 / 9;
  const box = els.timeline.getBoundingClientRect();
  const h = box.height || 64;
  const count = clamp(Math.round(box.width / (h * aspect)), 6, 16);
  const dpr = Math.min(2, devicePixelRatio || 1);
  const cw = Math.round(h * aspect * dpr), ch = Math.round(h * dpr);
  const canvases = [];
  for (let i = 0; i < count; i++) {
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    els.thumbs.appendChild(c);
    canvases.push(c);
  }
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.playsInline = true;
  const job = { cancelled: false, cleanup: () => { v.removeAttribute('src'); try { v.load(); } catch { /* ignore */ } } };
  thumbJob = job;
  try {
    v.src = state.url;
    await once(v, 'loadeddata');
    for (let i = 0; i < count; i++) {
      if (job.cancelled || token !== state.loadToken) return;
      const t = Math.min(state.duration - 0.05, ((i + 0.5) / count) * state.duration);
      v.currentTime = Math.max(0, t);
      await Promise.race([once(v, 'seeked'), new Promise(r => setTimeout(r, 4000))]);
      if (job.cancelled) return;
      const ctx = canvases[i].getContext('2d');
      try { ctx.drawImage(v, 0, 0, cw, ch); canvases[i].classList.add('ready'); } catch { /* ignore */ }
    }
  } catch (e) {
    console.warn('thumbnails failed', e);
  } finally {
    if (thumbJob === job) { job.cleanup(); thumbJob = null; }
  }
}

let resizeTimer = 0;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  const prevCount = els.thumbs.childElementCount;
  resizeTimer = setTimeout(() => {
    if (!state.url || els.content.hidden) return;
    const box = els.timeline.getBoundingClientRect();
    const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
    const want = clamp(Math.round(box.width / ((box.height || 64) * aspect)), 6, 16);
    if (want !== prevCount) buildThumbs(state.loadToken);
  }, 300);
}).observe(els.timeline);

// ---------------------------------------------------------------- downloads
const pendingUrls = new Map(); // downloadId -> objectURL
if (chrome.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener(d => {
    if (!pendingUrls.has(d.id)) return;
    const st = d.state?.current;
    if (st === 'complete' || st === 'interrupted') {
      URL.revokeObjectURL(pendingUrls.get(d.id));
      pendingUrls.delete(d.id);
      if (st === 'interrupted' && d.error?.current !== 'USER_CANCELED') toast('İndirme başarısız oldu', 'error');
    }
  });
}

async function downloadBlob(blob, suffix = '') {
  const m = state.meta;
  const base = buildFilename(state.settings.videoFilenameTemplate || DEFAULT_SETTINGS.videoFilenameTemplate, {
    url: m.url, title: m.title, mode: m.mode, date: new Date(m.createdAt || Date.now())
  });
  const filename = base + suffix + extOf(blob.type);
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: !!state.settings.saveAs });
    if (id == null) { URL.revokeObjectURL(url); return; }
    pendingUrls.set(id, url);
    setTimeout(() => { if (pendingUrls.has(id)) { URL.revokeObjectURL(url); pendingUrls.delete(id); } }, 10 * 60 * 1000);
    toast(`İndiriliyor: ${filename}`, 'success');
  } catch (e) {
    URL.revokeObjectURL(url);
    console.error(e);
    toast('İndirme başlatılamadı', 'error');
  }
}

async function downloadAs(fmt) {
  if (!state.blob) return;
  const orig = containerOf(state.blob.type);
  if (fmt === 'original' || fmt === orig) return downloadBlob(state.blob);
  await runExport({ start: 0, end: state.duration, format: fmt, suffix: '', title: `${fmt.toUpperCase()} biçimine dönüştürülüyor` });
}

async function runExport({ start, end, format, suffix, title }) {
  if (state.exporting || !state.blob) return;
  if (!canEncode(format)) { toast(`Bu tarayıcı ${format.toUpperCase()} kaydını desteklemiyor`, 'error'); return; }
  stopPreview();
  video.pause();
  const ac = new AbortController();
  state.exporting = ac;
  els.exportTitle.textContent = title;
  els.exportBar.style.width = '0%';
  els.exportLabel.textContent = `%0 · ${fmtTime(0)} / ${fmtTime(end - start)}`;
  els.exportModal.hidden = false;
  els.exportCancel.focus();
  try {
    const out = await reencode(state.blob, {
      start, end, format, signal: ac.signal,
      onProgress: (f, t) => {
        els.exportBar.style.width = `${(f * 100).toFixed(1)}%`;
        els.exportLabel.textContent = `%${Math.floor(f * 100)} · ${fmtTime(Math.max(0, t - start))} / ${fmtTime(end - start)}`;
      }
    });
    if (ac.signal.aborted) return;
    if (!out.size) throw new Error('empty output');
    await downloadBlob(out, suffix);
  } catch (e) {
    if (e?.name === 'AbortError' || ac.signal.aborted) toast('Dışa aktarma iptal edildi');
    else { console.error(e); toast(`Dışa aktarma başarısız: ${e?.message || e}`, 'error'); }
  } finally {
    state.exporting = null;
    els.exportModal.hidden = true;
  }
}
els.exportCancel.addEventListener('click', () => state.exporting?.abort());

els.trimDl.addEventListener('click', () => {
  const full = state.start <= 0.001 && state.end >= state.duration - 0.001;
  const fmt = els.trimFormat.value;
  if (full && fmt === containerOf(state.blob?.type)) { downloadBlob(state.blob); return; }
  runExport({
    start: state.start, end: state.end, format: fmt, suffix: full ? '' : '-kirpilmis',
    title: full ? `${fmt.toUpperCase()} biçimine dönüştürülüyor` : 'Kırpılmış video hazırlanıyor'
  });
});

// header download split button
els.dlBtn.addEventListener('click', () => downloadAs('original'));
els.dlMenuBtn.addEventListener('click', e => {
  e.stopPropagation();
  const open = els.dlMenu.hidden;
  els.dlMenu.hidden = !open;
  els.dlMenuBtn.setAttribute('aria-expanded', String(open));
  if (open) els.dlMenu.querySelector('button:not(:disabled)')?.focus();
});
els.dlMenu.addEventListener('click', e => {
  const b = e.target.closest('button[data-dl]');
  if (!b || b.disabled) return;
  closeMenus();
  downloadAs(b.dataset.dl);
});
function closeMenus() {
  els.dlMenu.hidden = true;
  els.dlMenuBtn.setAttribute('aria-expanded', 'false');
  els.speedMenu.hidden = true;
}
document.addEventListener('click', e => {
  if (!e.target.closest('#dlSplit')) { els.dlMenu.hidden = true; els.dlMenuBtn.setAttribute('aria-expanded', 'false'); }
  if (!e.target.closest('.speed')) els.speedMenu.hidden = true;
});

// ---------------------------------------------------------------- delete
els.deleteBtn.addEventListener('click', async () => {
  if (!state.id || state.exporting) return;
  const name = state.meta?.title ? `“${state.meta.title}” kaydı` : 'Bu kayıt';
  if (!confirm(`${name} kalıcı olarak silinsin mi?\nBu işlem geri alınamaz.`)) return;
  const id = state.id;
  try {
    releaseCurrent();
    await deleteRecording(id);
    state.loadToken++;
    state.id = null;
    const url = new URL(location.href);
    url.searchParams.delete('id');
    history.replaceState(null, '', url);
    resetHeader();
    await refreshList();
    showState('deleted', {
      title: 'Kayıt silindi',
      text: state.recordings.length ? 'Listeden başka bir kayıt seçebilirsiniz.' : 'Başka kayıt bulunmuyor.'
    });
    toast('Kayıt silindi', 'success');
  } catch (e) {
    console.error(e);
    toast('Kayıt silinemedi', 'error');
  }
});

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!els.dlMenu.hidden || !els.speedMenu.hidden) { closeMenus(); return; }
    if (document.body.classList.contains('list-open')) { setListVisible(false); return; }
    if (state.selHandle) { state.selHandle = null; renderTrim(); document.activeElement?.blur(); }
    return;
  }
  if (els.content.hidden || state.exporting || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range') return;
  if (tag === 'SELECT' || tag === 'TEXTAREA' || e.target.isContentEditable) return;
  const onRange = tag === 'INPUT';

  switch (e.key) {
    case ' ':
    case 'k':
    case 'K':
      if (e.key === ' ' && tag === 'BUTTON' && !e.target.classList.contains('handle')) return; // let buttons activate
      e.preventDefault();
      togglePlay();
      break;
    case 'ArrowLeft':
    case 'ArrowRight': {
      if (onRange) return; // native slider behaviour
      e.preventDefault();
      const dir = e.key === 'ArrowLeft' ? -1 : 1;
      if (state.selHandle) {
        const step = (e.shiftKey ? 1 : NUDGE) * dir;
        setHandle(state.selHandle, (state.selHandle === 'start' ? state.start : state.end) + step);
      } else {
        video.currentTime = clamp(video.currentTime + dir * (e.shiftKey ? 1 : 5), 0, state.duration);
      }
      break;
    }
    case 'f':
    case 'F': e.preventDefault(); toggleFullscreen(); break;
    case 'm':
    case 'M': e.preventDefault(); els.muteBtn.click(); break;
    case 'i':
    case 'I': e.preventDefault(); selectHandle('start'); setHandle('start', video.currentTime, { seekVideo: false }); break;
    case 'o':
    case 'O': e.preventDefault(); selectHandle('end'); setHandle('end', video.currentTime, { seekVideo: false }); break;
    case 'Home': if (!onRange) { e.preventDefault(); video.currentTime = state.selHandle ? state.start : 0; } break;
    case 'End': if (!onRange) { e.preventDefault(); video.currentTime = state.selHandle ? state.end : state.duration; } break;
    default: break;
  }
});

window.addEventListener('beforeunload', e => {
  if (state.exporting) { e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------- live updates from the recorder
try {
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type !== MSG.REC_STATE) return false;
    if (msg.state?.status === REC_STATUS.IDLE) {
      refreshList().then(() => {
        // the open recording was still being written – reload it now that it's finished
        if (state.id && state.meta && !state.meta.complete && !state.exporting) openRecording(state.id);
      });
    }
    return false;
  });
} catch { /* not in an extension context */ }

// ---------------------------------------------------------------- init
(async function init() {
  if (lsGet('fullss.video.listHidden', false)) document.body.classList.add('list-hidden');
  els.listToggle.setAttribute('aria-pressed', String(!matchMedia('(max-width: 900px)').matches && !document.body.classList.contains('list-hidden')));
  try { state.settings = await getSettings(); } catch { /* defaults */ }
  const id = new URLSearchParams(location.search).get('id');
  showState('loading');
  await refreshList();
  await openRecording(id);
})();
