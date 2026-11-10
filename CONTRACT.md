# FullSS – component contract

Chrome MV3 extension (min Chrome 116), similar to FireShot: capture full page / visible area / selection,
open an editor, export PNG / JPEG / PDF / clipboard. Plain JS, no build step, no npm dependencies, no network.
UI language: Turkish. All files are loaded unpacked from this folder.

## Already written (do not change without telling the lead)
- `manifest.json`
- `src/shared/constants.js` – `MODE`, `MSG`, `DEFAULT_SETTINGS`, `SETTINGS_KEY`, `getSettings()`
- `src/shared/db.js` – IndexedDB: `putCapture`, `getCapture`, `deleteCapture`, `pruneCaptures`, `newCaptureId`.
  **Read the CaptureRecord / stitching rule comment at the top of that file – it is the core contract.**
- `src/shared/filename.js` – `buildFilename(template, {url,title,mode,date})`

## File ownership (each agent writes ONLY its files)
| Owner | Files |
|---|---|
| Content agent | `src/content/capture-agent.js`, `src/content/selection-overlay.js` |
| Background agent | `src/background/service-worker.js` (+ optional `src/background/*.js` modules) |
| Editor agent | `src/editor/editor.html`, `editor.css`, `editor.js` (+ optional modules in `src/editor/`), `src/shared/stitch.js`, `src/shared/pdf.js` |
| UI agent | `src/popup/*`, `src/options/*`, `icons/icon16.png icon32.png icon48.png icon128.png` |

## 1. Content: `src/content/capture-agent.js` (classic script, NOT a module)
Injected with `chrome.scripting.executeScript({target:{tabId}, files:['src/content/capture-agent.js']})`.
Must be idempotent (re-injection safe). Defines `window.__fullss` with methods the SW calls through
`chrome.scripting.executeScript({target:{tabId}, func:(cmd,arg)=>window.__fullss[cmd](arg), args:[cmd,arg]})`.
All methods are sync or return a Promise; return values must be JSON-serialisable.

- `prepare({ hideScrollbars })` → `PageInfo`
  ```
  { scroller: 'window' | 'element',
    scrollWidth, scrollHeight,        // full scrollable content size, CSS px
    viewportWidth, viewportHeight,    // visible area of the scroller, CSS px (window: clientWidth/innerHeight w/o scrollbars)
    clipRect: {x,y,width,height},     // where the scroller's visible area sits inside the captured viewport image, CSS px
                                      // (window → {0,0,viewportWidth,viewportHeight})
    dpr,                              // window.devicePixelRatio
    scrollX, scrollY,                 // original scroll position of the scroller
    title, url }
  ```
  Chooses the scroller: the document if it scrolls; otherwise the largest visible element with
  `overflow-y:auto|scroll` and scrollHeight > clientHeight (SPA layouts like Gmail/Notion).
  Saves state for `restore()`. Optionally hides scrollbars (inject style). Disables `scroll-behavior:smooth`.
  Clamp scrollWidth/scrollHeight sensibly (cap height at 100000 px).
- `scrollTo({ x, y })` → `Promise<{ x, y }>` actual scroll offsets after scrolling the chosen scroller and
  waiting two animation frames.
- `hideFixed()` – hides (visibility:hidden, remember previous inline value) elements whose computed position is
  `fixed` or `sticky` so headers aren't repeated in every frame. Called by SW after the first frame.
- `showFixed()` – undo `hideFixed`.
- `restore()` – showFixed, remove injected styles, restore original scroll position. Safe to call twice.

## 2. Content: `src/content/selection-overlay.js` (classic script)
Injected by SW for SELECTION mode. Full-viewport overlay (position:fixed, max z-index, dim background,
crosshair cursor). User drags a rectangle (show size label W×H); page may be scrolled with the wheel while
dragging is not active. Enter or mouseup confirms; Esc cancels. On confirm: remove overlay, then
`chrome.runtime.sendMessage({ type: 'fullss:selection-done', rect:{x,y,width,height} })` where rect is in
**document coordinates** (CSS px, i.e. client coords + window.scrollX/Y). Ignore rects smaller than 5×5.
On cancel: `{ type: 'fullss:selection-cancel' }`. Must be idempotent (don't create two overlays).
Remove the overlay *before* sending the message and wait 2 animation frames so it is not captured.

## 3. Background: `src/background/service-worker.js` (ES module)
- Listens to `MSG.START_CAPTURE {mode}` (from popup), `chrome.commands` (`capture-full|capture-visible|capture-selection`),
  context menus (on install: "Tüm sayfa", "Görünen alan", "Seçili alan" under one parent), and selection messages.
- Capture algorithm (one capture at a time per extension; reject with error if busy):
  1. Inject capture-agent.js, call `prepare`.
  2. Target rect in scroller content coords: FULL → `{0,0,scrollWidth,scrollHeight}`; VISIBLE → current
     viewport `{scrollX,scrollY,viewportWidth,viewportHeight}`; SELECTION → the rect from the overlay
     (window scroller only; for element scroller treat selection rect relative to viewport and capture visible).
  3. Iterate scroll positions row by row (y step = viewportHeight, x step = viewportWidth for wide pages),
     `scrollTo`, wait `settings.captureDelayMs`, `chrome.tabs.captureVisibleTab(windowId,{format:'png'})`.
     **Throttle**: Chrome allows ~2 captureVisibleTab calls/sec – keep ≥ 550 ms between calls, retry on
     the quota error.
     After the first frame call `hideFixed` if `settings.hideFixedElements`.
     Compute each tile with the *actual* scroll offsets returned by scrollTo (last row/column overlaps).
     Tile: x = actualScrollX + (clip-relative offset) - target.x, etc.; srcX/srcY/srcWidth/srcHeight select the
     part of the frame (inside clipRect) that intersects the target rect. dpr = image width / CSS viewport width
     of the frame (measure from the first bitmap via createImageBitmap, fall back to PageInfo.dpr).
  4. Always call `restore()` in `finally`.
  5. Convert dataURL → Blob (`await (await fetch(dataUrl)).blob()`), `putCapture(record)` with `newCaptureId()`.
  6. If `settings.openEditor` → `chrome.tabs.create({url: chrome.runtime.getURL('src/editor/editor.html?id='+id), index: tab.index+1})`.
     Else stitch with `stitchCapture` from `src/shared/stitch.js`, encode (png/jpeg via `canvasToBlob`, pdf via
     `canvasToPdfBlob` from `src/shared/pdf.js`), download with `chrome.downloads.download` using a data URL
     (service workers have no URL.createObjectURL) and `buildFilename`.
- Progress: action badge text with percentage while capturing, cleared at end; broadcast `MSG.PROGRESS`
  (ignore "no receiver" errors). Badge "ERR" (red) for 3 s on failure.
- Restricted pages (chrome://, Web Store, edge://, view-source:, PDF viewer) → fail gracefully with a
  Turkish error message (badge + `chrome.notifications` is NOT in permissions, so just badge + return error
  to popup).
- `pruneCaptures()` on startup/install.
- `MSG.GET_STATUS` → `{busy, progress:{done,total}}`.

## 4. Shared (editor agent): `src/shared/stitch.js` and `src/shared/pdf.js` (ES modules, must run in BOTH a service worker and a page – use OffscreenCanvas/createImageBitmap only, no DOM)
- `stitchCapture(record, { maxDimension = 32767, maxArea = 268000000 } = {})` → `Promise<OffscreenCanvas>`
  following the stitching rule in db.js; if the output would exceed limits, scale everything down uniformly.
- `canvasToBlob(canvas, format /* 'png'|'jpeg' */, quality)` → `Promise<Blob>` (`canvas.convertToBlob`).
- `blobToDataUrl(blob)` → `Promise<string>` (FileReader works in SW).
- `canvasToPdfBlob(canvas, { quality = 0.92, pageSize = 'fit' /* 'fit' | 'a4' */ } = {})` → `Promise<Blob>`:
  hand-written minimal PDF writer, JPEG (DCTDecode) images. 'fit' = one page sized to the image (cap page
  height at 14400pt – split into several pages if taller); 'a4' = width-fitted image sliced across A4 pages.

## 5. Editor: `src/editor/editor.html?id=<captureId>`
Loads record via `getCapture(id)`, stitches with `stitchCapture`, shows it. Features:
toolbar with: Kaydet PNG, Kaydet JPEG, Kaydet PDF (fit / A4), Panoya kopyala (PNG via `navigator.clipboard.write`),
Yazdır; zoom (sığdır / %100 / +/-); tools: seç/kaydır, kırp (crop), dikdörtgen, ok (arrow), kalem (freehand),
metin, vurgulayıcı (highlight), bulanıklaştır (blur/pixelate region); color + stroke width; undo/redo (Ctrl+Z / Ctrl+Shift+Z).
Shows page title, URL, image size. Downloads via `chrome.downloads.download({url: URL.createObjectURL(blob), filename, saveAs})`.
Default format & quality & filename template from `getSettings()`. Error state if id missing/not found.
Delete the IDB record is NOT required (pruned after 24 h).

## 6. Popup / options / icons (UI agent)
- Popup: three big buttons (Tüm sayfayı yakala / Görünen alanı yakala / Seçili alanı yakala) with keyboard shortcut
  hints, link to options. On click → `chrome.runtime.sendMessage({type: MSG.START_CAPTURE, mode})`; for SELECTION and
  FULL close the popup immediately (`window.close()`) after sending (the SW continues). Show an error if the
  response says so (for VISIBLE wait for the response). Polished modern look, ~320 px wide, light/dark.
- Options page: edit every field of DEFAULT_SETTINGS, stored in `chrome.storage.sync` under `SETTINGS_KEY`;
  link to `chrome://extensions/shortcuts` (open via chrome.tabs.create).
- Icons: generate the 4 PNGs (camera/page-with-arrow motif) with a script (Python stdlib zlib+struct or Node, no PIL
  required); keep the generator script at `icons/generate-icons.py` (or .js).
