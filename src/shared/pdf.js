// Minimal hand-written PDF 1.4 writer (ES module).
// Works in service worker and pages: OffscreenCanvas only, no DOM.
//
// serializePdf() is pure (Uint8Array in / Uint8Array out) so it can be unit-tested in Node.

export const A4 = Object.freeze({ width: 595.28, height: 841.89 });
export const MAX_PAGE_PT = 14400;      // PDF implementation limit for page size
const PT_PER_PX_FIT = 0.75;            // default mapping in 'fit' mode (96 dpi)

const enc = new TextEncoder();

function num(n) {
  // Compact, locale-independent number formatting for PDF operators.
  if (Number.isInteger(n)) return String(n);
  return (Math.round(n * 1000) / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Build PDF bytes.
 * @param {Array<{width:number, height:number, image:{data:Uint8Array, width:number, height:number},
 *                x:number, y:number, w:number, h:number}>} pages
 *   width/height: page size in pt. image: JPEG bytes + pixel size. x,y,w,h: placement in pt
 *   (PDF coordinates, origin bottom-left).
 * @returns {Uint8Array}
 */
export function serializePdf(pages) {
  if (!pages || !pages.length) throw new Error('PDF için en az bir sayfa gerekli.');
  const chunks = [];
  let offset = 0;
  const offsets = []; // offsets[objNum] = byte offset
  const push = part => {
    const bytes = typeof part === 'string' ? enc.encode(part) : part;
    chunks.push(bytes);
    offset += bytes.length;
  };

  // Object numbering: 1 catalog, 2 pages, then per page i: page, content, image.
  const pageObj = i => 3 + i * 3;
  const contentObj = i => 4 + i * 3;
  const imageObj = i => 5 + i * 3;
  const objCount = 2 + pages.length * 3;

  // Header + binary comment (marks file as binary for transfer tools).
  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const beginObj = n => { offsets[n] = offset; push(`${n} 0 obj\n`); };
  const endObj = () => push('endobj\n');

  beginObj(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObj();

  beginObj(2);
  push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${pages.length} >>\n`);
  endObj();

  pages.forEach((p, i) => {
    beginObj(pageObj(i));
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(p.width)} ${num(p.height)}] ` +
      `/Resources << /XObject << /Im0 ${imageObj(i)} 0 R >> /ProcSet [/PDF /ImageC] >> ` +
      `/Contents ${contentObj(i)} 0 R >>\n`);
    endObj();

    const content = enc.encode(`q\n${num(p.w)} 0 0 ${num(p.h)} ${num(p.x)} ${num(p.y)} cm\n/Im0 Do\nQ\n`);
    beginObj(contentObj(i));
    push(`<< /Length ${content.length} >>\nstream\n`);
    push(content);
    push('\nendstream\n');
    endObj();

    const img = p.image;
    beginObj(imageObj(i));
    push(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.data.length} >>\nstream\n`);
    push(img.data);
    push('\nendstream\n');
    endObj();
  });

  const xrefOffset = offset;
  let xref = `xref\n0 ${objCount + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= objCount; n++) {
    xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  push(xref);
  push(`trailer\n<< /Size ${objCount + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

/**
 * Plan how an image of imgW x imgH px is split into pages.
 * Pure function (testable). Returns [{sy, sh, page:{width,height}, x,y,w,h}] with sy/sh in px.
 */
export function planPages(imgW, imgH, pageSize = 'fit') {
  const plan = [];
  if (pageSize === 'a4') {
    const k = A4.width / imgW;                       // pt per px
    const sliceH = Math.max(1, Math.floor(A4.height / k));
    for (let sy = 0; sy < imgH; sy += sliceH) {
      const sh = Math.min(sliceH, imgH - sy);
      const h = sh * k;
      plan.push({ sy, sh, page: { width: A4.width, height: A4.height }, x: 0, y: A4.height - h, w: A4.width, h });
    }
  } else {
    let k = PT_PER_PX_FIT;
    if (imgW * k > MAX_PAGE_PT) k = MAX_PAGE_PT / imgW;
    // Avoid absurdly small pages for tiny images (PDF min is 3pt).
    const pageW = Math.max(3, imgW * k);
    const sliceH = Math.max(1, Math.floor(MAX_PAGE_PT / k));
    for (let sy = 0; sy < imgH; sy += sliceH) {
      const sh = Math.min(sliceH, imgH - sy);
      const h = Math.max(3, sh * k);
      plan.push({ sy, sh, page: { width: pageW, height: h }, x: 0, y: 0, w: pageW, h });
    }
  }
  return plan;
}

async function sliceToJpeg(canvas, sy, sh, quality) {
  const w = canvas.width;
  const slice = new OffscreenCanvas(w, sh);
  const ctx = slice.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, sh);
  ctx.drawImage(canvas, 0, sy, w, sh, 0, 0, w, sh);
  const blob = await slice.convertToBlob({ type: 'image/jpeg', quality });
  slice.width = slice.height = 0; // release memory early
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Encode a canvas (OffscreenCanvas or HTMLCanvasElement) as a PDF Blob.
 * @param {{quality?:number, pageSize?:'fit'|'a4'}} opts
 * @returns {Promise<Blob>}
 */
export async function canvasToPdfBlob(canvas, { quality = 0.92, pageSize = 'fit' } = {}) {
  const imgW = canvas.width;
  const imgH = canvas.height;
  if (!imgW || !imgH) throw new Error('Boş görüntü PDF\'e dönüştürülemez.');
  const plan = planPages(imgW, imgH, pageSize);
  const pages = [];
  for (const p of plan) {
    const data = await sliceToJpeg(canvas, p.sy, p.sh, quality);
    pages.push({ width: p.page.width, height: p.page.height, image: { data, width: imgW, height: p.sh },
      x: p.x, y: p.y, w: p.w, h: p.h });
  }
  return new Blob([serializePdf(pages)], { type: 'application/pdf' });
}
