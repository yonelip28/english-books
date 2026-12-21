// Real-browser test for src/readingSpot.js (pixel-exact reading position).
// Needs Playwright + esbuild (NOT part of the app's dependencies; run it from a machine that has them):
//   node tests/readingSpot.browser.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const esbuild = require(process.env.ESBUILD_PATH || "esbuild");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

const bundle = esbuild.buildSync({
  entryPoints: [path.join(root, "src/readingSpot.js")],
  bundle: true, format: "iife", globalName: "RS", write: false,
}).outputFiles[0].text;

// A fake reader page: fixed 70px top bar, a title + a picture whose height arrives LATE (like a real image),
// then 4000 word spans in a wrapping paragraph, then a few comic sheets.
function pageHtml({ lateImage }) {
  const words = [];
  let off = 0;
  for (let i = 0; i < 4000; i++) {
    const w = "word" + (i % 97) + (i % 7 === 0 ? "longerword" : "");
    words.push(`<span data-tts-start="${off}">${w}</span> `);
    off += w.length + 1;
  }
  return `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
  <style>
   body{margin:0;font:18px/1.7 serif}
   #bar{position:fixed;top:0;left:0;right:0;height:70px;background:#222;z-index:9}
   #wrap{padding:90px 16px 400px}
   #pic{display:block;width:100%;height:${lateImage ? 0 : 420}px;background:#cde}
   [data-comic-page]{width:100%;aspect-ratio:3/4;margin:0 0 8px;background:#eee}
  </style>
  <div id=bar></div>
  <div id=wrap><h1>Title</h1><img id=pic alt=""><div id=text>${words.join("")}</div>
  <div id=comic>${[0, 1, 2, 3].map((i) => `<div data-comic-page="${i}"></div>`).join("")}</div></div>`;
}

let failures = 0;
function check(name, ok, extra = "") {
  console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : ""));
  if (!ok) failures++;
}

const browser = await chromium.launch();
async function newPage(opts, { lateImage }) {
  const ctx = await browser.newContext({ viewport: opts.viewport, deviceScaleFactor: opts.dpr || 2 });
  const page = await ctx.newPage();
  await page.setContent(pageHtml({ lateImage }));
  await page.addScriptTag({ content: bundle });
  return { page, ctx };
}

// ---- 1. capture → leave → fresh page → restore (picture above the text loads late) --------------------------
for (const y of [0, 37, 612.5, 1480, 3333.25, 9001]) {
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const saved = await A.page.evaluate((y) => {
    window.scrollTo(0, y);
    const sp = RS.captureTextSpot(document.getElementById("text"));
    return { spot: sp, stored: RS.spotToStored(sp), y: window.scrollY };
  }, y);
  await A.ctx.close();

  // "reopen": brand new page, picture height not known yet (0) → text starts 420px higher than when saved
  const B = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: true });
  const res = await B.page.evaluate(async ({ saved }) => {
    const sel = `[data-tts-start="${saved.spot.offset}"]`;
    const getEl = () => document.querySelector(sel);
    // same passes the app's poller does
    for (let i = 0; i < 3; i++) { RS.alignToTop(getEl(), saved.stored.top); await new Promise((r) => setTimeout(r, 120)); }
    const stop = RS.holdSpot(getEl, saved.stored.top, { ms: 3000 });
    // the late picture arrives AFTER the jump, pushing everything down by 420px
    setTimeout(() => { document.getElementById("pic").style.height = "420px"; }, 400);
    await new Promise((r) => setTimeout(r, 1200));
    const r = getEl().getBoundingClientRect();
    return { top: r.top, y: window.scrollY, savedTop: saved.stored.top };
  }, { saved });
  const maxY = await B.page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  const expectY = Math.min(saved.y, maxY);
  check(`restore y=${y} (late picture)`, Math.abs(res.top - res.savedTop) < 0.6 && Math.abs(res.y - expectY) < 0.6,
    `anchor top ${res.top.toFixed(2)} vs saved ${res.savedTop} · scrollY ${res.y} vs ${saved.y}`);
  await B.ctx.close();
}

// ---- 2. different screen width: the SAME word must come back at the SAME distance from the top ----------------
{
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const saved = await A.page.evaluate(() => {
    window.scrollTo(0, 2500.5);
    const sp = RS.captureTextSpot(document.getElementById("text"));
    return { spot: sp, stored: RS.spotToStored(sp) };
  });
  await A.ctx.close();
  const B = await newPage({ viewport: { width: 430, height: 900 } }, { lateImage: false });
  const top = await B.page.evaluate(({ saved }) => {
    const el = document.querySelector(`[data-tts-start="${saved.spot.offset}"]`);
    RS.alignToTop(el, saved.stored.top);
    return el.getBoundingClientRect().top;
  }, { saved });
  check("other width: same word at same distance from top", Math.abs(top - saved.stored.top) < 0.6, `${top.toFixed(2)} vs ${saved.stored.top}`);
  await B.ctx.close();
}

// ---- 3. binary-search anchor == the old linear "first word below the top bar" ------------------------------
{
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const ok = await A.page.evaluate(() => {
    let bad = 0;
    for (const y of [0, 50, 300, 1234, 2222, 5000, 8000, 12000]) {
      window.scrollTo(0, y);
      const sp = RS.captureTextSpot(document.getElementById("text"));
      let lin = null;
      for (const el of document.querySelectorAll("#text [data-tts-start]")) {
        if (el.getBoundingClientRect().bottom > RS.TOP_BAR_PX) { lin = parseInt(el.getAttribute("data-tts-start"), 10); break; }
      }
      if (!sp || sp.offset !== lin) bad++;
    }
    return bad === 0;
  });
  check("anchor word identical to linear search", ok);
  await A.ctx.close();
}

// ---- 4. holdSpot hands off the moment the reader touches / scrolls ------------------------------------------
{
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const r = await A.page.evaluate(async () => {
    window.scrollTo(0, 1500);
    const sp = RS.captureTextSpot(document.getElementById("text"));
    const getEl = () => document.querySelector(`[data-tts-start="${sp.offset}"]`);
    RS.holdSpot(getEl, sp.top, { ms: 3000 });
    document.documentElement.style.overflowAnchor = "none"; // keep the browser's own scroll anchoring out of this check
    document.body.style.overflowAnchor = "none";
    window.dispatchEvent(new Event("touchstart")); // reader takes over
    window.scrollTo(0, 2600); // reader scrolls away
    document.getElementById("pic").style.height = "50px"; // layout changes afterwards
    await new Promise((x) => setTimeout(x, 500));
    return window.scrollY;
  });
  check("hold stops on reader input (does not fight the reader)", Math.abs(r - 2600) < 60, `scrollY ${r}`);
  await A.ctx.close();
}

// ---- 5. comic page: exact when same width, fraction fallback when not ---------------------------------------
{
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const saved = await A.page.evaluate(() => {
    const el = document.querySelector('[data-comic-page="2"]');
    window.scrollTo(0, el.getBoundingClientRect().top + scrollY + 211.5 - 70);
    const rect = el.getBoundingClientRect();
    const frac = Math.round(((70 - rect.top) / rect.height) * 999);
    const off = 2 * 1000 + frac;
    return { sp: RS.captureComicSpot(off), off, y: scrollY };
  });
  await A.ctx.close();
  const B = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: true });
  const y2 = await B.page.evaluate(async ({ saved }) => {
    const ex = RS.spotToStored(saved.sp);
    document.getElementById("pic").style.height = "420px";
    RS.alignComic(saved.off, ex, () => false);
    return window.scrollY;
  }, { saved });
  check("comic page restored to the exact pixel", Math.abs(y2 - saved.y) < 0.6, `${y2} vs ${saved.y}`);
  await B.ctx.close();
}

// ---- 6. the arrival: native smooth scroll from the start, no jump, exact landing --------------------------------
{
  const A = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const saved = await A.page.evaluate(() => {
    window.scrollTo(0, 7777.5);
    const sp = RS.captureTextSpot(document.getElementById("text"));
    return { spot: sp, stored: RS.spotToStored(sp), y: scrollY };
  });
  await A.ctx.close();
  for (const late of [false, true]) {
    const B = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: late });
    const r = await B.page.evaluate(async ({ saved, late }) => {
      const getEl = () => document.querySelector(`[data-tts-start="${saved.spot.offset}"]`);
      const ys = [];
      let glidingSeen = false;
      window.addEventListener("scroll", () => { ys.push(scrollY); if (window.__rrGliding) glidingSeen = true; });
      if (late) setTimeout(() => { document.getElementById("pic").style.height = "420px"; }, 150); // picture arrives mid-scroll
      const t0 = performance.now();
      const res = await new Promise((resolve) => RS.smoothAlignToTop(getEl, saved.stored.top, { from: 0, onDone: (ok) => resolve({ ok, ms: performance.now() - t0 }) }));
      const top = getEl().getBoundingClientRect().top;
      const total = Math.max(...ys);
      let biggestStep = 0;
      for (let i = 1; i < ys.length; i++) biggestStep = Math.max(biggestStep, Math.abs(ys[i] - ys[i - 1]));
      return { ...res, top, frames: ys.length, biggestStep, total, glidingSeen, glidingAfter: !!window.__rrGliding };
    }, { saved, late });
    const tag = late ? " (picture loads mid-scroll)" : "";
    check("arrival lands on the exact pixel" + tag, r.ok && Math.abs(r.top - saved.stored.top) < 0.6, `anchor ${r.top.toFixed(2)} vs ${saved.stored.top}`);
    check("arrival is a real scroll (many frames, not one jump)" + tag, r.frames > 8 && (late || r.biggestStep < r.total * 0.5), `${r.frames} scroll frames, ${Math.round(r.ms)}ms, biggest step ${Math.round(r.biggestStep)}px of ${Math.round(r.total)}px`);
    await B.ctx.close();
  }
}
{
  const B = await newPage({ viewport: { width: 390, height: 780 } }, { lateImage: false });
  const r = await B.page.evaluate(async () => {
    window.scrollTo(0, 0);
    const el = document.querySelectorAll("#text [data-tts-start]")[3000];
    let called = false;
    RS.smoothAlignToTop(() => el, 70, { onDone: () => { called = true; } });
    await new Promise((x) => setTimeout(x, 120));
    window.dispatchEvent(new Event("touchstart")); // reader grabs the screen mid-scroll
    const y1 = scrollY;
    await new Promise((x) => setTimeout(x, 600));
    return { moved: scrollY - y1, called, glidingAfter: !!window.__rrGliding };
  });
  check("arrival stops when the reader touches the screen", Math.abs(r.moved) < 4 && !r.called, `moved ${r.moved}`);
  await B.ctx.close();
}

await browser.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
