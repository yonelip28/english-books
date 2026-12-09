// pdfExtract.js — reads a PDF into plain data (text lines / comic panels + lettering). ONE source of truth that runs in
// the browser (the app) AND on the server (the background import job): everything that touches the environment comes in
// through `platform`, so the exact same extraction code is used on both sides.
//
//   platform = {
//     pdfjsLib,                  // pdf.js (browser: window.pdfjsLib; server: pdfjs-dist legacy build)
//     createCanvas(w, h),        // a 2D canvas (browser: <canvas>; server: @napi-rs/canvas)
//     Tesseract,                 // the Tesseract.js namespace, or null when OCR is not available
//     createOcrWorker(),         // async -> a ready Tesseract worker (language data, parameters)
//     ocrInput(canvas),          // what to hand to worker.recognize (browser: the canvas itself; server: a PNG buffer)
//     pdfOptions,                // extra getDocument() options (server: fonts / cmaps location)
//   }
//
// The server copy (generation/pdfExtract.js in the backend) is GENERATED from this file with esbuild — edit it here.

import * as CPDF from "./comicPdf.js";

export function createPdfExtractors(platform) {
  const { pdfjsLib, Tesseract, createCanvas, createOcrWorker } = platform;
  const ocrInput = platform.ocrInput || ((c) => c);
  const pdfOptions = platform.pdfOptions || {};

// Extracts a PDF page by page as an array of LINES (not one flat string),
// keeping each line's font size and its vertical position on the page.
// That extra structure is what lets us later tell a real chapter heading
// (its own short line, printed noticeably larger than the surrounding
// paragraphs — the "big drop-cap-style chapter start" look) apart from a
// running header/footer or an ordinary sentence that just happens to be
// short.
async function extractPdfText(file, onProgress) {
  if (!pdfjsLib) throw new Error("ספריית קריאת ה-PDF לא נטענה (בדקו חיבור לאינטרנט ורעננו את הדף).");
  const buf = file instanceof Uint8Array ? Uint8Array.from(file).buffer : await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, ...pdfOptions }).promise;
  let meta = {};
  try {
    const info = await pdf.getMetadata();
    if (info && info.info && info.info.Title) meta.title = String(info.info.Title).trim();
    if (info && info.info && info.info.Author) meta.author = String(info.info.Author).trim();
  } catch (e) {
    // metadata is optional — ignore failures
  }
  const pages = [];
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    if (onProgress) onProgress(pageNum, pdf.numPages);
    const page = await pdf.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    let pageImages = [];
    try {
      pageImages = await extractPageEmbeddedImages(page, viewport, content);
    } catch (e) {
      // best-effort: a page that fails to yield images still contributes its text
    }
    const figRects = pageImages.filter((im) => im.rect).map((im) => im.rect);
    const inFigure = (item) => {
      const cx = item.transform[4] + (item.width || 0) / 2;
      const cy = item.transform[5] + (Math.abs(item.height) || 0) / 2;
      return figRects.some((r) => cx >= r.x0 - 2 && cx <= r.x1 + 2 && cy >= r.y0 - 2 && cy <= r.y1 + 2);
    };
    const rawLines = [];
    let current = null;
    content.items.forEach((item) => {
      if (!item.str) return;
      if (figRects.length && inFigure(item)) return;
      const y = item.transform[5];
      const fontSize = Math.hypot(item.transform[2], item.transform[3]) || Math.abs(item.transform[3]) || 0;
      if (current && Math.abs(y - current.y) <= 2) {
        { const gap = item.transform[4] - (current.endX || item.transform[4]); if (gap > 0.15 * fontSize && !/\s$/.test(current.text) && !/^\s/.test(item.str)) current.text += " "; current.text += item.str; current.endX = item.transform[4] + (item.width || 0); }
        current.maxFont = Math.max(current.maxFont, fontSize);
      } else {
        if (current) rawLines.push(current);
        current = { y, text: item.str, maxFont: fontSize, endX: item.transform[4] + (item.width || 0) };
      }
    });
    if (current) rawLines.push(current);
    // Decorative multi-line "drop cap" opening letters (the big first
    // letter a chapter often opens on) are frequently emitted by the PDF's
    // own content stream out of reading order, at a position that doesn't
    // reliably line up with any single line on THIS page. Trying to place
    // it correctly with only one page's worth of context (sometimes just a
    // handful of lines, when most of the page is a full-page illustration)
    // is exactly what kept going wrong. It's resolved later instead, in
    // splitPdfIntoChapters, once the exact start of each chapter is known
    // and the whole book's lines are available in one continuous, correctly
    // ordered sequence — see resolveDropCapLetters below. Here, lines are
    // just returned as extracted, including any oversized short one.
    const mergedRawLines = rawLines;
    // PDF's y-axis grows upward from the bottom of the page, so sorting by
    // descending y puts lines back in natural top-to-bottom reading order.
    mergedRawLines.sort((a, b) => b.y - a.y);
    const lines = mergedRawLines
      .map((l) => ({ text: l.text.replace(/\s+/g, " ").trim(), fontSize: l.maxFont, y: l.y }))
      .filter((l) => l.text.length > 0);
    const images = pageImages.map((im) => ({ y: im.y, dataUrl: im.dataUrl }));
    pages.push({ pageNum, lines, images });
  }
  // Also render the very first and very last page as plain images (not
  // text) — real books often have a front/back cover as the first/last
  // page(s) of the PDF, which is mostly artwork rather than extractable
  // text. These are only ever used as a fallback "original cover" display
  // if the reader turns on the cover-page setting; they're never shown or
  // parsed as chapter text.
  let frontCoverImage = null;
  let backCoverImage = null;
  try {
    frontCoverImage = await renderPdfPageToImage(pdf, 1);
    if (pdf.numPages > 1) backCoverImage = await renderPdfPageToImage(pdf, pdf.numPages);
  } catch (e) {
    // Cover rendering is a nice-to-have — never let it block the actual import.
  }
  return { pages, meta, frontCoverImage, backCoverImage };
}

async function renderPdfPageToImage(pdf, pageNum) {
  const page = await pdf.getPage(pageNum);
  // Scale/quality kept modest on purpose: this is only ever shown as an
  // optional fallback "original cover" page (see extractPdfText above), not
  // used for reading text, so it doesn't need to be full-resolution — and
  // every extra KB here gets stored twice per book (front + back) and
  // shipped in every cloud backup.
  const viewport = page.getViewport({ scale: 1.1 });
  const canvas = createCanvas(1, 1);
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL("image/jpeg", 0.6);
}

// ---------------------------------------------------------------------------
// Comic PDF import. A comic PDF is usually a scan — one picture per page, no text layer — so each
// page is rendered, its panels are found (CPDF.detectPanels: cuts along the paper gutters, so a
// bubble that sticks out of its frame stays inside the panel), every panel is stored as its own
// picture, and the lettering is read (the PDF's own text layer when it has one, OCR otherwise) and
// kept as tappable words positioned over the printed lettering. See src/comicPdf.js.
// ---------------------------------------------------------------------------
const COMIC_PDF_RENDER_LONG = 1500; // px, long side of the rendered page the panels are cut from
const COMIC_PDF_DETECT_LONG = 1100; // px, long side of the copy used to find the panels
const COMIC_PDF_OCR_LONG = 2300; // px, long side of the copy handed to OCR (small lettering needs the size)
const COMIC_PDF_CROP_MAX_EDGE = 780; // px, longest side of a stored panel picture
const COMIC_PDF_CROP_QUALITY = 0.74;

function comicPdfCanvas(w, h) {
  const c = createCanvas(1, 1);
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

async function comicPdfRenderPage(pdf, pageNum, longEdge) {
  const page = await pdf.getPage(pageNum);
  const v1 = page.getViewport({ scale: 1 });
  const scale = (longEdge || COMIC_PDF_RENDER_LONG) / Math.max(v1.width, v1.height);
  const viewport = page.getViewport({ scale });
  const canvas = comicPdfCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { page, viewport, canvas };
}

// Panels of one rendered page, in the rendered page's own pixels (padded, in reading order).
function comicPdfLayoutOf(canvas) {
  const k = Math.min(1, COMIC_PDF_DETECT_LONG / Math.max(canvas.width, canvas.height));
  const small = comicPdfCanvas(canvas.width * k, canvas.height * k);
  const sctx = small.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(canvas, 0, 0, small.width, small.height);
  const det = CPDF.detectPanels(sctx.getImageData(0, 0, small.width, small.height));
  const fx = canvas.width / small.width;
  const fy = canvas.height / small.height;
  const scaled = det.boxes.map((b) => ({ x0: Math.floor(b.x0 * fx), y0: Math.floor(b.y0 * fy), x1: Math.ceil(b.x1 * fx), y1: Math.ceil(b.y1 * fy) }));
  const pad = Math.max(2, Math.round(canvas.width * 0.004));
  const boxes = CPDF.padBoxes(scaled, canvas.width, canvas.height, pad);
  return { boxes, paper: det.paper, fullBleed: det.fullBleed, W: canvas.width, H: canvas.height };
}

function comicPdfCropDataUrl(canvas, b, maxEdge) {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  const k = Math.min(1, (maxEdge || COMIC_PDF_CROP_MAX_EDGE) / Math.max(w, h));
  const c = comicPdfCanvas(w * k, h * k);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, b.x0, b.y0, w, h, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", COMIC_PDF_CROP_QUALITY);
}

// Which panel a word belongs to: the one that contains its centre; a word whose centre sits just outside every
// panel (on the frame, in the gutter) goes to the NEAREST panel, so no word is ever left without a tappable area.
function comicPdfPanelIndexOf(boxes, w) {
  const cx = (w.x0 + w.x1) / 2;
  const cy = (w.y0 + w.y1) / 2;
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    const dx = cx < b.x0 ? b.x0 - cx : cx > b.x1 ? cx - b.x1 : 0;
    const dy = cy < b.y0 ? b.y0 - cy : cy > b.y1 ? cy - b.y1 : 0;
    const d = dx * dx + dy * dy;
    if (d === 0) return i;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// Words of one page, in rendered-page pixels: from the PDF text layer when the page has real text,
// otherwise by OCR (the gutters are painted white first so frame lines and page numbers are not read).
async function comicPdfPageWords(page, viewport, canvas, boxes, ocrWorker) {
  try {
    const tc = await page.getTextContent();
    const chars = tc.items.reduce((n, it) => n + ((it && it.str) || "").trim().length, 0);
    if (chars >= 25) {
      const words = CPDF.wordsFromTextItems(tc.items, (x, y) => viewport.convertToViewportPoint(x, y));
      if (words.length >= 4) return { words, source: "text" };
    }
  } catch (e) { /* no usable text layer — read it by OCR instead */ }
  if (!ocrWorker) return { words: [], source: "none" };
  const k = COMIC_PDF_OCR_LONG / Math.max(canvas.width, canvas.height);
  const oc = comicPdfCanvas(canvas.width * k, canvas.height * k);
  const octx = oc.getContext("2d", { willReadFrequently: true });
  octx.fillStyle = "#ffffff";
  octx.fillRect(0, 0, oc.width, oc.height);
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = "high";
  boxes.forEach((b) => octx.drawImage(canvas, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, b.x0 * k, b.y0 * k, (b.x1 - b.x0) * k, (b.y1 - b.y0) * k));
  const { data } = await ocrWorker.recognize(ocrInput(oc), {}, { text: false, blocks: true });
  let words = CPDF.flattenOcrWords(data).map((w) => ({ ...w, x0: w.x0 / k, y0: w.y0 / k, x1: w.x1 / k, y1: w.y1 / k }));
  // Second read: every panel on its own, enlarged and contrast-stretched. The page-wide pass misses words that touch a bubble
  // outline or sit on a tinted bubble; a close-up of one panel reads them. Everything found is merged in (it can only add words).
  try { words = await comicPdfPanelPass(canvas, boxes, words, ocrWorker); } catch (e) { /* keep the page-pass words */ }
  // The page-wide pass skips some lettering (boxed captions like "MEANWHILE…", a word in the middle of a bubble).
  // Search for lines of lettering nothing has read yet and read each one on its own. Best-effort: it can only add words.
  try { words = await comicPdfRescueLettering(canvas, boxes, words, ocrWorker); } catch (e) { /* keep the page-pass words */ }
  // Third read, bubble by bubble: the words INSIDE a bubble that the passes above skipped (first word of a line, "URSA!" …).
  try { words = await comicPdfBubblePass(canvas, boxes, words, ocrWorker); } catch (e) { /* keep what we have */ }
  return { words, source: "ocr" };
}

// Stretches the contrast of a canvas in place (the darkest 1% → black, the lightest 20% → white): lettering on a tinted
// bubble or a faded scan becomes plain black on white for the recogniser.
function comicPdfStretchContrast(c) {
  const ctx = c.getContext("2d", { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) hist[(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) | 0]++;
  const n = d.length / 4;
  let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.01) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.2) { hi = v; break; } }
  if (hi - lo < 40) return;
  const k = 255 / (hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = Math.max(0, Math.min(255, (l - lo) * k));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
}

async function comicPdfPanelPass(canvas, boxes, words, ocrWorker) {
  const extra = [];
  for (const b of boxes) {
    const w = b.x1 - b.x0, h = b.y1 - b.y0;
    if (w < 40 || h < 40) continue;
    const s = Math.max(1, Math.min(3, 1700 / Math.max(w, h)));
    const margin = 24;
    const c = comicPdfCanvas(w * s + margin * 2, h * s + margin * 2);
    const cctx = c.getContext("2d", { willReadFrequently: true });
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(0, 0, c.width, c.height);
    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = "high";
    cctx.drawImage(canvas, b.x0, b.y0, w, h, margin, margin, w * s, h * s);
    try { comicPdfStretchContrast(c); } catch (e) { /* the plain crop is still readable */ }
    const res = await ocrWorker.recognize(ocrInput(c), {}, { text: false, blocks: true });
    for (const r of CPDF.flattenOcrWords(res && res.data)) {
      extra.push({ ...r, x0: b.x0 + (r.x0 - margin) / s, y0: b.y0 + (r.y0 - margin) / s, x1: b.x0 + (r.x1 - margin) / s, y1: b.y0 + (r.y1 - margin) / s });
    }
  }
  return CPDF.mergePassWords(words, extra.filter((r) => r.x1 > r.x0 && r.y1 > r.y0));
}

// Third reading, one speech bubble at a time. The page and panel passes read a bubble among a lot of drawing; here the bubble is
// cut out together with a margin of one line, enlarged to a comfortable letter height, contrast-stretched and read as ONE block
// of text. That finds the words the earlier passes skipped INSIDE a bubble that was otherwise read (the first word of a line, a
// word next to the outline, the last "URSA!"). Only words that sit in or right beside the bubble are accepted, so the
// drawing around it cannot add hatching. Best-effort: it can only add words.
async function comicPdfBubblePass(canvas, boxes, words, ocrWorker) {
  if (!words.length) return words;
  const bubbles = CPDF.groupWordsIntoBubbles(words).slice(0, 36);
  const panelOf = (cx, cy) => boxes.find((b) => cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) || null;
  try { await ocrWorker.setParameters({ tessedit_pageseg_mode: (Tesseract.PSM && Tesseract.PSM.SINGLE_BLOCK) || "6" }); } catch (e) { /* default mode is still usable */ }
  let out = words;
  try {
    for (const bub of bubbles) {
      const bb = bub.bbox;
      const lh = Math.max(6, (bb.y1 - bb.y0) / Math.max(1, bub.lines));
      const pb = panelOf((bb.x0 + bb.x1) / 2, (bb.y0 + bb.y1) / 2);
      const lim = pb || { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height };
      const padX = lh * 1.3, padY = lh * 1.0;
      const rx0 = Math.max(lim.x0, Math.floor(bb.x0 - padX)), ry0 = Math.max(lim.y0, Math.floor(bb.y0 - padY));
      const rx1 = Math.min(lim.x1, Math.ceil(bb.x1 + padX)), ry1 = Math.min(lim.y1, Math.ceil(bb.y1 + padY));
      if (rx1 - rx0 < 8 || ry1 - ry0 < 8) continue;
      const s = Math.max(1, Math.min(5, 44 / lh)); // letters ~44 px tall
      const margin = 28;
      const c = comicPdfCanvas((rx1 - rx0) * s + margin * 2, (ry1 - ry0) * s + margin * 2);
      const cctx = c.getContext("2d", { willReadFrequently: true });
      cctx.fillStyle = "#ffffff";
      cctx.fillRect(0, 0, c.width, c.height);
      cctx.imageSmoothingEnabled = true;
      cctx.imageSmoothingQuality = "high";
      cctx.drawImage(canvas, rx0, ry0, rx1 - rx0, ry1 - ry0, margin, margin, (rx1 - rx0) * s, (ry1 - ry0) * s);
      try { comicPdfStretchContrast(c); } catch (e) { /* the plain crop is still readable */ }
      const res = await ocrWorker.recognize(ocrInput(c), {}, { text: false, blocks: true });
      const ax0 = bb.x0 - lh * 1.0, ax1 = bb.x1 + lh * 1.0, ay0 = bb.y0 - lh * 0.8, ay1 = bb.y1 + lh * 0.8;
      const extra = [];
      for (const r of CPDF.flattenOcrWords(res && res.data)) {
        const w = { ...r, x0: rx0 + (r.x0 - margin) / s, y0: ry0 + (r.y0 - margin) / s, x1: rx0 + (r.x1 - margin) / s, y1: ry0 + (r.y1 - margin) / s };
        const cx = (w.x0 + w.x1) / 2, cy = (w.y0 + w.y1) / 2;
        const h = w.y1 - w.y0;
        if (cx < ax0 || cx > ax1 || cy < ay0 || cy > ay1) continue; // beside the bubble: the drawing
        if (h < lh * 0.55 || h > lh * 1.8) continue; // not the size of this bubble's letters
        if (w.x1 <= w.x0 || w.y1 <= w.y0) continue;
        extra.push(w);
      }
      out = CPDF.mergePassWords(out, extra);
    }
  } finally {
    try { await ocrWorker.setParameters({ tessedit_pageseg_mode: (Tesseract.PSM && Tesseract.PSM.SPARSE_TEXT) || "11" }); } catch (e) { /* ignore */ }
  }
  return out;
}

// Second OCR pass for lettering the page-wide pass missed (see CPDF.findMissedLetteringLines). Each missed line is cut out
// of the page, enlarged to a comfortable letter height, and read in single-line mode. Words are returned in page pixels.
async function comicPdfRescueLettering(canvas, boxes, words, ocrWorker) {
  const kd = Math.min(1, COMIC_PDF_DETECT_LONG / Math.max(canvas.width, canvas.height));
  const small = comicPdfCanvas(canvas.width * kd, canvas.height * kd);
  const sctx = small.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(canvas, 0, 0, small.width, small.height);
  const img = sctx.getImageData(0, 0, small.width, small.height);
  const known = words.map((w) => ({ x0: w.x0 * kd, y0: w.y0 * kd, x1: w.x1 * kd, y1: w.y1 * kd }));
  const ref = CPDF.medianLetterHeight(words) * kd;
  const inPanel = (cx, cy) => boxes.some((b) => cx >= b.x0 - 6 && cx <= b.x1 + 6 && cy >= b.y0 - 6 && cy <= b.y1 + 6);
  const lines = CPDF.findMissedLetteringLines(img, known, ref)
    .map((l) => ({ x0: l.x0 / kd, y0: l.y0 / kd, x1: l.x1 / kd, y1: l.y1 / kd, glyph: !!l.glyph }))
    .filter((l) => inPanel((l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2))
    .slice(0, 40);
  // A single upright stroke standing right next to a read word is the word "I": no recogniser reads a lone stroke, so it is
  // added directly (mergeRescuedWords still refuses it when it sits on a word that is already there).
  const strokes = lines.filter((l) => l.glyph).map((l) => ({ text: "I", conf: 70, x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1 }));
  if (strokes.length) words = CPDF.mergeRescuedWords(words, strokes);
  lines.splice(0, lines.length, ...lines.filter((l) => !l.glyph));
  if (!lines.length) return words;
  try { await ocrWorker.setParameters({ tessedit_pageseg_mode: (Tesseract.PSM && Tesseract.PSM.SINGLE_LINE) || "7" }); } catch (e) { /* default mode is still usable */ }
  const extra = [];
  try {
    for (const l of lines) {
      const lh = Math.max(4, l.y1 - l.y0);
      const pad = Math.round(lh * 0.6);
      const cx0 = Math.max(0, Math.floor(l.x0 - pad)), cy0 = Math.max(0, Math.floor(l.y0 - pad));
      const cx1 = Math.min(canvas.width, Math.ceil(l.x1 + pad)), cy1 = Math.min(canvas.height, Math.ceil(l.y1 + pad));
      const s = Math.max(1, Math.min(6, 42 / lh)); // letters ~42px tall: what the recognizer reads best
      const margin = 30;
      const cw = Math.max(1, Math.round((cx1 - cx0) * s)), ch = Math.max(1, Math.round((cy1 - cy0) * s));
      const c = comicPdfCanvas(cw + margin * 2, ch + margin * 2);
      const cctx = c.getContext("2d");
      cctx.fillStyle = "#ffffff";
      cctx.fillRect(0, 0, c.width, c.height);
      cctx.imageSmoothingEnabled = true;
      cctx.imageSmoothingQuality = "high";
      cctx.drawImage(canvas, cx0, cy0, cx1 - cx0, cy1 - cy0, margin, margin, cw, ch);
      const res = await ocrWorker.recognize(ocrInput(c), {}, { text: false, blocks: true });
      for (const w of CPDF.flattenOcrWords(res && res.data)) {
        extra.push({ ...w, x0: cx0 + (w.x0 - margin) / s, y0: cy0 + (w.y0 - margin) / s, x1: cx0 + (w.x1 - margin) / s, y1: cy0 + (w.y1 - margin) / s });
      }
    }
  } finally {
    try { await ocrWorker.setParameters({ tessedit_pageseg_mode: (Tesseract.PSM && Tesseract.PSM.SPARSE_TEXT) || "11" }); } catch (e) { /* ignore */ }
  }
  return CPDF.mergeRescuedWords(words, extra.filter((w) => w.x1 > w.x0 && w.y1 > w.y0));
}

// Reads the PDF's own bookmarks as [{ title, page }] (1-based pages). Best-effort.
async function comicPdfOutline(pdf) {
  const out = [];
  try {
    const tree = await pdf.getOutline();
    for (const it of CPDF.flattenOutline(tree)) {
      try {
        let dest = it.dest;
        if (typeof dest === "string") dest = await pdf.getDestination(dest);
        if (!Array.isArray(dest) || !dest[0]) continue;
        const idx = typeof dest[0] === "object" ? await pdf.getPageIndex(dest[0]) : Number(dest[0]);
        if (Number.isFinite(idx)) out.push({ title: it.title, page: idx + 1, depth: it.depth });
      } catch (e) { /* skip this bookmark */ }
    }
  } catch (e) { /* no outline */ }
  // Only the top level makes chapters (sub-bookmarks are sections inside a chapter).
  const top = out.filter((o) => o.depth === 0);
  return top.length ? top : out;
}

// Reads a whole comic PDF into pages → panels (picture + positioned lettering). `source` may be a File/Blob or bytes.
async function extractComicPdf(source, onProgress, existing) {
  if (!pdfjsLib) throw new Error("ספריית קריאת ה-PDF לא נטענה (בדקו חיבור לאינטרנט ורעננו את הדף).");
  const buf = source instanceof Uint8Array ? Uint8Array.from(source).buffer : await source.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, ...pdfOptions }).promise;
  const numPages = pdf.numPages;
  let meta = {};
  try {
    const info = await pdf.getMetadata();
    if (info && info.info && info.info.Title) meta.title = String(info.info.Title).trim();
    if (info && info.info && info.info.Author) meta.author = String(info.info.Author).trim();
  } catch (e) { /* optional */ }
  const outline = await comicPdfOutline(pdf);

  let ocrWorker = null;
  const pages = [];
  const headings = [];
  let frontCoverImage = null;
  let backCoverImage = null;
  try {
    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      if (onProgress) onProgress(`קוראים את הקומיקס… עמוד ${pageNum.toLocaleString("he")} מתוך ${numPages.toLocaleString("he")}`, pageNum, numPages);
      const { page, viewport, canvas } = await comicPdfRenderPage(pdf, pageNum);
      const layout = comicPdfLayoutOf(canvas);
      // the OCR engine is only started when a page really needs it (a text-layer PDF never does)
      let res = await comicPdfPageWords(page, viewport, canvas, layout.boxes, ocrWorker);
      if (res.source === "none" && !ocrWorker && Tesseract) {
        if (onProgress) onProgress("מכינים את מנוע זיהוי הטקסט (פעם אחת)…", pageNum, numPages);
        ocrWorker = await createOcrWorker();
        try { await ocrWorker.setParameters({ tessedit_pageseg_mode: (Tesseract.PSM && Tesseract.PSM.SPARSE_TEXT) || "11", user_defined_dpi: "300", preserve_interword_spaces: "1" }); } catch (e) { /* defaults are fine */ }
        res = await comicPdfPageWords(page, viewport, canvas, layout.boxes, ocrWorker);
      }
      const ref = res.source === "ocr" ? CPDF.medianLetterHeight(res.words) : 0;
      let words = res.source === "ocr" ? CPDF.cleanOcrWords(res.words, ref) : res.words;
      if (res.source === "ocr") {
        // "words" that OCR read out of the drawing (hatching, hair, folds) are not lettering: they would open a translation of
        // nothing and stretch their bubble over the art. A real word has light paper around it.
        try {
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          words = CPDF.dropWordsOnArt(ctx.getImageData(0, 0, canvas.width, canvas.height), words);
        } catch (e) { /* keep the words when the pixels cannot be read */ }
      }
      // Small lettering (a thin-lettered classic comic) is stored too small to be read again later: when the letters measured on the page are
      // under ~15 px, the page is rendered once more, larger, and the stored panel pictures are cut from that
      let cropCanvas = canvas, cropK = 1, cropMax = COMIC_PDF_CROP_MAX_EDGE;
      if (res.source === "ocr" && ref > 0 && ref < 15) {
        try {
          const big = await comicPdfRenderPage(pdf, pageNum, Math.min(2600, Math.round(COMIC_PDF_RENDER_LONG * Math.min(2, 17 / ref))));
          if (big.canvas.width > canvas.width * 1.15) { cropCanvas = big.canvas; cropK = big.canvas.width / canvas.width; cropMax = 1100; }
        } catch (e) { /* the normal size stays */ }
      }
      const scaleBox = (b) => ({ x0: b.x0 * cropK, y0: b.y0 * cropK, x1: b.x1 * cropK, y1: b.y1 * cropK });
      const panels = layout.boxes.map((b, i) => {
        const inside = words.filter((w) => comicPdfPanelIndexOf(layout.boxes, w) === i).map((w) => ({ ...w, x0: w.x0 - b.x0, x1: w.x1 - b.x0, y0: w.y0 - b.y0, y1: w.y1 - b.y0 }));
        const bubbles = CPDF.filterBubbles(CPDF.groupWordsIntoBubbles(inside));
        return {
          image: comicPdfCropDataUrl(cropCanvas, scaleBox(b), cropMax),
          box: CPDF.boxToFractions(b, layout.W, layout.H),
          bubbles: CPDF.bubblesForStorage(bubbles, b.x1 - b.x0, b.y1 - b.y0),
          _bubbles: bubbles,
        };
      });
      // chapter-title page? ("Chapter 2: …" lettered on a page with few panels, or at the very top of the first panel)
      for (const p of panels.slice(0, 1)) {
        for (const b of (p._bubbles || []).slice(0, 2)) {
          const t = CPDF.chapterTitleFromText(b.text);
          if (t && pageNum > 1) { headings.push({ page: pageNum, title: t }); break; }
        }
      }
      panels.forEach((p) => delete p._bubbles);
      if (pageNum === 1) frontCoverImage = comicPdfCropDataUrl(canvas, { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height });
      if (pageNum === numPages && numPages > 1) backCoverImage = comicPdfCropDataUrl(canvas, { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height });
      pages.push({ pdfPage: pageNum, W: layout.W, H: layout.H, paper: layout.paper, panels });
      canvas.width = canvas.height = 1; // release the big bitmap right away
      await new Promise((r) => setTimeout(r, 0)); // let the UI breathe between pages
    }
  } finally {
    if (ocrWorker) { try { ocrWorker.terminate(); } catch (e) { /* ignore */ } }
  }
  return { pages, meta, outline, headings, frontCoverImage, backCoverImage, numPages };
}

// Cuts one page's panels back out of the original PDF using the layout saved at import time (no detection,
// no OCR): this is how pictures left out of a cloud backup (size limit) come back. Returns [dataUrl, …] by panel.
async function recutComicPdfPage(pdf, pdfPage, panels) {
  const { canvas } = await comicPdfRenderPage(pdf, pdfPage);
  try {
    return panels.map((p) => {
      const b = p.box;
      return comicPdfCropDataUrl(canvas, { x0: Math.round(b.x * canvas.width), y0: Math.round(b.y * canvas.height), x1: Math.round((b.x + b.w) * canvas.width), y1: Math.round((b.y + b.h) * canvas.height) });
    });
  } finally { canvas.width = canvas.height = 1; }
}

function applyPdfMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
function composePdfMatrix(base, applied) {
  // Composes "applied" onto "base" — standard PDF content-stream matrix
  // composition (applied happens first, in the coordinate space base was
  // already in).
  return [
    applied[0] * base[0] + applied[1] * base[2],
    applied[0] * base[1] + applied[1] * base[3],
    applied[2] * base[0] + applied[3] * base[2],
    applied[2] * base[1] + applied[3] * base[3],
    applied[4] * base[0] + applied[5] * base[2] + base[4],
    applied[4] * base[1] + applied[5] * base[3] + base[5],
  ];
}

// Walks a page's operator list tracking the current transform matrix (via
// save/restore/transform), and records the page-space bounding box of every
// image paint — WITHOUT touching pdf.js's raw image objects at all (those
// come in several pixel formats/color spaces that are fiddly and
// version-fragile to decode by hand). The actual pixels are cropped straight
// out of a normally-rendered page canvas instead — see
// extractPageEmbeddedImages below — so this only ever needs the geometry.
async function extractPageImageRegions(page) {
  const opList = await page.getOperatorList();
  const OPS = pdfjsLib.OPS;
  const regions = [];
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const fnArray = opList.fnArray;
  const argsArray = opList.argsArray;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (fn === OPS.save) {
      stack.push(ctm);
    } else if (fn === OPS.restore) {
      ctm = stack.length ? stack.pop() : ctm;
    } else if (fn === OPS.transform) {
      ctm = composePdfMatrix(ctm, argsArray[i]);
    } else if (fn === OPS.paintFormXObjectBegin) {
      // A Form XObject (a whole nested content stream, often used to wrap a
      // single embedded picture) carries its OWN placement matrix as its
      // args — separate from a plain `transform` op — and implicitly
      // save/restores the graphics state around its contents per the PDF
      // spec. Some books' image paints only ever occur inside a form
      // (rather than being painted directly), so skipping this made the
      // CTM wrong for every image inside one — its bounding box came out
      // huge, tiny, or off-page, and got silently dropped by the size
      // filter below. That's why image extraction could work perfectly for
      // one PDF and find nothing at all in another with a different
      // internal structure, even though both had real embedded images.
      stack.push(ctm);
      const formMatrix = argsArray[i] && argsArray[i][0];
      if (formMatrix) ctm = composePdfMatrix(ctm, formMatrix);
    } else if (fn === OPS.paintFormXObjectEnd) {
      ctm = stack.length ? stack.pop() : ctm;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintJpegXObject) {
      // An image XObject is always painted into the unit square [0,1]x[0,1]
      // under the current transform — mapping its four corners through the
      // CTM gives its true placement on the page.
      const corners = [applyPdfMatrix(ctm, 0, 0), applyPdfMatrix(ctm, 1, 0), applyPdfMatrix(ctm, 0, 1), applyPdfMatrix(ctm, 1, 1)];
      const xs = corners.map((c) => c[0]);
      const ys = corners.map((c) => c[1]);
      regions.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
    }
  }
  return regions;
}

// Finds this page's embedded illustrations and returns them as
// {y, dataUrl} — y in the SAME unscaled page-coordinate space as a text
// line's y (see extractPdfText), so the two can be interleaved by true
// vertical position. Tiny regions (icons, bullets, decorative rules,
// repeated background textures) are filtered out by a minimum absolute
// size plus a minimum share of the page's area, so only real illustrations
// come through. Only pages that actually contain image-paint operators pay
// the cost of a full-page render (most pages in a typical book are pure
// text and skip this entirely).
async function extractPageEmbeddedImages(page, rawViewport, content) {
  const regions = await extractPageImageRegions(page);
  if (!regions.length) return [];
  const pageArea = rawViewport.width * rawViewport.height;
  const kept = regions.filter((r) => {
    const w = Math.abs(r.x1 - r.x0);
    const h = Math.abs(r.y1 - r.y0);
    return w >= 40 && h >= 40 && w * h >= pageArea * 0.03;
  });
  if (!kept.length) return [];
  // A SCANNED page: one picture that covers (nearly) the whole page, with the book's text in an (OCR) text layer on
  // top. That picture is the paper, not an illustration - it is never stored as a figure. The text comes from the text
  // layer; only the real figures drawn on the page (diagrams, photos, charts) are cut out of the scan.
  const isFullPage = (r) => Math.abs(r.x1 - r.x0) * Math.abs(r.y1 - r.y0) >= pageArea * 0.55;
  const textChars = content && content.items ? content.items.reduce((n, it) => n + (it.str ? it.str.trim().length : 0), 0) : 0;
  const scannedWithText = textChars >= 20 && kept.some(isFullPage);
  const images = [];
  let rest = kept;
  if (scannedWithText) {
    rest = kept.filter((r) => !isFullPage(r));
    try {
      const figs = await extractScannedPageFigures(page, content);
      figs.forEach((f) => images.push(f));
    } catch (e) {
      // best-effort: the page's text still comes through
    }
  }
  if (!rest.length) return images;

  const scale = 1.6; // resolution to crop from - plenty for on-screen display
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(1, 1);
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport }).promise;

  const seen = new Set(); // de-dupes the same object painted more than once at ~the same spot
  rest.forEach((r) => {
    const p1 = viewport.convertToViewportPoint(r.x0, r.y0);
    const p2 = viewport.convertToViewportPoint(r.x1, r.y1);
    const sx = Math.max(0, Math.min(p1[0], p2[0]));
    const sy = Math.max(0, Math.min(p1[1], p2[1]));
    const sw = Math.min(canvas.width - sx, Math.abs(p2[0] - p1[0]));
    const sh = Math.min(canvas.height - sy, Math.abs(p2[1] - p1[1]));
    if (sw < 10 || sh < 10) return;
    const dedupeKey = `${Math.round(sx / 8)}:${Math.round(sy / 8)}:${Math.round(sw / 8)}:${Math.round(sh / 8)}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const maxW = 650; // cap stored size - these get embedded as data URLs and gzip-compressed into every cloud backup
    const outW = Math.min(maxW, Math.round(sw));
    const outH = Math.max(1, Math.round(sh * (outW / sw)));
    const out = createCanvas(1, 1);
    out.width = outW;
    out.height = outH;
    out.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, outW, outH);
    images.push({ y: (r.y0 + r.y1) / 2, dataUrl: out.toDataURL("image/jpeg", 0.6) });
  });
  return images;
}

// True when a group of text-layer items reads like running prose (a long line with several ordinary words) - a figure's
// short labels never do. Used so a wrongly-grown figure box can never swallow body text.
function pdfItemsLookLikeProse(items) {
  const ALPHA = (t) => t.trim().split(/\s+/).filter((w) => /^[A-Za-z][a-z']{2,}[.,;:]?$|^(a|A|I)$/.test(w));
  const STOPS = (t) => (t.match(/\b(the|of|and|is|to|in|a|are|that|which|for|with|as|by|be|can)\b/gi) || []).length;
  // one text-layer item (a printed line) that reads like a sentence
  if (items.some((it) => ALPHA(it.str).length >= 6 && STOPS(it.str) >= 2)) return true;
  // or a row of several items that together read like a long sentence
  const lines = [];
  items.slice().sort((a, b) => b.transform[5] - a.transform[5]).forEach((it) => {
    const y = it.transform[5];
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - y) <= 3) last.text += " " + it.str;
    else lines.push({ y, text: it.str });
  });
  return lines.some((l) => ALPHA(l.text).length >= 9 && STOPS(l.text) >= 3);
}

// Finds the figures drawn on a SCANNED page (the whole page is one picture, the text sits in a text layer): renders the
// page, paints the text-layer words white (they are text, not figure), and what ink is left - grouped into blobs - are the
// figures. Each figure is cut out as its own picture, and its rectangle is returned (page coordinates) so the labels that
// the text layer holds for the inside of the figure are not repeated as stray text lines.
async function extractScannedPageFigures(page, content) {
  const S = 2;
  const viewport = page.getViewport({ scale: S });
  const W = Math.round(viewport.width);
  const H = Math.round(viewport.height);
  const canvas = createCanvas(1, 1);
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  await page.render({ canvasContext: ctx, viewport }).promise;
  const px = ctx.getImageData(0, 0, W, H).data;
  // dark, un-coloured pixels = ink (a coloured watermark / highlight is not part of a figure)
  const ink = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < ink.length; i++, p += 4) {
    const mx = Math.max(px[p], px[p + 1], px[p + 2]);
    const mn = Math.min(px[p], px[p + 1], px[p + 2]);
    if (mx < 175 && mx - mn < 60) ink[i] = 1;
  }
  const items = (content && content.items ? content.items : []).filter((it) => it.str && it.str.trim() && it.width > 0);
  // paint the words of the text layer (not scribbles read from a drawing) out of the mask, and remember where
  const erased = new Uint8Array(W * H);
  const labelBoxes = []; // short labels (candidates for the inside of a figure), in px
  const captionBoxes = []; // "Figure 1.2 ..." / "Table 1.1 ..." lines, in px
  items.forEach((it) => {
    const s = it.str.trim();
    const alnum = (s.match(/[A-Za-z0-9]/g) || []).length;
    if (!alnum || alnum < s.length * 0.5) return;
    const h = Math.abs(it.height) || Math.abs(it.transform[3]) || 0;
    if (!(h > 0)) return;
    const textLike = s.length >= 25 || s.split(/\s+/).length >= 4; // a line of running text: its glyphs may sit a little off the layer's box
    const a = viewport.convertToViewportPoint(it.transform[4], it.transform[5] + h * (textLike ? 1.7 : 1.25));
    const b = viewport.convertToViewportPoint(it.transform[4] + it.width, it.transform[5] - h * (textLike ? 1.0 : 0.55));
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - 10));
    const x1 = Math.min(W, Math.ceil(Math.max(a[0], b[0]) + 6));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1])));
    const y1 = Math.min(H, Math.ceil(Math.max(a[1], b[1])));
    for (let y = y0; y < y1; y++) {
      ink.fill(0, y * W + x0, y * W + x1);
      erased.fill(1, y * W + x0, y * W + x1);
    }
    if (/^(figure|fig\.)\s*\d/i.test(s)) captionBoxes.push({ x0, y0, x1, y1 });
    const nWords = s.split(/\s+/).length;
    const nStops = (s.match(/\b(the|of|and|is|to|in|a|are|that|which|for|with|as|by|be|can)\b/gi) || []).length;
    const inMargin = y1 < H * 0.07 || y0 > H * 0.93; // running header / footer / watermark band
    if (!inMargin && s.length <= 42 && nWords <= 7 && !(nWords >= 5 && nStops >= 2) && !/^(figure|fig\.|table)\s*\d/i.test(s) && !/www\.|https?:|\.com\b/i.test(s)) labelBoxes.push({ x0, y0, x1, y1 });
  });
  // blobs: ink counted per 6px cell, cells grown by 4 cells (about 12pt) so the parts of one drawing join up
  const cs = 6;
  const cw = Math.ceil(W / cs);
  const ch = Math.ceil(H / cs);
  const cnt = new Uint16Array(cw * ch);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const cr = Math.floor(y / cs) * cw;
    for (let x = 0; x < W; x++) if (ink[row + x]) cnt[cr + Math.floor(x / cs)]++;
  }
  const on = new Uint8Array(cw * ch);
  for (let i = 0; i < on.length; i++) on[i] = cnt[i] >= 4 ? 1 : 0;
  const R = 4;
  const tmp = new Uint8Array(cw * ch);
  const dil = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (!on[y * cw + x]) continue;
    for (let k = Math.max(0, x - R); k <= Math.min(cw - 1, x + R); k++) tmp[y * cw + k] = 1;
  }
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (!tmp[y * cw + x]) continue;
    for (let k = Math.max(0, y - R); k <= Math.min(ch - 1, y + R); k++) dil[k * cw + x] = 1;
  }
  const label = new Int32Array(cw * ch);
  const blobs = [];
  for (let start = 0; start < dil.length; start++) {
    if (!dil[start] || label[start]) continue;
    const id = blobs.length + 1;
    const bl = { minx: 1e9, miny: 1e9, maxx: -1, maxy: -1, ink: 0 };
    const stack = [start];
    label[start] = id;
    while (stack.length) {
      const c = stack.pop();
      const cx = c % cw;
      const cy = (c - cx) / cw;
      if (on[c]) {
        bl.minx = Math.min(bl.minx, cx); bl.maxx = Math.max(bl.maxx, cx);
        bl.miny = Math.min(bl.miny, cy); bl.maxy = Math.max(bl.maxy, cy);
        bl.ink += cnt[c];
      }
      if (cx > 0 && dil[c - 1] && !label[c - 1]) { label[c - 1] = id; stack.push(c - 1); }
      if (cx < cw - 1 && dil[c + 1] && !label[c + 1]) { label[c + 1] = id; stack.push(c + 1); }
      if (cy > 0 && dil[c - cw] && !label[c - cw]) { label[c - cw] = id; stack.push(c - cw); }
      if (cy < ch - 1 && dil[c + cw] && !label[c + cw]) { label[c + cw] = id; stack.push(c + cw); }
    }
    blobs.push(bl);
  }
  // keep only real figures: big enough, enough ink (not a rule or a speck), and never a box that contains running prose
  let rects = blobs
    .filter((b) => b.maxx >= 0)
    .map((b) => ({ x0: Math.max(0, b.minx * cs - 8), x1: Math.min(W, (b.maxx + 1) * cs + 8), y0: Math.max(0, b.miny * cs - 8), y1: Math.min(H, (b.maxy + 1) * cs + 8), ink: b.ink }))
    .filter((r) => (r.x1 - r.x0) / S >= 40 && (r.y1 - r.y0) / S >= 28 && r.ink >= 400)
    .filter((r) => !((r.x1 - r.x0) > 6 * (r.y1 - r.y0) && (r.y1 - r.y0) / S < 50)); // a rule with a speck on it
  // a figure keeps its own labels: the short text-layer labels sitting at its edge belong inside the picture
  // (growth is limited, so a chain of short text lines can never drag a figure out over the page)
  const M = 16;
  const LIMX = 260;
  const LIMY = 80;
  rects.forEach((r) => {
    const base = { x0: r.x0, x1: r.x1, y0: r.y0, y1: r.y1 };
    for (let pass = 0; pass < 3; pass++) {
      let grew = false;
      labelBoxes.forEach((lb) => {
        if (lb.x0 < r.x1 + M && lb.x1 > r.x0 - M && lb.y0 < r.y1 + M && lb.y1 > r.y0 - M && (lb.x0 < r.x0 || lb.x1 > r.x1 || lb.y0 < r.y0 || lb.y1 > r.y1)) {
          const nx0 = Math.max(base.x0 - LIMX, 0, Math.min(r.x0, lb.x0 - 4));
          const nx1 = Math.min(base.x1 + LIMX, W, Math.max(r.x1, lb.x1 + 4));
          const ny0 = Math.max(base.y0 - LIMY, 0, Math.min(r.y0, lb.y0 - 2));
          const ny1 = Math.min(base.y1 + LIMY, H, Math.max(r.y1, lb.y1 + 2));
          if (nx0 !== r.x0 || nx1 !== r.x1 || ny0 !== r.y0 || ny1 !== r.y1) grew = true;
          r.x0 = nx0; r.x1 = nx1; r.y0 = ny0; r.y1 = ny1;
        }
      });
      if (!grew) break;
    }
  });
  // the caption under a figure stays TEXT: the picture ends just above it; page margins (running header / footer) are never part of a figure
  rects.forEach((r) => {
    captionBoxes.forEach((cb) => {
      if (cb.x0 < r.x1 && cb.x1 > r.x0 && cb.y0 > r.y0 + 20 && cb.y0 > r.y1 - 70 && cb.y0 < r.y1 + 30) r.y1 = Math.min(r.y1, cb.y0 - 1);
    });
  });
  rects.forEach((r) => {
    r.y0 = Math.max(r.y0, Math.floor(H * 0.055));
    r.y1 = Math.min(r.y1, Math.ceil(H * 0.955));
  });
  rects = rects.filter((r) => (r.x1 - r.x0) / S >= 40 && (r.y1 - r.y0) / S >= 28);
  // merge boxes that overlap
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) {
          rects[i] = { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1), ink: a.ink + b.ink };
          rects.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  const figures = [];
  rects.sort((a, b) => a.y0 - b.y0);
  rects.forEach((r) => {
    const q1 = viewport.convertToPdfPoint(r.x0, r.y1); // bottom-left in page coordinates
    const q2 = viewport.convertToPdfPoint(r.x1, r.y0); // top-right
    const rect = { x0: Math.min(q1[0], q2[0]), x1: Math.max(q1[0], q2[0]), y0: Math.min(q1[1], q2[1]), y1: Math.max(q1[1], q2[1]) };
    const inside = items.filter((it) => {
      const cxp = it.transform[4] + it.width / 2;
      const cyp = it.transform[5] + (Math.abs(it.height) || 0) / 2;
      return cxp >= rect.x0 - 2 && cxp <= rect.x1 + 2 && cyp >= rect.y0 - 2 && cyp <= rect.y1 + 2;
    });
    if (pdfItemsLookLikeProse(inside)) return;
    // a box that is mostly text-layer words is a block of text whose edges the mask missed, not a figure
    let covered = 0;
    for (let y = Math.floor(r.y0); y < Math.ceil(r.y1); y++) {
      for (let x = Math.floor(r.x0); x < Math.ceil(r.x1); x++) covered += erased[y * W + x];
    }
    if (covered > 0.45 * (r.x1 - r.x0) * (r.y1 - r.y0)) return;
    const sw = r.x1 - r.x0;
    const sh = r.y1 - r.y0;
    const outW = Math.min(760, Math.round(sw));
    const outH = Math.max(1, Math.round(sh * (outW / sw)));
    const out = createCanvas(1, 1);
    out.width = outW;
    out.height = outH;
    const octx = out.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, outW, outH);
    octx.drawImage(canvas, r.x0, r.y0, sw, sh, 0, 0, outW, outH);
    figures.push({ y: (rect.y0 + rect.y1) / 2, dataUrl: out.toDataURL("image/jpeg", 0.72), rect });
  });
  return figures;
}


// The body-text font size, taken as the median size among reasonably long
// lines (short lines are more likely to be headings/captions, which would
// skew the median if included).
  return { extractPdfText, extractComicPdf, recutComicPdfPage, extractPageEmbeddedImages, renderPdfPageToImage };
}
