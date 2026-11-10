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
  SELECTION_CANCEL: 'fullss:selection-cancel'
});

export const DEFAULT_SETTINGS = Object.freeze({
  format: 'png',            // 'png' | 'jpeg' | 'pdf'  (default save format in editor)
  jpegQuality: 0.92,        // 0..1
  hideFixedElements: true,  // hide position:fixed/sticky after first frame
  hideScrollbars: true,
  captureDelayMs: 150,      // wait after each scroll before capture (lazy content)
  filenameTemplate: 'screenshot-{domain}-{date}-{time}', // tokens: {domain} {title} {date} {time} {mode}
  openEditor: true,         // true: open editor tab; false: download directly with default format
  saveAs: false             // chrome.downloads saveAs dialog
});

export const SETTINGS_KEY = 'settings';

export async function getSettings() {
  const { [SETTINGS_KEY]: s } = await chrome.storage.sync.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(s || {}) };
}
