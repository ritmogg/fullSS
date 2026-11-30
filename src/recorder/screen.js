// FullSS screen-recording window (screen mode). Opened by the service worker (recorder.js) on
// REC_START {mode:'screen'}. The user clicks the button (user gesture) → getDisplayMedia (+ mic) →
// the shared engine (recorder-core.js) records here. The SW drives it with the same internal
// messages as the offscreen document, addressed with target:'screen'.
import { MSG } from '../shared/constants.js';
import { OFF, TARGET_SCREEN, TARGET_SW, QUALITY } from '../background/rec-protocol.js';
import { createSession, engineCommand, stopTracks } from '../offscreen/recorder-core.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const opts = {
  recordingId: params.get('id') || '',
  quality: QUALITY[params.get('quality')] ? params.get('quality') : '1080p',
  fps: Number(params.get('fps')) || 30,
  format: params.get('format') === 'webm' ? 'webm' : 'mp4',
  mic: params.get('mic') === '1',
  audio: params.get('audio') === '1'
};

let session = null;
let recState = null;
let timer = null;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function show(view) {
  for (const v of ['intro', 'wait', 'rec', 'done']) $(`view-${v}`).hidden = v !== view;
}

function introError(text) {
  show('intro');
  $('choose').disabled = false;
  $('intro-msg').textContent = text;
  $('intro-msg').hidden = !text;
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function elapsed() {
  if (!recState) return 0;
  if (recState.status === 'recording' && recState.startedAt) return Date.now() - recState.startedAt;
  return recState.elapsedMs || 0;
}

function renderRec() {
  const s = recState?.status;
  const paused = s === 'paused';
  const text = fmt(elapsed());
  $('timer').textContent = text;
  $('dot').classList.toggle('paused', paused);
  $('rec-status').textContent = paused ? 'Duraklatıldı' : s === 'recording' ? 'Kaydediliyor' : 'Başlatılıyor…';
  $('pause-label').textContent = paused ? 'Devam' : 'Duraklat';
  $('ico-pause').hidden = paused;
  $('ico-play').hidden = !paused;
  $('pause').disabled = !(s === 'recording' || s === 'paused');
  document.title = `${paused ? '❚❚' : '●'} ${text} – FullSS`;
}

function startTimer() {
  if (!timer) timer = setInterval(renderRec, 250);
  renderRec();
}

function stopTimer() {
  clearInterval(timer);
  timer = null;
}

function onState(state) {
  if (!state || (state.recordingId && state.recordingId !== opts.recordingId)) return;
  recState = state;
  if (state.status === 'recording' || state.status === 'paused' || state.status === 'countdown') {
    if (session) {
      show('rec');
      startTimer();
    }
  } else if (state.status === 'saving') {
    stopTimer();
    show('done');
    $('done-text').textContent = 'Kaydediliyor…';
    document.title = 'Kaydediliyor… – FullSS';
  } else if (state.status === 'idle' && session) {
    stopTimer();
    show('done');
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (msg.type === MSG.REC_STATE) {
    onState(msg.state);
    return false;
  }
  if (msg.target !== TARGET_SCREEN || sender.tab) return false; // commands only from the SW
  if (msg.recordingId && msg.recordingId !== opts.recordingId) return false;
  const p = engineCommand(session && !session.closed ? session : null, msg);
  if (!p) return false;
  p.then(res => {
    if (msg.type === OFF.STOP) {
      stopTimer();
      show('done');
      $('done-spinner').hidden = true;
      $('done-text').textContent = msg.discard ? 'Kayıt silindi.' : 'Kaydedildi. Video sayfası açılıyor…';
    }
    sendResponse(res);
  }, e => sendResponse({ ok: false, error: e?.message || 'Kayıt hatası.' }));
  return true;
});

function toSW(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: TARGET_SW, type, recordingId: opts.recordingId, ...extra });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function choose() {
  $('choose').disabled = true;
  $('intro-msg').hidden = true;
  const q = QUALITY[opts.quality];

  let display;
  try {
    // Must run directly in the click handler (transient user activation).
    display = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: opts.fps, max: opts.fps },
        width: { ideal: q.width, max: q.width },
        height: { ideal: q.height, max: q.height }
      },
      audio: opts.audio,
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include'
    });
  } catch (e) {
    if (e?.name === 'NotAllowedError' && /system/i.test(e?.message || '')) {
      introError('Ekran kaydı işletim sistemi tarafından engellendi. Sistem ayarlarından tarayıcıya ekran kaydı izni verin.');
      return;
    }
    if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') {
      show('done');
      $('done-spinner').hidden = true;
      $('done-text').textContent = 'İptal edildi.';
      toSW(OFF.SCREEN_CANCEL).catch(() => window.close());
      return;
    }
    introError(`Ekran yakalanamadı${e?.name ? ` (${e.name})` : ''}.`);
    return;
  }

  let mic = null;
  if (opts.mic) {
    show('wait');
    $('wait-text').textContent = 'Mikrofon izni bekleniyor…';
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      mic = null;
      $('mic-warn').textContent = e?.name === 'NotFoundError'
        ? 'Mikrofon bulunamadı; kayıt mikrofonsuz devam ediyor.'
        : 'Mikrofon izni verilmedi; kayıt mikrofonsuz devam ediyor.';
      $('mic-warn').hidden = false;
    }
  }

  try {
    session = createSession({
      recordingId: opts.recordingId,
      format: opts.format,
      quality: opts.quality,
      meta: { id: opts.recordingId, createdAt: Date.now(), mode: 'screen', url: '', title: '' },
      main: display,
      mic,
      playSourceAudio: false // screen/system audio isn't muted by capture
    });
  } catch (e) {
    stopTracks(display);
    if (mic) stopTracks(mic);
    introError(e?.message || 'Görüntü akışı alınamadı.');
    return;
  }

  show('rec');
  startTimer();
  const res = await toSW(OFF.SCREEN_ACQUIRED, { mic: session.mic }).catch(e => ({ ok: false, error: e?.message }));
  if (!res?.ok) {
    await session.cleanup();
    session = null;
    stopTimer();
    introError(res?.error || 'Kayıt başlatılamadı.');
  }
}

// Closing the window ends the recording (the SW saves what reached IndexedDB); ask first.
window.addEventListener('beforeunload', e => {
  const s = recState?.status;
  if (session && !session.closed && (s === 'recording' || s === 'paused')) {
    e.preventDefault();
    e.returnValue = '';
  }
});

function init() {
  const list = [
    opts.quality,
    `${opts.fps} fps`,
    opts.format.toUpperCase(),
    opts.audio ? 'Sistem/sekme sesi' : 'Sistem sesi kapalı',
    opts.mic ? 'Mikrofon açık' : 'Mikrofon kapalı'
  ];
  $('opts').replaceChildren(...list.map(t => Object.assign(document.createElement('li'), { textContent: t })));

  if (!opts.recordingId) {
    introError('Geçersiz kayıt isteği. Kaydı uzantı simgesinden yeniden başlatın.');
    $('choose').disabled = true;
    return;
  }
  $('choose').addEventListener('click', choose);
  $('pause').addEventListener('click', () => {
    const type = recState?.status === 'paused' ? MSG.REC_RESUME : MSG.REC_PAUSE;
    chrome.runtime.sendMessage({ type }).catch(() => {});
  });
  $('stop').addEventListener('click', () => {
    $('stop').disabled = true;
    chrome.runtime.sendMessage({ type: MSG.REC_STOP }).catch(() => {});
  });
  $('cancel').addEventListener('click', () => {
    if (!confirm('Kayıt silinsin mi? Bu işlem geri alınamaz.')) return;
    chrome.runtime.sendMessage({ type: MSG.REC_CANCEL }).catch(() => {});
  });
  show('intro');
}

init();
