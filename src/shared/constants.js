// Shared constants for all extension contexts (ES module).
// Content scripts cannot import modules; they duplicate the MSG strings they need.

export const MODE = Object.freeze({
  FULL: 'full',          // entire scrollable page
  VISIBLE: 'visible',    // current viewport only
  SELECTION: 'selection' // user-drawn rectangle (in page/document coordinates)
});

export const MSG = Object.freeze({
  // popup / options / editor -> service worker
  START_CAPTURE: 'fullss:start-capture',     // { mode }            -> { ok, captureId? , error? }
  GET_STATUS: 'fullss:get-status',           // {}                  -> { busy, progress }
  // service worker -> popup (broadcast via runtime.sendMessage, may have no listener)
  PROGRESS: 'fullss:progress',               // { captureId, done, total }
  // content script (selection overlay) -> service worker
  SELECTION_DONE: 'fullss:selection-done',   // { rect: {x,y,width,height} in CSS px, document coords } 
  SELECTION_CANCEL: 'fullss:selection-cancel',

  // ---- Video recording (see VIDEO-CONTRACT.md) ----
  // popup / overlay / video page -> service worker
  REC_START: 'fullss:rec-start',             // { options: RecOptions }  -> { ok, error? }
  REC_PAUSE: 'fullss:rec-pause',             // {} -> { ok, error? }
  REC_RESUME: 'fullss:rec-resume',           // {} -> { ok, error? }
  REC_STOP: 'fullss:rec-stop',               // {} -> { ok, recordingId?, error? }  (saves + opens video page)
  REC_CANCEL: 'fullss:rec-cancel',           // {} -> { ok }  (discards)
  REC_GET_STATE: 'fullss:rec-get-state',     // {} -> RecState
  // overlay -> service worker
  REC_COUNTDOWN_DONE: 'fullss:rec-countdown-done', // {} (overlay finished 3-2-1)
  // service worker -> everyone (runtime broadcast) AND -> recorded tab (tabs.sendMessage)
  REC_STATE: 'fullss:rec-state'              // { state: RecState }
});

export const REC_MODE = Object.freeze({ TAB: 'tab', SCREEN: 'screen' });

// RecState.status values
export const REC_STATUS = Object.freeze({
  IDLE: 'idle', COUNTDOWN: 'countdown', RECORDING: 'recording', PAUSED: 'paused', SAVING: 'saving'
});

export const DEFAULT_SETTINGS = Object.freeze({
  format: 'png',            // 'png' | 'jpeg' | 'pdf'  (default save format in editor)
  jpegQuality: 0.92,        // 0..1
  hideFixedElements: true,  // hide position:fixed/sticky after first frame
  hideScrollbars: true,
  captureDelayMs: 150,      // wait after each scroll before capture (lazy content)
  filenameTemplate: 'screenshot-{domain}-{date}-{time}', // tokens: {domain} {title} {date} {time} {mode}
  openEditor: true,         // true: open editor tab; false: download directly with default format
  saveAs: false,            // chrome.downloads saveAs dialog

  // ---- Video ----
  videoFormat: 'mp4',       // 'mp4' | 'webm'  (mp4 falls back to webm if MediaRecorder can't do it)
  videoQuality: '1080p',    // '720p' | '1080p' | '1440p'  (max height; tab capture is scaled to fit)
  videoFps: 30,             // 15 | 24 | 30 | 60
  videoMode: 'tab',         // default REC_MODE
  recordMic: false,
  recordTabAudio: true,     // tab audio (tab mode) / system audio if offered (screen mode)
  countdown: true,          // 3-2-1 before recording starts (tab mode, shown in overlay)
  clickRings: true,         // overlay: animated ring at every click
  cursorHighlight: false,   // overlay: yellow halo following the cursor
  videoFilenameTemplate: 'video-{domain}-{date}-{time}'
});

export const SETTINGS_KEY = 'settings';

export async function getSettings() {
  const { [SETTINGS_KEY]: s } = await chrome.storage.sync.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(s || {}) };
}
