// Stitching + encoding helpers (ES module).
// Works in both the service worker and extension pages: only OffscreenCanvas / createImageBitmap,
// no DOM, no URL.createObjectURL.

/**
 * Compute the uniform scale factor needed to keep a W x H canvas inside the limits.
 * @returns {number} scale in (0, 1]
 */
export function computeScale(width, height, { maxDimension = 32767, maxArea = 268000000 } = {}) {
  let s = 1;
  if (width > maxDimension) s = Math.min(s, maxDimension / width);
  if (height > maxDimension) s = Math.min(s, maxDimension / height);
  if (width * height > maxArea) s = Math.min(s, Math.sqrt(maxArea / (width * height)));
  return s;
}

/**
 * Stitch a CaptureRecord (see db.js) into one OffscreenCanvas.
 * If the output exceeds the limits, everything is scaled down uniformly.
 * @returns {Promise<OffscreenCanvas>}
 */
export async function stitchCapture(record, { maxDimension = 32767, maxArea = 268000000 } = {}) {
  if (!record || !Array.isArray(record.tiles) || record.tiles.length === 0) {
    throw new Error('Yakalama kaydı boş veya geçersiz.');
  }
  const dpr = record.dpr > 0 ? record.dpr : 1;
  const fullW = Math.max(1, Math.round(record.totalWidth * dpr));
  const fullH = Math.max(1, Math.round(record.totalHeight * dpr));
  const scale = computeScale(fullW, fullH, { maxDimension, maxArea });
  const outW = Math.max(1, Math.floor(fullW * scale));
  const outH = Math.max(1, Math.floor(fullH * scale));

  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const k = dpr * scale; // CSS px -> output px
  for (const tile of record.tiles) {
    if (!tile || !tile.blob) continue;
    const bitmap = await createImageBitmap(tile.blob);
    try {
      const srcX = (tile.srcX ?? 0) * dpr;
      const srcY = (tile.srcY ?? 0) * dpr;
      // Default sub-rect = whole frame.
      let srcW = tile.srcWidth != null ? tile.srcWidth * dpr : bitmap.width - srcX;
      let srcH = tile.srcHeight != null ? tile.srcHeight * dpr : bitmap.height - srcY;
      // Clamp to the bitmap (rounding of dpr can make the rect overshoot by a pixel).
      srcW = Math.min(srcW, bitmap.width - srcX);
      srcH = Math.min(srcH, bitmap.height - srcY);
      if (srcW <= 0 || srcH <= 0) continue;
      const dx = (tile.x ?? 0) * k;
      const dy = (tile.y ?? 0) * k;
      const dw = (srcW / dpr) * k;
      const dh = (srcH / dpr) * k;
      ctx.drawImage(bitmap, srcX, srcY, srcW, srcH, dx, dy, dw, dh);
    } finally {
      bitmap.close();
    }
  }
  return canvas;
}

/**
 * Encode a canvas (OffscreenCanvas, or HTMLCanvasElement when in a page) to a Blob.
 * @param {'png'|'jpeg'} format
 */
export function canvasToBlob(canvas, format = 'png', quality = 0.92) {
  const type = format === 'jpeg' || format === 'jpg' ? 'image/jpeg' : 'image/png';
  const opts = type === 'image/jpeg' ? { type, quality } : { type };
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob(opts);
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Görüntü kodlanamadı.'))), type, quality);
  });
}

/** Blob -> data: URL (FileReader exists in service workers too). */
export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error || new Error('Dosya okunamadı.'));
    fr.readAsDataURL(blob);
  });
}
