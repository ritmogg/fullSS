// IndexedDB storage shared by the service worker, offscreen document and extension pages
// (all share the extension origin).
//
// Store 'captures' (screenshots), keyed by id.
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
//
// Store 'recordings' (video metadata), keyed by id.
// RecordingMeta = {
//   id: string, createdAt: number, mode: 'tab' | 'screen',
//   url: string, title: string,          // source tab (screen mode: tab that was active when started)
//   mimeType: string,                    // exactly what MediaRecorder produced, e.g. 'video/mp4;codecs=avc1,opus'
//   durationMs: number,                  // recorded time excluding pauses
//   width: number, height: number,       // video frame size (0 if unknown)
//   size: number,                        // total bytes of all chunks
//   chunkCount: number,
//   complete: boolean                    // false while still recording / if recording crashed
// }
// Store 'chunks', autoIncrement key, index 'byRecording' on recordingId.
// Chunk = { recordingId: string, seq: number (0,1,2…), blob: Blob }
// Full video = new Blob(chunks sorted by seq, { type: meta.mimeType })

const DB_NAME = 'fullss';
const DB_VERSION = 2;
const CAPTURES = 'captures';
const RECORDINGS = 'recordings';
const CHUNKS = 'chunks';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CAPTURES)) db.createObjectStore(CAPTURES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(RECORDINGS)) db.createObjectStore(RECORDINGS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(CHUNKS)) {
        const s = db.createObjectStore(CHUNKS, { autoIncrement: true });
        s.createIndex('byRecording', 'recordingId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let result;
      Promise.resolve(fn(t)).then(r => { result = r; }, reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

const wrap = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

function deleteWhere(store, predicate) {
  return new Promise((res, rej) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return res();
      if (predicate(c.value)) c.delete();
      c.continue();
    };
    req.onerror = () => rej(req.error);
  });
}

// ---- screenshots ----
export function putCapture(record) { return tx(CAPTURES, 'readwrite', t => wrap(t.objectStore(CAPTURES).put(record))); }
export function getCapture(id) { return tx(CAPTURES, 'readonly', t => wrap(t.objectStore(CAPTURES).get(id))); }
export function deleteCapture(id) { return tx(CAPTURES, 'readwrite', t => wrap(t.objectStore(CAPTURES).delete(id))); }

// Remove captures older than maxAgeMs (default 1 day).
export function pruneCaptures(maxAgeMs = 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  return tx(CAPTURES, 'readwrite', t => deleteWhere(t.objectStore(CAPTURES), v => (v.createdAt || 0) < cutoff));
}

export function newCaptureId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---- video recordings ----
export function putRecording(meta) { return tx(RECORDINGS, 'readwrite', t => wrap(t.objectStore(RECORDINGS).put(meta))); }
export function getRecording(id) { return tx(RECORDINGS, 'readonly', t => wrap(t.objectStore(RECORDINGS).get(id))); }
export function listRecordings() {
  return tx(RECORDINGS, 'readonly', t => wrap(t.objectStore(RECORDINGS).getAll()))
    .then(list => list.sort((a, b) => b.createdAt - a.createdAt));
}

export function addChunk(recordingId, seq, blob) {
  return tx(CHUNKS, 'readwrite', t => wrap(t.objectStore(CHUNKS).add({ recordingId, seq, blob })));
}

// Returns the chunk Blobs of a recording ordered by seq.
export function getChunks(recordingId) {
  return tx(CHUNKS, 'readonly', t => wrap(t.objectStore(CHUNKS).index('byRecording').getAll(IDBKeyRange.only(recordingId))))
    .then(rows => rows.sort((a, b) => a.seq - b.seq).map(r => r.blob));
}

// Assemble the full video Blob.
export async function getRecordingBlob(id) {
  const meta = await getRecording(id);
  if (!meta) return null;
  const chunks = await getChunks(id);
  return new Blob(chunks, { type: meta.mimeType || 'video/webm' });
}

export function deleteRecording(id) {
  return tx([RECORDINGS, CHUNKS], 'readwrite', async t => {
    await wrap(t.objectStore(RECORDINGS).delete(id));
    const idx = t.objectStore(CHUNKS).index('byRecording');
    await new Promise((res, rej) => {
      const req = idx.openKeyCursor(IDBKeyRange.only(id));
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return res();
        t.objectStore(CHUNKS).delete(c.primaryKey);
        c.continue();
      };
      req.onerror = () => rej(req.error);
    });
  });
}

// Delete recordings (and their chunks) older than maxAgeMs (default 7 days).
export async function pruneRecordings(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs;
  const old = (await listRecordings()).filter(r => (r.createdAt || 0) < cutoff);
  for (const r of old) await deleteRecording(r.id);
}
