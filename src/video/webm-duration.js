// Patch the Segment/Info/Duration element of a WebM (Matroska) file produced by MediaRecorder.
//
// Chrome's MediaRecorder writes WebM as a live stream: Segment size = "unknown", no Duration in Info,
// no Cues. Players then report duration = Infinity and the seek bar does not work. We insert (or replace)
// a Duration float element inside Info and rewrite Info's size. Elements after Info shift by a few bytes,
// which is harmless because MediaRecorder output has no SeekHead/Cues with absolute offsets. If a Void
// element directly follows Info (some muxers reserve space that way) it is shrunk instead, so nothing
// shifts at all. A known (non-"unknown") Segment size is adjusted by the size delta.
//
// fixWebmDuration(blob, durationMs) -> Promise<Blob>. Returns the original blob if anything looks wrong.

const ID_EBML = 0x1A45DFA3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549A966;
const ID_TIMECODE_SCALE = 0x2AD7B1;
const ID_DURATION = 0x4489;
const ID_VOID = 0xEC;
const ID_CLUSTER = 0x1F43B675;
const HEAD_BYTES = 64 * 1024;

// ---- EBML variable-size integers ----
function vintLength(first) {
  for (let i = 0; i < 8; i++) if (first & (0x80 >> i)) return i + 1;
  return 0; // invalid
}

// Element ID: marker bits kept. Returns {value, length} or null.
function readId(buf, pos) {
  if (pos >= buf.length) return null;
  const len = vintLength(buf[pos]);
  if (!len || len > 4 || pos + len > buf.length) return null;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i];
  return { value: v, length: len };
}

// Element data size: marker bit stripped. unknown=true when all value bits are 1.
function readSize(buf, pos) {
  if (pos >= buf.length) return null;
  const len = vintLength(buf[pos]);
  if (!len || pos + len > buf.length) return null;
  let v = buf[pos] & (0xFF >> len);
  let allOnes = v === (0xFF >> len);
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i];
    if (b !== 0xFF) allOnes = false;
    v = v * 256 + b; // stays exact up to 2^53, plenty for our purposes
  }
  return { value: v, length: len, unknown: allOnes };
}

// Encode a data size as a vint of exactly `len` bytes (or the minimal length when len is omitted).
function encodeSize(value, len) {
  if (!len) {
    len = 1;
    while (len < 8 && value >= 2 ** (7 * len) - 1) len++;
  }
  if (value >= 2 ** (7 * len) - 1) return null; // does not fit (all-ones is reserved for "unknown")
  const out = new Uint8Array(len);
  let v = value;
  for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

function encodeId(id) {
  const bytes = [];
  let v = id;
  while (v > 0) { bytes.unshift(v & 0xFF); v = Math.floor(v / 256); }
  return Uint8Array.from(bytes);
}

function readUint(buf, pos, len) {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i];
  return v;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Parse the header bytes. Returns the layout needed for patching, or null.
export function parseWebmHead(buf) {
  let pos = 0;
  const ebml = readId(buf, pos);
  if (!ebml || ebml.value !== ID_EBML) return null;
  pos += ebml.length;
  const ebmlSize = readSize(buf, pos);
  if (!ebmlSize || ebmlSize.unknown) return null;
  pos += ebmlSize.length + ebmlSize.value;

  const seg = readId(buf, pos);
  if (!seg || seg.value !== ID_SEGMENT) return null;
  const segSizePos = pos + seg.length;
  const segSize = readSize(buf, segSizePos);
  if (!segSize) return null;
  pos = segSizePos + segSize.length;
  const segDataStart = pos;

  // Walk top-level children of Segment until Info (stop at the first Cluster).
  while (pos < buf.length) {
    const id = readId(buf, pos);
    if (!id) return null;
    const size = readSize(buf, pos + id.length);
    if (!size) return null;
    const dataStart = pos + id.length + size.length;
    if (id.value === ID_CLUSTER) return null;
    if (size.unknown) return null;
    const end = dataStart + size.value;
    if (id.value === ID_INFO) {
      if (end > buf.length) return null;
      // Info children
      const children = [];
      let p = dataStart;
      let timecodeScale = 1000000;
      let duration = null;
      while (p < end) {
        const cid = readId(buf, p);
        if (!cid) return null;
        const csize = readSize(buf, p + cid.length);
        if (!csize || csize.unknown) return null;
        const cdata = p + cid.length + csize.length;
        const cend = cdata + csize.value;
        if (cend > end) return null;
        if (cid.value === ID_TIMECODE_SCALE && csize.value >= 1 && csize.value <= 8) {
          timecodeScale = readUint(buf, cdata, csize.value) || 1000000;
        }
        if (cid.value === ID_DURATION) {
          const dv = new DataView(buf.buffer, buf.byteOffset + cdata, csize.value);
          duration = csize.value === 4 ? dv.getFloat32(0) : csize.value === 8 ? dv.getFloat64(0) : null;
        }
        children.push({ id: cid.value, start: p, end: cend });
        p = cend;
      }
      // Optional Void directly after Info
      let voidEl = null;
      const nid = readId(buf, end);
      if (nid && nid.value === ID_VOID) {
        const nsize = readSize(buf, end + nid.length);
        if (nsize && !nsize.unknown && end + nid.length + nsize.length + nsize.value <= buf.length) {
          voidEl = { start: end, end: end + nid.length + nsize.length + nsize.value };
        }
      }
      return {
        segSizePos, segSize, segDataStart,
        info: { start: pos, sizePos: pos + id.length, sizeLen: size.length, dataStart, end, children },
        timecodeScale, duration, voidEl
      };
    }
    pos = end;
  }
  return null;
}

// Build the bytes of a Void element occupying exactly `total` bytes (total >= 2).
function makeVoid(total) {
  for (let sl = 1; sl <= 8; sl++) {
    const dataLen = total - 1 - sl;
    if (dataLen < 0) return null;
    const s = encodeSize(dataLen, sl);
    if (s) return concat([Uint8Array.of(ID_VOID), s, new Uint8Array(dataLen)]);
  }
  return null;
}

// Pure function on header bytes (exported for tests). Returns {prefix, middle, replaceEnd}: the patched
// file is prefix + middle + original[replaceEnd..]. Returns null on failure.
export function patchWebmBytes(buf, durationMs) {
  const head = parseWebmHead(buf);
  if (!head) return null;
  const { info } = head;

  const durValue = durationMs * 1e6 / head.timecodeScale;
  const durEl = new Uint8Array(2 + 1 + 8);
  durEl.set(encodeId(ID_DURATION), 0);
  durEl[2] = 0x88; // size 8
  new DataView(durEl.buffer).setFloat64(3, durValue);

  // New Info content = old children without Duration + our Duration.
  const parts = info.children.filter(c => c.id !== ID_DURATION).map(c => buf.subarray(c.start, c.end));
  parts.push(durEl);
  const content = concat(parts);
  const sizeBytes = encodeSize(content.length, info.sizeLen) || encodeSize(content.length);
  if (!sizeBytes) return null;
  const newInfo = concat([encodeId(ID_INFO), sizeBytes, content]);

  let replaceEnd = info.end;
  let tail = [newInfo];
  const oldLen = info.end - info.start;
  let delta = newInfo.length - oldLen;

  // Absorb growth into a following Void element when possible (keeps every later offset intact).
  if (delta > 0 && head.voidEl) {
    const voidLen = head.voidEl.end - head.voidEl.start;
    const remain = voidLen - delta;
    if (remain === 0) { replaceEnd = head.voidEl.end; delta = 0; }
    else if (remain >= 2) {
      const v = makeVoid(remain);
      if (v) { tail = [newInfo, v]; replaceEnd = head.voidEl.end; delta = 0; }
    }
  }

  let prefix = buf.subarray(0, info.start);
  if (delta !== 0 && !head.segSize.unknown) {
    const s = encodeSize(head.segSize.value + delta, head.segSize.length);
    if (!s) return null;
    prefix = prefix.slice();
    prefix.set(s, head.segSizePos);
  }
  return { prefix, middle: concat(tail), replaceEnd };
}

export async function fixWebmDuration(blob, durationMs) {
  try {
    if (!blob || !blob.size || !(durationMs > 0) || !Number.isFinite(durationMs)) return blob;
    const headBlob = blob.slice(0, Math.min(blob.size, HEAD_BYTES));
    const buf = new Uint8Array(await headBlob.arrayBuffer());
    const r = patchWebmBytes(buf, durationMs);
    if (!r) return blob;
    return new Blob([r.prefix, r.middle, blob.slice(r.replaceEnd)], { type: blob.type || 'video/webm' });
  } catch (e) {
    console.warn('fixWebmDuration failed', e);
    return blob;
  }
}

// Read the Duration (ms) currently stored in a WebM blob header, or null.
export async function readWebmDuration(blob) {
  try {
    const buf = new Uint8Array(await blob.slice(0, Math.min(blob.size, HEAD_BYTES)).arrayBuffer());
    const h = parseWebmHead(buf);
    if (!h || h.duration == null) return null;
    return h.duration * h.timecodeScale / 1e6;
  } catch { return null; }
}

export function isWebm(mime) { return /webm|matroska/i.test(mime || ''); }
