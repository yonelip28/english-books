// readingSpot — pixel-exact "where was I" for the reader.
//
// The old position memory stored only the TOP VISIBLE WORD (a character offset). Coming back put that word at the
// top of the screen, so everything between "the word" and "the real scroll position" was lost: up to a full line
// (~30px) of text, plus whatever part of a title / picture / comic page was on screen.
//
// A "spot" adds the missing part. For the anchor word (text) or the anchor comic page it records the anchor's
// EXACT distance from the top of the screen (`top`, sub-pixel), plus the raw scroll position (`y`) and the screen
// width (`vw`). Restoring scrolls so that the same anchor sits at the same `top` again — i.e. the page is back at
// the very pixel it was left on — and then keeps correcting for a short while, because pictures / fonts that finish
// loading AFTER the jump change the page height and would otherwise push the text away from the saved pixel.
//
// Pure DOM helpers, no React and no storage, so they are unit-tested in a real browser (tests/readingSpot.browser.mjs).

export const TOP_BAR_PX = 70; // the fixed top bar: the first word that ends below this line is "the word the reader is at"

const r2 = (n) => Math.round(n * 100) / 100;

export function currentScrollY() {
  return window.scrollY || window.pageYOffset || (document.documentElement && document.documentElement.scrollTop) || 0;
}

// ---- capture ---------------------------------------------------------------------------------------------------

// Text chapter. Returns { offset, top, y, vw } or null when no word is on screen / the container is detached.
//   offset = data-tts-start of the anchor word (PAGE-relative in pagination mode — the caller adds the page start)
//   top    = the anchor word's exact distance from the top of the viewport (may be < TOP_BAR_PX, even negative)
// The anchor is the first word whose bottom edge is below the top bar. Words are in document order, so it is found by
// binary search (a few layout reads even in a 20,000-word chapter) instead of walking from the first word.
export function captureTextSpot(container) {
  if (!container || container.isConnected === false) return null;
  const nodes = container.querySelectorAll("[data-tts-start]");
  const n = nodes.length;
  if (!n) return null;
  let lo = 0;
  let hi = n - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid].getBoundingClientRect().bottom > TOP_BAR_PX) {
      found = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (found < 0) return null;
  // tolerate a few out-of-order boxes (drop cap, floats): step back while the previous word also qualifies
  while (found > 0 && nodes[found - 1].getBoundingClientRect().bottom > TOP_BAR_PX) found--;
  const el = nodes[found];
  const offset = parseInt(el.getAttribute("data-tts-start"), 10);
  if (!Number.isFinite(offset)) return null;
  return { offset, top: r2(el.getBoundingClientRect().top), y: r2(currentScrollY()), vw: window.innerWidth };
}

// Comic chapter. `offset` is the existing page*1000+fraction number (from getCurrentComicOffset); this adds the exact
// distance of that comic page's top edge from the top of the screen and the page width (the page is a fixed-aspect
// sheet, so with the same width its pixel layout is identical and the pixel spot is valid).
export function captureComicSpot(offset) {
  if (offset == null) return null;
  const pi = Math.floor(offset / 1000);
  const el = document.querySelector(`[data-comic-page="${pi}"]`);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return null;
  return { offset, top: r2(rect.top), pw: r2(rect.width), y: r2(currentScrollY()), vw: window.innerWidth };
}

// What gets stored next to charOffset. Only finite numbers are kept.
export function spotToStored(spot) {
  if (!spot || !Number.isFinite(spot.top)) return null;
  const out = { top: spot.top };
  if (Number.isFinite(spot.y)) out.y = spot.y;
  if (Number.isFinite(spot.vw)) out.vw = spot.vw;
  if (Number.isFinite(spot.pw)) out.pw = spot.pw;
  return out;
}

// A saved position is worth jumping to even when it is "the first word, scrolled a bit" (title / picture zone).
export function hasExactSpot(pos) {
  return !!pos && Number.isFinite(pos.top);
}

// ---- restore ---------------------------------------------------------------------------------------------------

// Scrolls so that `el` sits `savedTop` px from the top of the viewport. Returns the correction that was needed
// (0 = it was already exact). Instant (never smooth: a smooth scroll can't be verified and ends at a different pixel).
export function alignToTop(el, savedTop) {
  if (!el || !Number.isFinite(savedTop)) return 0;
  const delta = el.getBoundingClientRect().top - savedTop;
  if (Math.abs(delta) < 0.25) return 0;
  window.scrollTo({ top: Math.max(0, currentScrollY() + delta), left: 0, behavior: "auto" });
  return delta;
}

// The "back to where I was" arrival: the page SCROLLS from where it is (the start of the text) down to the saved pixel,
// smoothly, with no jump.
//
// It uses the browser's own smooth scrolling (scrollTo behavior:"smooth"), which runs on the compositor / GPU thread — the
// same machinery as a finger fling — instead of moving the page from JavaScript frame by frame. Moving it from JS
// (the earlier version) made the phone stop and start ("in pieces") whenever the main thread was busy painting text.
//  * The exact target is measured first (anchor word -> saved distance from the top), so the native scroll already ends
//    on the pixel; the end is detected (scroll stopped moving) and a final check corrects any leftover — a small
//    leftover instantly (invisible), a big one (a picture loaded during the scroll) with another smooth scroll.
//  * Because the browser animates it off the main thread, the app can keep working during the scroll (the floating
//    buttons appear as soon as the page passes them) without making it stutter — nothing is paused or deferred.
// "Reduce motion" users and tiny distances get an instant move. Touching / scrolling stops it at once (no onDone then).
//   getEl() -> the anchor element · opts: { from (px, default: where the page is now), onDone(ok) }
// Returns a cancel function.
export function smoothAlignToTop(getEl, savedTop, opts) {
  const o = opts || {};
  let dead = false;
  let raf = 0;
  const cleanups = [];
  const release = () => {
    cleanups.forEach((f) => { try { f(); } catch (e) {} });
    cleanups.length = 0;
  };
  const done = (ok) => {
    if (dead) return;
    dead = true;
    release();
    if (o.onDone) o.onDone(ok);
  };
  const cancel = () => {
    if (dead) return;
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    // halt a running smooth scroll right where it is: re-aim it 1px ahead (a scroll "to where it already is" is ignored by the
    // browser and would let the old animation run on). A real touch / wheel / key already stops it natively; this covers the rest.
    try { window.scrollTo({ top: currentScrollY() + 1, left: 0, behavior: "smooth" }); } catch (e) {}
    release();
  };
  const target = () => {
    const el = getEl();
    return el && el.isConnected !== false ? currentScrollY() + el.getBoundingClientRect().top - savedTop : null;
  };
  if (o.from != null && Math.abs(currentScrollY() - o.from) > 0.5) window.scrollTo({ top: o.from, left: 0, behavior: "auto" });
  const tgt0 = target();
  if (tgt0 == null) { done(false); return cancel; }
  let reduce = false;
  try { reduce = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) {}
  if (Math.abs(tgt0 - currentScrollY()) < 120 || reduce || typeof requestAnimationFrame === "undefined") {
    const el = getEl();
    if (el) alignToTop(el, savedTop);
    done(true);
    return cancel;
  }
  ["touchstart", "wheel", "pointerdown", "mousedown", "keydown"].forEach((ev) => {
    window.addEventListener(ev, cancel, { passive: true, capture: true, once: true });
    cleanups.push(() => window.removeEventListener(ev, cancel, { capture: true }));
  });
  let corrections = 0;
  let lastY = currentScrollY();
  let still = 0;
  let moved = false;
  let began = 0;
  const startScroll = (t) => {
    window.scrollTo({ top: Math.max(0, t), left: 0, behavior: "smooth" });
    lastY = currentScrollY();
    still = 0;
    moved = false;
    began = 0;
  };
  // the scroll has ended (stopped moving): verify the pixel
  const settle = () => {
    const el = getEl();
    if (!el) { done(false); return; }
    const delta = el.getBoundingClientRect().top - savedTop;
    if (Math.abs(delta) < 0.25) { done(true); return; }
    if (Math.abs(delta) > 60 && corrections < 2) { // something above changed height during the scroll: one more smooth scroll
      corrections++;
      startScroll(currentScrollY() + delta);
      raf = requestAnimationFrame(tick);
      return;
    }
    alignToTop(el, savedTop); // small leftover: invisible instant correction
    done(true);
  };
  const tick = (now) => {
    raf = 0;
    if (dead) return;
    if (!began) began = now;
    const y = currentScrollY();
    if (Math.abs(y - lastY) > 0.5) { moved = true; still = 0; } else still++;
    lastY = y;
    // ended = it moved and has now been still for ~8 frames; or it never started (no smooth-scroll support) after 0.4s; hard stop at 5s
    if ((moved && still >= 8) || (!moved && now - began > 400) || now - began > 5000) { settle(); return; }
    raf = requestAnimationFrame(tick);
  };
  startScroll(tgt0);
  raf = requestAnimationFrame(tick);
  return cancel;
}

// Comic: put the comic page `pi` back at the saved distance from the top if the page is still the same width,
// otherwise (different screen / rotation) fall back to the fraction-of-page position. Returns false while the page
// isn't in the DOM / laid out yet (the caller retries).
export function alignComic(offset, exact, fractionFallback) {
  const pi = Math.floor(offset / 1000);
  const el = document.querySelector(`[data-comic-page="${pi}"]`);
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return false;
  if (exact && Number.isFinite(exact.top) && Number.isFinite(exact.pw) && Math.abs(exact.pw - rect.width) < 1) {
    alignToTop(el, exact.top);
    return true;
  }
  return fractionFallback ? fractionFallback() : false;
}

// After the jump, the page may still change height (pictures, web fonts, a late translation block...). For up to
// `ms` this re-aligns whenever the layout moves, and stops at once if the reader touches / scrolls / presses a key
// (so it can never fight the reader). `getEl` is re-evaluated each time (a page turn can replace the element).
// Returns a function that stops it.
export function holdSpot(getEl, savedTop, opts) {
  const ms = (opts && opts.ms) || 5000;
  let stopped = false;
  const cleanups = [];
  let raf = 0;
  function fix() {
    raf = 0;
    if (stopped) return;
    const el = getEl();
    if (el && el.isConnected !== false) alignToTop(el, savedTop);
  }
  function schedule() {
    if (stopped || raf) return;
    raf = requestAnimationFrame(fix);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    cleanups.forEach((f) => { try { f(); } catch (e) {} });
  }
  // the reader took over → hands off
  ["touchstart", "wheel", "pointerdown", "mousedown", "keydown"].forEach((ev) => {
    window.addEventListener(ev, stop, { passive: true, capture: true, once: true });
    cleanups.push(() => window.removeEventListener(ev, stop, { capture: true }));
  });
  // a picture / frame finished loading anywhere on the page
  document.addEventListener("load", schedule, true);
  cleanups.push(() => document.removeEventListener("load", schedule, true));
  // the page got taller / shorter
  if (typeof ResizeObserver !== "undefined" && document.body) {
    const ro = new ResizeObserver(schedule);
    ro.observe(document.body);
    ro.observe(document.documentElement);
    cleanups.push(() => ro.disconnect());
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule, () => {});
  const t = setTimeout(stop, ms);
  cleanups.push(() => clearTimeout(t));
  return stop;
}
