// FullSS offscreen document (tab mode): acquires the tab stream (+ mic) from a tabCapture stream id and
// records it with the shared engine (recorder-core.js). Controlled by src/background/recorder.js through
// the internal protocol in src/background/rec-protocol.js (messages with target:'offscreen').
import { OFF, TARGET_OFFSCREEN, QUALITY } from '../background/rec-protocol.js';
import { createSession, engineCommand, stopTracks } from './recorder-core.js';

/** Current session or null. */
let session = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== TARGET_OFFSCREEN || typeof msg.type !== 'string') return false;
  if (sender.tab) return false; // only the service worker may control recording
  let p;
  if (msg.type === OFF.ACQUIRE) p = acquire(msg);
  else p = engineCommand(session && !session.closed ? session : null, msg);
  if (!p) return false;
  p.then(sendResponse, e => sendResponse({ ok: false, error: e?.message || 'Kayıt hatası.' }));
  return true;
});

async function acquire(m) {
  if (session && !session.closed) await session.cleanup();
  session = null;

  const q = QUALITY[m.quality] || QUALITY['1080p'];
  const fps = Number(m.fps) || 30;
  const base = { chromeMediaSource: 'tab', chromeMediaSourceId: m.streamId };
  // min < max with a different aspect ratio → Chrome uses the "any within limit" resize policy,
  // so the output keeps the tab's aspect ratio instead of letterboxing to 16:9.
  const video = { mandatory: { ...base, minWidth: 2, minHeight: 2, maxWidth: q.width, maxHeight: q.height, maxFrameRate: fps } };

  let main;
  try {
    main = await navigator.mediaDevices.getUserMedia({
      audio: m.tabAudio ? { mandatory: { ...base } } : false,
      video
    });
  } catch (e) {
    if (!m.tabAudio || e?.name === 'NotAllowedError') return { ok: false, error: streamError(e) };
    // Audio could not be captured: the stream id is single-use, so this retry may fail as well.
    try {
      main = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    } catch (e2) {
      return { ok: false, error: streamError(e2) };
    }
  }

  let mic = null;
  if (m.mic) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') {
        stopTracks(main);
        return { ok: false, micDenied: true, error: 'Mikrofon izni gerekiyor.' };
      }
      mic = null; // no microphone device etc. → record without mic
    }
  }

  try {
    session = createSession({
      recordingId: m.recordingId, format: m.format, quality: m.quality, meta: m.meta,
      main, mic, playSourceAudio: true // capturing tab audio mutes the tab for the user: play it back
    });
  } catch (e) {
    stopTracks(main);
    if (mic) stopTracks(mic);
    return { ok: false, error: e?.message || 'Görüntü akışı alınamadı.' };
  }
  return { ok: true, mic: session.mic, width: session.width, height: session.height };
}

function streamError(e) {
  return e?.name ? `Sekme yakalanamadı (${e.name}).` : 'Sekme yakalanamadı.';
}
