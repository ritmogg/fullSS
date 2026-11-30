# FullSS – video recording contract

Adds video recording with live on-page annotation to the existing screenshot extension (see CONTRACT.md for
general rules: MV3, plain JS, no build, no npm deps, no network, no inline scripts, Turkish UI, Chrome ≥ 116;
test browser is Chrome 143).

## Already written by the lead (do not change without telling the lead)
- `manifest.json` – adds permissions `tabCapture`, `offscreen`, `desktopCapture`, command `record-toggle`
  (Alt+Shift+R), empty `web_accessible_resources` (ask the lead if you need entries).
- `src/shared/constants.js` – `MSG.REC_*`, `REC_MODE`, `REC_STATUS`, video fields in `DEFAULT_SETTINGS`.
- `src/shared/db.js` – `putRecording`, `getRecording`, `listRecordings`, `addChunk`, `getChunks`,
  `getRecordingBlob`, `deleteRecording`, `pruneRecordings`. **Read the RecordingMeta / Chunk comment at the top.**
- `src/shared/filename.js` – `buildFilename(template, {url,title,mode,date})`.
- The lead will add `import './recorder.js';` to `src/background/service-worker.js`. Nobody else edits that file.

## File ownership
| Owner | Files |
|---|---|
| Recorder agent | `src/background/recorder.js` (+ `src/background/rec-*.js`), `src/offscreen/offscreen.html`, `src/offscreen/offscreen.js`, `src/permissions/permissions.html/.css/.js` |
| Overlay agent | `src/content/record-overlay.js` |
| Video page agent | `src/video/video.html`, `video.css`, `video.js` (+ modules in `src/video/`) |
| UI agent | `src/popup/*`, `src/options/*` (existing files – extend, keep screenshot features working) |

> **Update (implementation):** screen mode does NOT use `chrome.desktopCapture` (a SW-chosen stream is bound to
> the web tab and can't be consumed by the offscreen doc). Instead REC_START{mode:'screen'} opens
> `src/recorder/screen.html` in a popup window that calls `getDisplayMedia` on a user click and records there;
> shared engine in `src/offscreen/recorder-core.js`. `desktopCapture` permission removed.

## Types
```
RecOptions = {
  mode: 'tab' | 'screen',
  mic: boolean,           // microphone
  tabAudio: boolean,      // tab audio (tab mode) / system or tab audio if the picker offers it (screen mode)
  quality: '720p' | '1080p' | '1440p',
  fps: 15 | 24 | 30 | 60,
  format: 'mp4' | 'webm',
  countdown: boolean
}
// Missing fields fall back to settings (getSettings()).

RecState = {
  status: 'idle' | 'countdown' | 'recording' | 'paused' | 'saving',
  recordingId: string | null,
  mode: 'tab' | 'screen' | null,
  tabId: number | null,        // recorded tab (tab mode) / tab active at start (screen mode)
  elapsedMs: number,           // recorded time excluding pauses, at the moment the state was produced
  startedAt: number | null,    // Date.now() when recording (after countdown) began, adjusted so that
                               // while status==='recording': elapsed = Date.now() - startedAt
  mic: boolean,
  error: string | null         // last error (Turkish), cleared on next start
}
```

## Message flow
All messages are `{ type: MSG.X, ... }` via `chrome.runtime.sendMessage` unless stated.
Service worker listeners must ignore unknown types (`return false`) – the screenshot listener does the same.

1. Popup (user gesture → activeTab) sends `REC_START {options}`. SW (recorder.js):
   - rejects if not idle → `{ok:false, error}`.
   - **tab mode**: rejects restricted URLs (chrome://, edge://, about:, chrome-extension://, Web Store,
     view-source:) with a Turkish error. `chrome.tabCapture.getMediaStreamId({targetTabId})`.
   - **screen mode**: `chrome.desktopCapture.chooseDesktopMedia(['screen','window','tab','audio'], tab, cb)`
     → streamId (empty = user cancelled → `{ok:false, error:'İptal edildi', cancelled:true}`).
     NOTE: popup closes right after sending for screen mode, so the SW must not depend on the popup.
   - ensures the offscreen document (`src/offscreen/offscreen.html`, reasons `USER_MEDIA` + `DISPLAY_MEDIA`),
     sends it the streamId + options; offscreen calls getUserMedia (chromeMediaSource 'tab' or 'desktop',
     with maxWidth/maxHeight/maxFrameRate from quality/fps) and keeps the stream ready (stream ids expire in
     seconds, so acquire immediately).
   - Tab audio: in tab mode capturing tab audio mutes it for the user – offscreen must route the tab audio
     to an `AudioContext.destination` so the user still hears the page.
   - Mic: if `mic` and getUserMedia({audio:true}) fails with NotAllowedError in offscreen, the SW opens
     `src/permissions/permissions.html?for=mic` in a new tab (a page that asks for mic permission once with a
     clear Turkish explanation and a button, then shows "İzin verildi, bu sekmeyi kapatabilirsiniz") and
     fails the start with `{ok:false, error:'Mikrofon izni gerekiyor…'}`.
   - Mixing: mic + tab/system audio mixed with WebAudio into one audio track.
   - **tab mode**: inject `src/content/record-overlay.js` into the tab (`chrome.scripting.executeScript`),
     then `chrome.tabs.sendMessage(tabId, {type: MSG.REC_STATE, state, settings:{clickRings,cursorHighlight}})`.
     If `countdown`: status `countdown`, overlay shows 3-2-1 and sends `REC_COUNTDOWN_DONE`; SW then tells
     offscreen to start the MediaRecorder (fallback: start after 3.5 s if the message doesn't arrive, or
     immediately if the overlay couldn't be injected).
   - **screen mode**: no overlay; start immediately.
   - Responds `{ok:true}` once the stream is acquired (don't wait for the countdown).
2. Offscreen records with MediaRecorder: mimeType preference for format 'mp4':
   `video/mp4;codecs=avc1.640028,opus`, `video/mp4;codecs=avc1,opus`, `video/mp4;codecs=avc1.640028,mp4a.40.2`, `video/mp4`;
   for 'webm' (or mp4 unsupported): `video/webm;codecs=vp9,opus`, `video/webm;codecs=vp8,opus`, `video/webm`.
   `videoBitsPerSecond` ≈ 720p 5 Mbps, 1080p 8 Mbps, 1440p 14 Mbps. `start(1000)`; each `dataavailable` chunk
   → `addChunk(recordingId, seq++, blob)` directly from offscreen (same origin IDB). Writes RecordingMeta
   (`complete:false`) at start and updates it (`complete:true`, durationMs, size, width, height) on stop.
3. `REC_PAUSE` / `REC_RESUME` / `REC_STOP` / `REC_CANCEL` can come from popup, overlay, or keyboard command.
   STOP: status `saving` → offscreen stops, flushes last chunk, finalizes meta → stream tracks stopped →
   offscreen document closed → SW removes overlay (overlay removes itself on status idle) → opens
   `src/video/video.html?id=<recordingId>` in a new tab next to the recorded tab → status `idle`.
   CANCEL: same but `deleteRecording(id)` and no video page.
4. If the user ends sharing (Chrome's "Stop sharing" bar / track `ended`), the recorded tab is closed, or it
   navigates to a restricted page: treat as STOP (tab closed / ended) – recording is saved.
5. Tab navigation during tab recording: on `tabs.onUpdated status:'complete'` for the recorded tab re-inject
   the overlay and re-send `REC_STATE`.
6. Every state change: broadcast `REC_STATE {state}` with `chrome.runtime.sendMessage` (ignore no-receiver
   errors) AND `chrome.tabs.sendMessage(tabId, …)` to the recorded tab (tab mode).
7. Badge: while recording, red badge text with elapsed minutes `"0:42"`-style (update every second via
   `setInterval` in the SW; keep the SW alive – offscreen doc can ping the SW every 20 s); paused → `"❚❚"`
   orange; idle → clear. Action title "Kaydediliyor – durdurmak için tıklayın" is NOT needed (popup shows controls).
8. Command `record-toggle`: idle → start with settings defaults in tab mode on the given tab; recording/paused → stop.
9. SW restart safety: persist RecState in `chrome.storage.session` and restore on SW startup (offscreen doc
   keeps recording even if the SW is restarted; on restore, `chrome.runtime.getContexts` tells whether the
   offscreen doc exists – if not and state wasn't idle, mark the recording complete/idle).
10. `pruneRecordings()` on install/startup.

## Overlay: `src/content/record-overlay.js` (classic script, idempotent, Shadow DOM, max z-index)
Receives `REC_STATE {state, settings}` via `chrome.runtime.onMessage`. Sends `REC_PAUSE/RESUME/STOP/CANCEL`
and `REC_COUNTDOWN_DONE` via `chrome.runtime.sendMessage`.
- **Countdown**: big centered 3-2-1 (on status `countdown`), then sends `REC_COUNTDOWN_DONE` and hides the
  countdown completely *before* sending (wait 2 animation frames) so it isn't recorded.
- **Control bar** (compact pill, draggable, bottom-left by default, remembers position in sessionStorage):
  red pulsing dot + timer (computed locally from startedAt/elapsedMs), pause/resume, stop (primary),
  discard (trash, with confirm), tool buttons, color swatches (5), clear-all, minimize-to-dot toggle.
  Tooltips in Turkish.
- **Drawing tools** on a full-viewport canvas (position:fixed; pointer-events only while a drawing tool is
  active, otherwise the page stays fully usable): İmleç (no drawing), Kalem, Geçici kalem (strokes fade out
  after ~2.5 s – default drawing tool), Ok, Dikdörtgen, Vurgulayıcı (translucent wide stroke),
  Spot ışığı (dims everything except a circle around the cursor while active; wheel changes radius).
  Toggles: Tıklama halkaları (animated ring at every click, works in İmleç mode too), İmleç vurgusu
  (yellow halo following the cursor). Shortcuts while recording (only when focus isn't in an input):
  Alt+1..7 tools, Alt+C clear, Esc → İmleç tool. Handle devicePixelRatio and window resize.
  Drawings are screen-fixed (viewport coords); that is fine.
- On status `idle`: remove everything (and listeners). Must survive being injected twice.

## Video page: `src/video/video.html?id=<recordingId>` (ES modules)
Loads `getRecording(id)` + `getRecordingBlob(id)`. Turkish, same visual language as the screenshot editor
(`src/editor/editor.css` – look at it; dark header, primary blue button, light/dark tokens).
- Header: title (source page title), URL, duration, resolution, size, format badge. Primary split button
  "İndir" (original format) with menu: MP4 / WebM (re-encode only if needed), and "Sil" (deleteRecording,
  confirm, then show an empty state).
- Player: custom-styled `<video>` with controls. **WebM from MediaRecorder has no duration** → fix it
  (either patch the EBML Duration element in the blob header – preferred, write `src/video/webm-duration.js` –
  or the seek-to-end trick) so the timeline works.
- **Kırp (trim)**: a timeline bar under the player with two handles (start/end), thumbnails strip
  (sample ~10 frames with a hidden video + canvas) and current-time markers; "Önizle" plays the range;
  "Kırpılmış halini indir" exports. Export = re-encode in real time: hidden `<video>` playing the range
  → `video.captureStream()` → MediaRecorder (chosen format) with a progress bar and cancel. (Also used for
  MP4↔WebM conversion.) Fix WebM duration on the output too.
- Downloads: `chrome.downloads.download({url: URL.createObjectURL(blob), filename: buildFilename(settings.videoFilenameTemplate, {url,title,mode,date}) + ext, saveAs: settings.saveAs})`.
- "Kayıtlar" side list (or dropdown) with previous recordings from `listRecordings()` (title, date,
  duration) to switch between them; incomplete recordings marked "yarım".
- States: loading, not found, empty (no id → show recordings list).

## Popup + options (UI agent)
- Popup gets two tabs at the top: **Ekran görüntüsü** (existing content unchanged) | **Video kaydı**.
  Remember last tab in localStorage.
- Video tab, idle: segmented control Sekme / Ekran (with one-line explanations: "İşaretleme yapabilirsiniz" /
  "Tüm ekran veya bir pencere – işaretleme yok"), toggles Mikrofon, Sekme sesi, Geri sayım; quality + fps
  selects (compact row); big red **Kaydı başlat** button (Alt+Shift+R hint); link "Kayıtlarım" (opens
  `src/video/video.html`). Changing toggles also saves them to settings (so the keyboard shortcut uses them).
  On click: send `REC_START {options}`; tab mode → await response, close popup on ok, show error inline;
  screen mode → `window.close()` immediately after sending.
- Video tab, while recording (status from `REC_GET_STATE` + `REC_STATE` broadcasts; popup opens on the video
  tab automatically when not idle): live timer, status text, Duraklat/Devam, **Durdur ve kaydet**, İptal (confirm).
- Restricted-page notice applies only to screenshot + tab-mode recording; screen mode is allowed anywhere.
- Options page: new "Video" card with every video field of DEFAULT_SETTINGS
  (videoFormat, videoQuality, videoFps, videoMode, recordMic, recordTabAudio, countdown, clickRings,
  cursorHighlight, videoFilenameTemplate with live preview) + a button "Mikrofon iznini ver" that opens
  `src/permissions/permissions.html?for=mic`.
