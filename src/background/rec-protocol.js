// Internal protocol between the recorder (service worker) and the recording engines:
// the offscreen document (tab mode, target 'offscreen') and the screen-recording window
// (screen mode, target 'screen'). Both engines answer START/PAUSE/RESUME/STOP/STATUS identically.
// Shared by src/background/recorder.js, src/offscreen/*.js and src/recorder/screen.js (ES module).
// Every internal message carries `target` so the SW and the offscreen document ignore each other's
// messages (chrome.runtime.sendMessage reaches every extension context except the sender).

export const TARGET_OFFSCREEN = 'offscreen';
export const TARGET_SW = 'sw';
export const TARGET_SCREEN = 'screen'; // the screen-recording window (src/recorder/screen.html)

export const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
export const SCREEN_PATH = 'src/recorder/screen.html';

export const OFF = Object.freeze({
  // SW -> offscreen ({ target: 'offscreen', ... }), all answered with { ok, error?, ... }
  ACQUIRE: 'fullss:off:acquire', // { recordingId, streamId, mode, quality, fps, format, tabAudio, mic, meta }
                                 //   -> { ok, mic, width, height } | { ok:false, micDenied?, error }
  START: 'fullss:off:start',     // { recordingId, meta? } -> { ok, mimeType }
  PAUSE: 'fullss:off:pause',     // {} -> { ok }
  RESUME: 'fullss:off:resume',   // {} -> { ok }
  STOP: 'fullss:off:stop',       // { recordingId, discard } -> { ok, recordingId, empty?, durationMs, size }
  STATUS: 'fullss:off:status',   // {} -> { ok, phase: 'idle'|'acquired'|'recording'|'paused'|'stopped', recordingId }
  // offscreen -> SW ({ target: 'sw', ... }), fire-and-forget
  PING: 'fullss:off:ping',       // keep-alive every 20 s while a stream is held
  ENDED: 'fullss:off:ended',     // { recordingId } video track ended (user stopped sharing / tab closed)
  ERROR: 'fullss:off:error',     // { recordingId, error } MediaRecorder error
  // screen window -> SW ({ target: 'sw', ... })
  SCREEN_ACQUIRED: 'fullss:off:screen-acquired', // { recordingId, mic } -> { ok, error? } then SW sends START
  SCREEN_CANCEL: 'fullss:off:screen-cancel'      // { recordingId } picker cancelled → idle, window closed
});

// Max frame size per quality (tab capture is scaled to fit, aspect ratio kept) and video bitrate.
export const QUALITY = Object.freeze({
  '720p': { width: 1280, height: 720, bps: 5_000_000 },
  '1080p': { width: 1920, height: 1080, bps: 8_000_000 },
  '1440p': { width: 2560, height: 1440, bps: 14_000_000 }
});

export const MIME_MP4 = Object.freeze([
  'video/mp4;codecs=avc1.640028,opus',
  'video/mp4;codecs=avc1,opus',
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4'
]);

export const MIME_WEBM = Object.freeze([
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm'
]);

export const AUDIO_BPS = 128_000;
export const KEEPALIVE_MS = 20_000;
