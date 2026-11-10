// Vector annotation model + rendering for the editor (ES module).
// All coordinates are in base-image pixels. Rendering functions expect the context to be transformed
// so that 1 unit == 1 image pixel.
//
// Annotation shapes:
//   { id, type:'rect',      x, y, w, h, color, width }
//   { id, type:'highlight', x, y, w, h, color }
//   { id, type:'blur',      x, y, w, h, block }
//   { id, type:'arrow',     x1, y1, x2, y2, color, width }
//   { id, type:'pen',       points:[x0,y0,x1,y1,...], color, width }
//   { id, type:'text',      x, y, text, color, size, w, h }

export const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
export const textFont = size => `600 ${size}px ${FONT_FAMILY}`;

let idSeq = 0;
export const newId = () => `a${Date.now().toString(36)}${(idSeq++).toString(36)}`;

/** Normalise a rect with possibly negative width/height. */
export function normRect(x1, y1, x2, y2) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

let measureCtx = null;
/** Measure a text annotation (returns {w,h} in image px). */
export function measureText(text, size) {
  if (!measureCtx) measureCtx = new OffscreenCanvas(1, 1).getContext('2d');
  measureCtx.font = textFont(size);
  return { w: Math.ceil(measureCtx.measureText(text).width), h: Math.ceil(size * 1.2) };
}

function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  const n = m ? parseInt(m[1], 16) : 0xffcc00;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// ---- blur (pixelate) cache: base canvas -> Map(key -> small canvas) ----
const blurCache = new WeakMap();

function pixelated(base, a) {
  let map = blurCache.get(base);
  if (!map) { map = new Map(); blurCache.set(base, map); }
  const x = Math.max(0, Math.floor(a.x));
  const y = Math.max(0, Math.floor(a.y));
  const w = Math.min(base.width, Math.ceil(a.x + a.w)) - x;
  const h = Math.min(base.height, Math.ceil(a.y + a.h)) - y;
  if (w <= 0 || h <= 0) return null;
  const key = `${x},${y},${w},${h},${a.block}`;
  let entry = map.get(key);
  if (!entry) {
    const block = Math.max(2, a.block || 10);
    const tw = Math.max(1, Math.ceil(w / block));
    const th = Math.max(1, Math.ceil(h / block));
    const small = new OffscreenCanvas(tw, th);
    const sctx = small.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(base, x, y, w, h, 0, 0, tw, th);
    entry = { small, x, y, w, h };
    if (map.size > 200) map.clear();
    map.set(key, entry);
  }
  return entry;
}

function drawArrow(ctx, a) {
  const { x1, y1, x2, y2, width } = a;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = Math.hypot(x2 - x1, y2 - y1);
  const head = Math.min(len * 0.6, Math.max(12, width * 4));
  const spread = Math.PI / 7;
  // shaft stops inside the head so the tip stays sharp
  const sx = x2 - Math.cos(angle) * head * 0.8;
  const sy = y2 - Math.sin(angle) * head * 0.8;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(sx, sy);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(angle - spread), y2 - head * Math.sin(angle - spread));
  ctx.lineTo(x2 - head * Math.cos(angle + spread), y2 - head * Math.sin(angle + spread));
  ctx.closePath();
  ctx.fill();
}

/** Draw one annotation. `base` is the base image canvas (needed for blur). */
export function drawAnnotation(ctx, a, base) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  switch (a.type) {
    case 'rect':
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.strokeRect(a.x, a.y, a.w, a.h);
      break;
    case 'highlight':
      ctx.fillStyle = hexToRgba(a.color, 0.38);
      ctx.fillRect(a.x, a.y, a.w, a.h);
      break;
    case 'blur': {
      const p = base && pixelated(base, a);
      if (p) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(p.small, 0, 0, p.small.width, p.small.height, p.x, p.y, p.w, p.h);
      }
      break;
    }
    case 'arrow':
      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      ctx.lineWidth = a.width;
      drawArrow(ctx, a);
      break;
    case 'pen': {
      const pts = a.points;
      if (pts.length < 2) break;
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.beginPath();
      ctx.moveTo(pts[0], pts[1]);
      if (pts.length === 2) ctx.lineTo(pts[0] + 0.01, pts[1]);
      // quadratic smoothing through midpoints
      for (let i = 2; i < pts.length - 2; i += 2) {
        const mx = (pts[i] + pts[i + 2]) / 2;
        const my = (pts[i + 1] + pts[i + 3]) / 2;
        ctx.quadraticCurveTo(pts[i], pts[i + 1], mx, my);
      }
      if (pts.length >= 4) ctx.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
      ctx.stroke();
      break;
    }
    case 'text':
      ctx.font = textFont(a.size);
      ctx.textBaseline = 'top';
      ctx.fillStyle = a.color;
      // thin contrasting outline keeps text readable on any background
      ctx.lineWidth = Math.max(1, a.size / 10);
      ctx.strokeStyle = isLight(a.color) ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.7)';
      ctx.strokeText(a.text, a.x, a.y + a.size * 0.1);
      ctx.fillText(a.text, a.x, a.y + a.size * 0.1);
      break;
  }
  ctx.restore();
}

function isLight(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 160;
}

export function drawAnnotations(ctx, list, base) {
  for (const a of list) drawAnnotation(ctx, a, base);
}

/** Bounding box {x,y,w,h} of an annotation in image px. */
export function bbox(a) {
  switch (a.type) {
    case 'arrow':
      return normRect(a.x1, a.y1, a.x2, a.y2);
    case 'pen': {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < a.points.length; i += 2) {
        const x = a.points[i], y = a.points[i + 1];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }
    default:
      return { x: a.x, y: a.y, w: a.w, h: a.h };
  }
}

function distToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - x1) * dx + (py - y1) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Topmost annotation under (x,y) with tolerance `tol` (image px), or null. */
export function hitTest(list, x, y, tol) {
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    const t = tol + (a.width || 0) / 2;
    if (a.type === 'arrow') {
      if (distToSeg(x, y, a.x1, a.y1, a.x2, a.y2) <= t) return a;
      continue;
    }
    if (a.type === 'pen') {
      const p = a.points;
      if (p.length === 2 && Math.hypot(x - p[0], y - p[1]) <= t) return a;
      for (let j = 0; j < p.length - 2; j += 2) {
        if (distToSeg(x, y, p[j], p[j + 1], p[j + 2], p[j + 3]) <= t) return a;
      }
      continue;
    }
    if (a.type === 'rect') {
      // outline only, so that clicks inside an empty frame pan the page
      const inOuter = x >= a.x - t && x <= a.x + a.w + t && y >= a.y - t && y <= a.y + a.h + t;
      const inInner = x > a.x + t && x < a.x + a.w - t && y > a.y + t && y < a.y + a.h - t;
      if (inOuter && !inInner) return a;
      continue;
    }
    const b = bbox(a);
    if (x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol) return a;
  }
  return null;
}

/** Translate an annotation in place. */
export function translate(a, dx, dy) {
  if (a.type === 'arrow') { a.x1 += dx; a.y1 += dy; a.x2 += dx; a.y2 += dy; return a; }
  if (a.type === 'pen') {
    for (let i = 0; i < a.points.length; i += 2) { a.points[i] += dx; a.points[i + 1] += dy; }
    return a;
  }
  a.x += dx; a.y += dy;
  return a;
}

export const cloneAnnotations = list => list.map(a => (a.type === 'pen' ? { ...a, points: a.points.slice() } : { ...a }));
