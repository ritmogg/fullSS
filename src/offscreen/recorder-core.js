// Shared recording engine: audio mixing, MediaRecorder, IndexedDB chunk writes, RecordingMeta.
// Used by the offscreen document (tab mode) and the screen-recording window (screen mode).
// The caller acquires the MediaStreams; this module does everything after that.
import { putRecording, addChunk } from '../shared/db.js';
import { OFF, TARGET_SW, QUALITY, MIME_MP4, MIME_WEBM, AUDIO_BPS, KEEPALIVE_MS } from '../background/rec-protocol.js';

const KEYFRAME_MS = 2000;
const META_UPDATE_EVERY = 5; // chunks (≈ seconds) between RecordingMeta progress updates

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function notifySW(type, extra = {}) {
  chrome.runtime.sendMessage({ target: TARGET_SW, type, ...extra }).catch(() => {});
}

export function stopTracks(stream) {
  try { stream.getTracks().forEach(t => t.stop()); } catch { /* ignore */ }
}

export function pickMime(format) {
  const list = format === 'webm' ? MIME_WEBM : [...MIME_MP4, ...MIME_WEBM];
  return list.find(t => {
    try { return MediaRecorder.isTypeSupported(t); } catch { return false; }
  }) || '';
}

/**
 * Create a recording session from already-acquired streams.
 * @param {object} p
 * @param {string} p.recordingId
 * @param {'mp4'|'webm'} p.format
 * @param {string} p.quality             '720p' | '1080p' | '1440p' (bitrate)
 * @param {object} p.meta                base RecordingMeta fields {id, createdAt, mode, url, title}
 * @param {MediaStream} p.main           captured tab/screen stream (video + optional audio)
 * @param {MediaStream|null} p.mic       microphone stream or null
 * @param {boolean} p.playSourceAudio    play the captured audio locally (tab capture mutes the tab)
 * Video track 'ended' → OFF.ENDED to the SW; MediaRecorder error → OFF.ERROR; OFF.PING every 20 s.
 */
export function createSession({ recordingId, format, quality, meta, main, mic = null, playSourceAudio = false }) {
  const q = QUALITY[quality] || QUALITY['1080p'];
  const videoTrack = main.getVideoTracks()[0];
  if (!videoTrack) throw new Error('Görüntü akışı alınamadı.');
  try { videoTrack.contentHint = 'detail'; } catch { /* ignore */ }

  // Mix captured audio + mic into one track.
  const sourceAudio = main.getAudioTracks();
  let audioCtx = null;
  let mixedTrack = null;
  if (sourceAudio.length || mic) {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    if (sourceAudio.length) {
      const src = audioCtx.createMediaStreamSource(new MediaStream(sourceAudio));
      src.connect(dest);
      if (playSourceAudio) src.connect(audioCtx.destination);
    }
    if (mic) audioCtx.createMediaStreamSource(mic).connect(dest);
    audioCtx.resume().catch(() => {});
    mixedTrack = dest.stream.getAudioTracks()[0] || null;
  }

  const st = {
    recordingId,
    format,
    bps: q.bps,
    baseMeta: meta || { id: recordingId, createdAt: Date.now(), mode: 'tab', url: '', title: '' },
    streams: [main, mic].filter(Boolean),
    videoTrack,
    audioCtx,
    mixedTrack,
    recorder: null,
    mimeType: '',
    seq: 0,
    size: 0,
    chunkCount: 0,
    writeChain: Promise.resolve(),
    writeError: null,
    stopped: null,
    stopPromise: null,
    accumulated: 0,
    activeSince: 0,
    width: 0,
    height: 0,
    closed: false,
    keepAlive: setInterval(() => notifySW(OFF.PING), KEEPALIVE_MS)
  };
  readSize(st);
  videoTrack.addEventListener('ended', () => {
    if (!st.closed && !st.stopPromise) notifySW(OFF.ENDED, { recordingId });
  });

  return {
    recordingId,
    mic: !!mic,
    get width() { readSize(st); return st.width; },
    get height() { readSize(st); return st.height; },
    get closed() { return st.closed; },
    durationMs: () => durationOf(st),
    start: metaPatch => start(st, metaPatch),
    pause: () => pause(st),
    resume: () => resume(st),
    stop: discard => {
      if (!st.stopPromise) st.stopPromise = doStop(st, !!discard);
      return st.stopPromise;
    },
    status: () => status(st),
    cleanup: () => cleanup(st)
  };
}

/**
 * Answer an engine command (START/PAUSE/RESUME/STOP/STATUS) for `session` (may be null).
 * Returns undefined for message types this helper doesn't handle.
 */
export function engineCommand(session, msg) {
  switch (msg.type) {
    case OFF.START:
      if (!session || session.recordingId !== msg.recordingId) return Promise.reject(new Error('Kayıt akışı hazır değil.'));
      return session.start(msg.meta);
    case OFF.PAUSE:
      if (!session) return Promise.reject(new Error('Kayıt başlamadı.'));
      return session.pause();
    case OFF.RESUME:
      if (!session) return Promise.reject(new Error('Kayıt başlamadı.'));
      return session.resume();
    case OFF.STOP:
      if (!session) return Promise.resolve({ ok: true, empty: true, recordingId: msg.recordingId });
      return session.stop(!!msg.discard);
    case OFF.STATUS:
      return Promise.resolve(session ? session.status() : { ok: true, phase: 'idle', recordingId: null });
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------
function readSize(st) {
  try {
    const s = st.videoTrack.getSettings();
    if (s.width) st.width = s.width;
    if (s.height) st.height = s.height;
  } catch { /* ignore */ }
}

function durationOf(st) {
  return Math.round(st.accumulated + (st.activeSince ? performance.now() - st.activeSince : 0));
}

function metaOf(st, complete) {
  readSize(st);
  return {
    ...st.baseMeta,
    id: st.recordingId,
    mimeType: st.mimeType,
    durationMs: durationOf(st),
    width: st.width,
    height: st.height,
    size: st.size,
    chunkCount: st.chunkCount,
    complete
  };
}

function queueWrite(st, fn) {
  st.writeChain = st.writeChain.then(fn).catch(err => { st.writeError = err; });
}

async function start(st, metaPatch) {
  if (metaPatch) st.baseMeta = { ...st.baseMeta, ...metaPatch };
  if (st.recorder) return { ok: true, mimeType: st.mimeType };
  if (st.videoTrack.readyState === 'ended') throw new Error('Paylaşım sonlandırıldı.');

  const tracks = [st.videoTrack];
  if (st.mixedTrack) tracks.push(st.mixedTrack);
  const stream = new MediaStream(tracks);
  const mime = pickMime(st.format);
  // Keyframe at least every 2 s: MP4 fragments (= dataavailable chunks) are cut at keyframes, so this
  // bounds what is lost if the engine dies (e.g. the screen window is closed) and helps seeking.
  const opts = { videoBitsPerSecond: st.bps, audioBitsPerSecond: AUDIO_BPS, videoKeyFrameIntervalDuration: KEYFRAME_MS };
  if (mime) opts.mimeType = mime;

  let rec;
  try {
    rec = new MediaRecorder(stream, opts);
  } catch {
    rec = new MediaRecorder(stream, { videoBitsPerSecond: st.bps, audioBitsPerSecond: AUDIO_BPS, videoKeyFrameIntervalDuration: KEYFRAME_MS });
  }

  rec.ondataavailable = e => {
    if (!e.data || !e.data.size) return;
    const seq = st.seq++;
    const blob = e.data;
    st.size += blob.size;
    st.chunkCount++;
    queueWrite(st, () => addChunk(st.recordingId, seq, blob));
    if (st.chunkCount % META_UPDATE_EVERY === 0) {
      const meta = metaOf(st, false);
      queueWrite(st, () => putRecording(meta));
    }
  };
  rec.onerror = ev => {
    notifySW(OFF.ERROR, { recordingId: st.recordingId, error: ev?.error?.name || 'MediaRecorder' });
  };
  st.stopped = new Promise(resolve => rec.addEventListener('stop', resolve, { once: true }));

  rec.start(1000);
  st.recorder = rec;
  st.mimeType = rec.mimeType || mime || 'video/webm';
  st.activeSince = performance.now();
  const meta = metaOf(st, false);
  queueWrite(st, () => putRecording(meta));
  return { ok: true, mimeType: st.mimeType };
}

async function pause(st) {
  if (!st.recorder) throw new Error('Kayıt başlamadı.');
  if (st.recorder.state === 'recording') {
    st.recorder.pause();
    st.accumulated += performance.now() - st.activeSince;
    st.activeSince = 0;
  }
  return { ok: true };
}

async function resume(st) {
  if (!st.recorder) throw new Error('Kayıt başlamadı.');
  if (st.recorder.state === 'paused') {
    st.recorder.resume();
    st.activeSince = performance.now();
  }
  return { ok: true };
}

async function doStop(st, discard) {
  if (st.activeSince) {
    st.accumulated += performance.now() - st.activeSince;
    st.activeSince = 0;
  }
  if (st.recorder) {
    if (st.recorder.state !== 'inactive') {
      try { st.recorder.stop(); } catch { /* ignore */ }
    }
    // The final dataavailable fires before 'stop'.
    await Promise.race([st.stopped, sleep(10000)]);
  }
  // Drain writes queued so far (the chain may grow while awaiting).
  let chain;
  do {
    chain = st.writeChain;
    await chain;
  } while (chain !== st.writeChain);

  let result;
  if (!st.recorder || st.chunkCount === 0) {
    result = { ok: true, empty: true, recordingId: st.recordingId };
  } else if (discard) {
    result = { ok: true, discarded: true, recordingId: st.recordingId };
  } else {
    const meta = metaOf(st, true);
    try {
      await putRecording(meta);
      result = st.writeError
        ? { ok: false, error: 'Kaydın bir kısmı yazılamadı.', recordingId: st.recordingId }
        : { ok: true, recordingId: st.recordingId, durationMs: meta.durationMs, size: meta.size };
    } catch {
      result = { ok: false, error: 'Kayıt bilgileri yazılamadı.', recordingId: st.recordingId };
    }
  }
  await cleanup(st);
  return result;
}

function status(st) {
  let phase = 'acquired';
  if (st.stopPromise) phase = 'stopped';
  else if (st.recorder) {
    phase = st.recorder.state === 'paused' ? 'paused' : st.recorder.state === 'recording' ? 'recording' : 'stopped';
  }
  return { ok: true, phase, recordingId: st.recordingId };
}

async function cleanup(st) {
  if (st.closed) return;
  st.closed = true;
  clearInterval(st.keepAlive);
  st.streams.forEach(stopTracks);
  try { st.mixedTrack?.stop(); } catch { /* ignore */ }
  if (st.audioCtx) await st.audioCtx.close().catch(() => {});
}
