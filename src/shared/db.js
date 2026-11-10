// IndexedDB storage shared by the service worker and the editor page (same extension origin).
// One record per capture in store 'captures', keyed by captureId (string).
//
// CaptureRecord = {
//   id: string,
//   createdAt: number (ms epoch),
//   mode: 'full' | 'visible' | 'selection',
//   url: string, title: string,
//   dpr: number,                    // devicePixelRatio of captured frames (image px per CSS px)
//   totalWidth: number,             // final image size in CSS px (document coords of crop)
//   totalHeight: number,
//   tiles: Array<{ blob: Blob,      // PNG of one captureVisibleTab frame (viewport-sized, image px)
//                  x: number,       // where the frame's top-left lands in the final image, CSS px
//                  y: number,
//                  srcX: number,    // optional sub-rect of the frame to use, CSS px (default 0,0,full)
//                  srcY: number,
//                  srcWidth: number,
//                  srcHeight: number }>
// }
// Stitching rule (editor): for each tile, drawImage(bitmap,
//   srcX*dpr, srcY*dpr, srcWidth*dpr, srcHeight*dpr,
//   x*dpr,    y*dpr,    srcWidth*dpr, srcHeight*dpr)
// onto a canvas of totalWidth*dpr x totalHeight*dpr. Later tiles overwrite earlier ones.

const DB_NAME = 'fullss';
const DB_VERSION = 1;
const STORE = 'captures';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      Promise.resolve(fn(store)).then(r => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

const wrap = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export function putCapture(record) { return tx('readwrite', s => wrap(s.put(record))); }
export function getCapture(id) { return tx('readonly', s => wrap(s.get(id))); }
export function deleteCapture(id) { return tx('readwrite', s => wrap(s.delete(id))); }

// Remove captures older than maxAgeMs (default 1 day).
export function pruneCaptures(maxAgeMs = 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  return tx('readwrite', s => new Promise((res, rej) => {
    const req = s.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return res();
      if ((c.value.createdAt || 0) < cutoff) c.delete();
      c.continue();
    };
    req.onerror = () => rej(req.error);
  }));
}

export function newCaptureId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
