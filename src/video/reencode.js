// Real-time re-encoder: plays a range of a video Blob in a hidden <video> and records it with
// MediaRecorder. Used for trimming and MP4 <-> WebM conversion.
//
// Audio routing decision: the hidden element's audio is taken with WebAudio
// (AudioContext.createMediaElementSource -> MediaStreamAudioDestinationNode) and NOT connected to
// ctx.destination. Once an element is routed through createMediaElementSource its sound only goes where
// the graph sends it, so the user hears nothing while the recorded audio stays at full level, independent
// of element volume/muted. (HTMLMediaElement.captureStream() audio behaviour with volume/muted is not
// something we want to rely on.) Video frames come from video.captureStream().getVideoTracks().

import { fixWebmDuration, isWebm } from './webm-duration.js';

export const MP4_MIMES = [
  'video/mp4;codecs=avc1.640028,opus',
  'video/mp4;codecs=avc1,opus',
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4'
];
export const WEBM_MIMES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];

const supported = m => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m);

// Exact mime for the requested container, or null if MediaRecorder can't produce it.
export function pickMime(format) {
  const list = format === 'mp4' ? MP4_MIMES : WEBM_MIMES;
  return list.find(supported) || null;
}

export function canEncode(format) { return !!pickMime(format); }

function bitrateFor(height) {
  if (height > 1080) return 14_000_000;
  if (height > 720) return 8_000_000;
  return 5_000_000;
}

function once(target, event, errorEvent = 'error') {
  return new Promise((resolve, reject) => {
    const ok = e => { cleanup(); resolve(e); };
    const bad = () => { cleanup(); reject(new Error('Video çözümlenemedi')); };
    const cleanup = () => { target.removeEventListener(event, ok); target.removeEventListener(errorEvent, bad); };
    target.addEventListener(event, ok);
    target.addEventListener(errorEvent, bad);
  });
}

export class AbortedError extends Error {
  constructor() { super('İptal edildi'); this.name = 'AbortError'; }
}

/**
 * @param {Blob} blob source video
 * @param {{start:number, end:number, format:'mp4'|'webm', onProgress?:(fraction:number, t:number)=>void,
 *          signal?:AbortSignal}} opts  start/end in seconds
 * @returns {Promise<Blob>}
 */
export async function reencode(blob, { start = 0, end, format = 'webm', onProgress, signal } = {}) {
  const mimeType = pickMime(format) || pickMime('webm');
  if (!mimeType) throw new Error('Bu tarayıcı video kaydını desteklemiyor');
  if (signal?.aborted) throw new AbortedError();

  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.preload = 'auto';
  v.playsInline = true;
  v.muted = false;
  v.volume = 1;
  // Keep it rendered (not display:none) so Chrome doesn't skip frames, but invisible to the user.
  Object.assign(v.style, {
    position: 'fixed', left: '-10000px', top: '0', width: '160px', height: '90px',
    opacity: '0', pointerEvents: 'none'
  });
  document.body.appendChild(v);

  let ac = null, rec = null, stopped = false, rafId = 0;
  const cleanup = () => {
    stopped = true;
    try { if (rafId && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(rafId); } catch { /* ignore */ }
    try { v.pause(); } catch { /* ignore */ }
    v.removeAttribute('src');
    try { v.load(); } catch { /* ignore */ }
    v.remove();
    URL.revokeObjectURL(url);
    if (ac) ac.close().catch(() => {});
  };

  try {
    v.src = url;
    await once(v, 'loadedmetadata');
    if (v.readyState < 2) await once(v, 'loadeddata');

    const duration = Number.isFinite(v.duration) ? v.duration : (end ?? 0);
    const s = Math.max(0, start);
    const e = Math.min(end ?? duration, Number.isFinite(v.duration) ? v.duration : Infinity);
    if (!(e > s)) throw new Error('Geçersiz aralık');

    // Audio graph (silent for the user)
    ac = new AudioContext();
    const src = ac.createMediaElementSource(v);
    const dest = ac.createMediaStreamDestination();
    src.connect(dest);
    if (ac.state === 'suspended') await ac.resume().catch(() => {});

    // Video track
    const cs = v.captureStream();
    if (!cs.getVideoTracks().length) {
      await Promise.race([
        new Promise(r => cs.addEventListener('addtrack', r, { once: true })),
        new Promise(r => setTimeout(r, 1500))
      ]);
    }
    const videoTracks = cs.getVideoTracks();
    if (!videoTracks.length) throw new Error('Video izi alınamadı');

    // Seek to the range start
    if (Math.abs(v.currentTime - s) > 0.001) {
      v.currentTime = s;
      await once(v, 'seeked');
    }
    if (signal?.aborted) throw new AbortedError();

    const out = new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]);
    rec = new MediaRecorder(out, { mimeType, videoBitsPerSecond: bitrateFor(v.videoHeight), audioBitsPerSecond: 128000 });
    const chunks = [];
    rec.ondataavailable = ev => { if (ev.data && ev.data.size) chunks.push(ev.data); };
    const recStopped = new Promise(r => { rec.onstop = r; });

    let t0 = 0;
    const result = await new Promise((resolve, reject) => {
      let finished = false;
      const finish = (err) => {
        if (finished) return;
        finished = true;
        const wallMs = performance.now() - t0;
        try { v.pause(); } catch { /* ignore */ }
        if (rec.state !== 'inactive') rec.stop();
        recStopped.then(() => (err ? reject(err) : resolve(wallMs)));
      };
      const check = () => {
        if (finished) return;
        const t = v.currentTime;
        onProgress?.(Math.min(1, Math.max(0, (t - s) / (e - s))), t);
        if (t >= e - 0.005 || v.ended) finish();
      };
      const onFrame = (now, md) => {
        if (stopped || finished) return;
        if (md && md.mediaTime >= e - 0.005) { finish(); return; }
        check();
        rafId = v.requestVideoFrameCallback(onFrame);
      };
      v.addEventListener('timeupdate', check);
      v.addEventListener('ended', () => finish());
      v.addEventListener('error', () => finish(new Error('Video oynatılamadı')));
      signal?.addEventListener('abort', () => finish(new AbortedError()), { once: true });

      rec.start(1000);
      t0 = performance.now();
      v.play().then(() => {
        if (v.requestVideoFrameCallback) rafId = v.requestVideoFrameCallback(onFrame);
      }, err => finish(err));
    });

    let outBlob = new Blob(chunks, { type: rec.mimeType || mimeType });
    if (isWebm(outBlob.type)) outBlob = await fixWebmDuration(outBlob, result);
    onProgress?.(1, e);
    return outBlob;
  } finally {
    if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch { /* ignore */ } }
    cleanup();
  }
}
