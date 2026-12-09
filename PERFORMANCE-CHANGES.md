# Performance update - what changed (and what deliberately did not)

## Changed
1. src/appStorage.js (also inlined in the local-test HTML)
   - Writes are batched: many setItem() calls to one key in a row (reading position, comic LRU stamps...) become ONE IndexedDB write
     (250 ms). Reads stay instant (memory). flush() and page hide/close write at once.
   - Small values (<= 64K chars) are mirrored into localStorage 800 ms after they change (not marked as emergency backup, so IndexedDB
     stays the source of truth; the mirror is only used if IndexedDB has nothing for that key). Heavy values / comic-img::* are never mirrored.
   - Page hide/close: every still-unsaved small value is written to localStorage and listed as an emergency backup; the next start
     moves it into IndexedDB (existing mechanism). The marker is cleared only when IndexedDB holds the NEWEST value.
   - New appStorage.dropHeavyLegacyCopies(): removes ONLY heavy leftovers from localStorage (comic-img::* and copies > 100K chars that
     IndexedDB already holds). Never touches small copies, emergency backups, comicwords:*, or anything IndexedDB lacks. Runs once at idle after start.
2. src/app.jsx comicSaveText(): OCR'd word texts were written with JSON.stringify + localStorage.setItem for EVERY word box (synchronous,
   main thread). Now one write per burst (700 ms) and on page hide. Reading (comicLoadSaved) sees pending data first. Same keys, same format.
3. tests/appStorage.test.mjs: 12 tests (batching, ordering, delete, mirror, page-hide safety net, backup precedence, legacy migration,
   IndexedDB failure, cleanup safety).

## Not changed (and why)
- Web Worker for comic analysis: ALREADY exists (getComicWorker/comicAnalyseOffThread; analysePanelPixels runs in a Blob worker, with
  transferable buffers and a main-thread fallback). Tesseract.js runs in its own worker. comicPdf.js?raw is the worker's program, not unused.
- CSS [style*=...] -> classes: not done. The selectors match inline-style text on ~45 patterns across the whole 45k-line JSX; migrating them
  safely needs a rendered before/after comparison, which cannot be run here.
- Images as Blobs: not done. ComicAssetLibrary is a synchronous string API that the comic engine, backup code and tests depend on.
- React memoization: the reader/comic panels are already memoized (React.memo, useMemo, useDeferredValue); blind changes risk stale UI.
