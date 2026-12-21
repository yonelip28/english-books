// Comic-PDF import — the pure part (no DOM, no pdf.js, no Tesseract; everything injected).
//
// A comic PDF is usually a *scan*: every page is one big picture, with no text layer and no
// panel information. To rebuild such a page inside the app we need three things:
//
//   1. the page LAYOUT   — where each panel sits (detectPanels: an X-Y cut on a "not paper" mask,
//                          so a bubble or caption that sticks out of its frame is part of the panel
//                          and is never sliced in half);
//   2. the LETTERING     — the words inside the panels, with their positions (OCR, or the PDF's own
//                          text layer when it has one), grouped into speech bubbles / caption boxes;
//   3. the BOOK STRUCTURE — title and chapters (the PDF's own outline when it has one, otherwise
//                          chapter-title pages recognised from their text).
//
// This file holds the maths for all three so it can be unit-tested in Node (tests/comicPdf.test.mjs).
// The browser-side glue (rendering pages, running OCR, saving) lives in app.jsx (importComicPdfStory).

export const COMIC_PDF_VERSION = "pdf1"; // value of comic.v for an imported comic (the AI pipeline's comics use a different one)

// ───────────────────────────── paper & ink ─────────────────────────────

/**
 * Colour of the paper around / between the panels: the most common LIGHT, nearly colourless colour
 * on the page (gutters and margins are the biggest such area; a flat light-yellow or light-blue
 * panel background is more saturated than paper, so it does not compete).
 * `clear` is false when there is hardly any such colour (a full-bleed cover or splash page):
 * such a page has no gutters to cut along and is kept as ONE panel.
 */
export function estimatePaper(img) {
  const { width: W, height: H, data } = img;
  const bins = new Map();
  const step = W * H > 600000 ? 2 : 1; // sample every other pixel on big images
  let sampled = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      sampled++;
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mn < 170 || mx - mn > 62) continue;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let e = bins.get(key);
      if (!e) { e = { n: 0, r: 0, g: 0, b: 0 }; bins.set(key, e); }
      e.n++; e.r += r; e.g += g; e.b += b;
    }
  }
  let best = null;
  bins.forEach((e) => { if (!best || e.n > best.n) best = e; });
  if (!best || !sampled) return { r: 255, g: 255, b: 255, clear: false, share: 0 };
  // Neighbouring bins belong to the same paper (scans drift in tone): average everything close to the winner.
  const cr = best.r / best.n, cg = best.g / best.n, cb = best.b / best.n;
  let n = 0, sr = 0, sg = 0, sb = 0;
  bins.forEach((e) => {
    const mr = e.r / e.n, mg = e.g / e.n, mb = e.b / e.n;
    if (Math.max(Math.abs(mr - cr), Math.abs(mg - cg), Math.abs(mb - cb)) <= 24) { n += e.n; sr += e.r; sg += e.g; sb += e.b; }
  });
  const share = n / sampled;
  return { r: Math.round(sr / n), g: Math.round(sg / n), b: Math.round(sb / n), clear: share >= 0.07, share };
}

/** 1 = ink (anything that is not paper), after throwing away isolated specks and scan dust. */
export function buildInkMask(img, paper, threshold = 46) {
  const { width: W, height: H, data } = img;
  const raw = new Uint8Array(W * H);
  for (let p = 0, i = 0; p < raw.length; p++, i += 4) {
    const d = Math.max(Math.abs(data[i] - paper.r), Math.abs(data[i + 1] - paper.g), Math.abs(data[i + 2] - paper.b));
    raw[p] = d > threshold ? 1 : 0;
  }
  // Despeckle: an ink pixel needs at least two ink neighbours (3×3) to stay.
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!raw[p]) continue;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          n += raw[yy * W + xx];
        }
      }
      if (n >= 2) out[p] = 1;
    }
  }
  return out;
}

// ───────────────────────────── panel detection ─────────────────────────────

/**
 * Finds the panels of one comic page.
 *
 * `img` is { width, height, data } (RGBA, e.g. from canvas.getImageData) — a downscaled copy of the
 * page is enough (about 1000px on the long side).
 *
 * Method: an X-Y cut. The page is split along horizontal / vertical bands of pure paper (the
 * gutters), recursively, until a region can no longer be split; each remaining region's tight
 * ink bounding box is a panel. Two properties matter for "nothing may be cut off":
 *   • the box is the bounding box of ALL ink in the region, so a speech bubble or a drawing that
 *     overlaps the frame stays inside its panel;
 *   • a region that cannot be split along paper (two panels joined by a bubble, no gutters at all)
 *     is kept whole rather than sliced through the artwork.
 * Boxes come back in reading order (rows top→bottom, panels left→right; reversed with
 * direction:"rtl").
 */
export function detectPanels(img, opts = {}) {
  const o = { inkThreshold: 46, emptyFrac: 0.006, minGapFrac: 0.0028, minPanelAreaFrac: 0.004, edgeFrac: 0.016, tolerantEmptyFrac: 0.045, tolerantMinAreaFrac: 0.08, tolerantMinSegFrac: 0.06, direction: "ltr", ...opts };
  const { width: W, height: H } = img;
  const paper = estimatePaper(img);
  const whole = { x0: 0, y0: 0, x1: W, y1: H };
  const base = { width: W, height: H, paper: { r: paper.r, g: paper.g, b: paper.b }, paperClear: paper.clear, dropped: [], inkCoverage: 1 };
  if (!paper.clear) return { ...base, boxes: [whole], fullBleed: true };

  const ink = buildInkMask(img, paper, o.inkThreshold);
  const minGapY = Math.max(2, Math.round(H * o.minGapFrac));
  const minGapX = Math.max(2, Math.round(W * o.minGapFrac));
  const out = [];

  // tight bounding box of the ink inside a region (null when empty)
  const tight = (x0, y0, x1, y1) => {
    let minX = x1, maxX = x0 - 1, minY = y1, maxY = y0 - 1;
    for (let y = y0; y < y1; y++) {
      const row = y * W;
      for (let x = x0; x < x1; x++) {
        if (ink[row + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return maxX < minX ? null : { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 };
  };

  // profile along one axis → the cut positions (centres of the empty runs that are strictly inside)
  const cuts = (x0, y0, x1, y1, axis, tolerant) => {
    const len = axis === "y" ? y1 - y0 : x1 - x0;
    const cross = axis === "y" ? x1 - x0 : y1 - y0;
    const limit = Math.max(1, Math.floor(cross * (tolerant ? o.tolerantEmptyFrac : o.emptyFrac)));
    const minGap = tolerant ? Math.max(3, axis === "y" ? minGapY : minGapX) : axis === "y" ? minGapY : minGapX;
    const counts = new Int32Array(len);
    // Scans often carry a dark strip or shadow along the very edge of the paper. It must not keep two
    // panels "connected", so the outer edge band is ignored when looking for gutters (the bounding
    // boxes below still include it, so nothing real is ever cut).
    const ex = Math.round(W * o.edgeFrac), ey = Math.round(H * o.edgeFrac);
    for (let y = y0; y < y1; y++) {
      if (axis === "x" && (y < ey || y >= H - ey)) continue;
      const row = y * W;
      for (let x = x0; x < x1; x++) {
        if (axis === "y" && (x < ex || x >= W - ex)) continue;
        if (ink[row + x]) counts[axis === "y" ? y - y0 : x - x0]++;
      }
    }
    const result = [];
    let i = 0;
    while (i < len) {
      if (counts[i] > limit) { i++; continue; }
      let j = i;
      while (j < len && counts[j] <= limit) j++;
      if (i > 0 && j < len && j - i >= minGap) result.push({ from: i, to: j }); // interior gutter only
      i = j;
    }
    if (!tolerant) return result;
    // A tolerant gutter may only separate two real panels. A sliver on one side is a bubble or a drawing
    // poking out of its frame — cutting there would slice it off — so such a gutter is not a cut at all.
    const minSeg = Math.round((axis === "y" ? H : W) * o.tolerantMinSegFrac);
    for (let changed = true; changed && result.length;) {
      changed = false;
      for (let k = 0; k < result.length; k++) {
        const before = result[k].from - (k ? result[k - 1].to : 0);
        const after = (k + 1 < result.length ? result[k + 1].from : len) - result[k].to;
        if (before < minSeg || after < minSeg) { result.splice(k, 1); changed = true; break; }
      }
    }
    return result;
  };

  const bigArea = W * H * o.tolerantMinAreaFrac;
  const rec = (x0, y0, x1, y1, depth) => {
    const bb = tight(x0, y0, x1, y1);
    if (!bb) return;
    if (depth > 24) { out.push(bb); return; }
    ({ x0, y0, x1, y1 } = bb);
    // Pass 1: gutters of pure paper. Pass 2 (only for a big leftover region): gutters that something
    // thin crosses — a bubble tail, a stray line. The crossing ink is then given to BOTH neighbours
    // (their ranges overlap by the whole gutter), so it is never cut.
    for (const tolerant of [false, true]) {
      if (tolerant && (x1 - x0) * (y1 - y0) < bigArea) break;
      const over = tolerant ? 1 : 0;
      const gy = cuts(x0, y0, x1, y1, "y", tolerant);
      if (gy.length) {
        let start = y0;
        for (const g of gy) { rec(x0, start, x1, y0 + g.from + over * (g.to - g.from), depth + 1); start = y0 + g.to - over * (g.to - g.from); }
        rec(x0, start, x1, y1, depth + 1);
        return;
      }
      const gx = cuts(x0, y0, x1, y1, "x", tolerant);
      if (gx.length) {
        const cols = [];
        let start = x0;
        for (const g of gx) { cols.push([start, x0 + g.from + over * (g.to - g.from)]); start = x0 + g.to - over * (g.to - g.from); }
        cols.push([start, x1]);
        if (o.direction === "rtl") cols.reverse();
        for (const [a, b] of cols) rec(a, y0, b, y1, depth + 1);
        return;
      }
    }
    out.push(bb);
  };
  rec(0, 0, W, H, 0);

  // page furniture (page numbers, dust, a stray mark) is dropped; real panels are never that small
  const minArea = W * H * o.minPanelAreaFrac;
  const boxes = [];
  for (const b of out) {
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    // a thin strip hugging the page edge is a page number / running footer, not a panel
    const strip = (bh < H * 0.04 && (b.y1 > H * 0.9 || b.y0 < H * 0.1)) || (bw < W * 0.04 && (b.x1 > W * 0.9 || b.x0 < W * 0.1));
    if (bw * bh >= minArea && !strip) boxes.push(b);
    else base.dropped.push(b);
  }
  if (!boxes.length) return { ...base, boxes: [whole], fullBleed: true };
  // Anything small that sits right next to a panel (a bubble tip, a caption corner that came loose) belongs to
  // that panel: it is merged in rather than dropped, so no ink is ever lost. Page numbers sit far from panels.
  const near = Math.max(minGapX, minGapY) * 3;
  base.dropped = base.dropped.filter((d) => {
    const host = boxes.find((b) => d.x0 < b.x1 + near && d.x1 > b.x0 - near && d.y0 < b.y1 + near && d.y1 > b.y0 - near);
    if (!host) return true;
    host.x0 = Math.min(host.x0, d.x0); host.y0 = Math.min(host.y0, d.y0); host.x1 = Math.max(host.x1, d.x1); host.y1 = Math.max(host.y1, d.y1);
    return false;
  });

  // How much of the ink ended up inside a kept panel (a safety figure for tests / diagnostics).
  let inkAll = 0, inkIn = 0;
  const inside = new Uint8Array(W * H);
  for (const b of boxes) for (let y = b.y0; y < b.y1; y++) inside.fill(1, y * W + b.x0, y * W + b.x1);
  for (let p = 0; p < ink.length; p++) if (ink[p]) { inkAll++; if (inside[p]) inkIn++; }
  base.inkCoverage = inkAll ? inkIn / inkAll : 1;
  return { ...base, boxes, fullBleed: false };
}

/**
 * Grows a box a little (so the crop keeps its outline antialiasing) without crossing into a
 * neighbouring box or leaving the page. `pad` is in the same pixels as the boxes.
 */
export function padBoxes(boxes, W, H, pad) {
  return boxes.map((b, i) => {
    let { x0, y0, x1, y1 } = b;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(W, x1 + pad); y1 = Math.min(H, y1 + pad);
    for (let j = 0; j < boxes.length; j++) {
      if (j === i) continue;
      const n = boxes[j];
      const overlapY = Math.min(y1, n.y1) - Math.max(y0, n.y0) > 0;
      const overlapX = Math.min(x1, n.x1) - Math.max(x0, n.x0) > 0;
      if (overlapY) { // neighbour to the left / right: stop half way through the gutter
        if (n.x1 <= b.x0) x0 = Math.max(x0, Math.ceil((n.x1 + b.x0) / 2));
        if (n.x0 >= b.x1) x1 = Math.min(x1, Math.floor((b.x1 + n.x0) / 2));
      }
      if (overlapX) {
        if (n.y1 <= b.y0) y0 = Math.max(y0, Math.ceil((n.y1 + b.y0) / 2));
        if (n.y0 >= b.y1) y1 = Math.min(y1, Math.floor((b.y1 + n.y0) / 2));
      }
    }
    return { x0, y0, x1, y1 };
  });
}

/** Box → fractions of the page (what the reader positions panels with). */
export function boxToFractions(b, W, H) {
  return { x: b.x0 / W, y: b.y0 / H, w: (b.x1 - b.x0) / W, h: (b.y1 - b.y0) / H };
}

// ───────────────────────────── lettering ─────────────────────────────

/** Tesseract.js returns words in `data.words` (v4/v5) or nested in `data.blocks` (v5.1+ / v6). */
export function flattenOcrWords(data) {
  if (!data) return [];
  let raw = Array.isArray(data.words) && data.words.length ? data.words : null;
  if (!raw && Array.isArray(data.blocks)) {
    raw = [];
    for (const bl of data.blocks) for (const pa of bl.paragraphs || []) for (const ln of pa.lines || []) for (const w of ln.words || []) raw.push(w);
  }
  return (raw || [])
    .map((w) => ({ text: String(w.text || "").trim(), conf: Number(w.confidence != null ? w.confidence : w.conf), x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }))
    .filter((w) => w.text && Number.isFinite(w.x0) && w.x1 > w.x0 && w.y1 > w.y0);
}

const WORDISH = /[A-Za-z]/;
const SMALL_OK = /^(?:[AaIi]|[Oo]h?|[Hh]a|[Ee]h|[Uu]h|[Mm]m)$/;

// A capital "I" standing alone is read by OCR as an upright stroke ("|", "l", "1", "i", "[", "]") or dropped altogether.
export const LONE_I_GLYPH = /^[|\u00A6\]\[Il1i]$/;

const medianHeightOf = (words) => {
  const hs = words.filter((w) => (String(w.text).match(/[A-Za-z]/g) || []).length >= 3).map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 0;
};

/** Is this single upright stroke the word "I"? It must be letter-sized, narrow, and stand in a line right next to a real word. */
function isLoneI(w, words, L) {
  const h = w.y1 - w.y0;
  const wd = w.x1 - w.x0;
  if (!(L > 0) || h < L * 0.6 || h > L * 1.8 || wd > h * 0.75) return false;
  const cy = (w.y0 + w.y1) / 2;
  return words.some((o) => {
    if (o === w || !/[A-Za-z]{2,}/.test(String(o.text))) return false;
    if (Math.abs((o.y0 + o.y1) / 2 - cy) > Math.max(L * 0.6, (o.y1 - o.y0) * 0.5)) return false;
    const gap = o.x0 >= w.x1 ? o.x0 - w.x1 : w.x0 >= o.x1 ? w.x0 - o.x1 : 0;
    return gap <= L * 2.2;
  });
}

/**
 * Keeps what is really lettering and drops what OCR "reads" out of the drawing (hatching, hair,
 * frame lines). Works on pixel boxes; `ref` is the typical letter height of the book (median of the
 * confident words) when known.
 */
export function cleanOcrWords(words, ref) {
  // Every printed word must be tappable, so this is deliberately lenient: confidence is NOT a reason to
  // drop a word (a misread word still opens a translation sheet the reader can correct by eye). Only tokens
  // that cannot be a word at all (no letter and no digit, e.g. a stray frame line "|||") are removed.
  const L = ref > 0 ? ref : medianHeightOf(words);
  const keep = [];
  for (const w of words) {
    // the word "I" is a single upright stroke: "BUT | THOUGHT" → "BUT I THOUGHT" (only when it really stands between/next to words)
    if (w.text.length === 1 && w.text !== "I" && LONE_I_GLYPH.test(w.text) && isLoneI(w, words, L)) { keep.push({ ...w, text: "I" }); continue; }
    const t = w.text.replace(/^[^A-Za-z0-9'"“‘(\[¿¡!?.\-–]+|[^A-Za-z0-9'"”’)\].,;:!?…\-–]+$/g, "");
    if (!t) continue;
    if (!/[A-Za-z0-9]/.test(t)) { if (/^[!?.…]{1,4}$/.test(t) && w.conf >= 50) keep.push({ ...w, text: t }); continue; }
    if (w.x1 - w.x0 < 2 || w.y1 - w.y0 < 3) continue;
    keep.push({ ...w, text: t });
  }
  return keep;
}

export function medianLetterHeight(words) {
  const hs = words.filter((w) => w.conf >= 75 && w.text.length >= 3).map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 0;
}

/**
 * Groups loose words into lettering blocks — speech bubbles and caption boxes: words on the same
 * line first, then lines that sit right under each other and overlap horizontally.
 * Returns [{ text, words:[{t,x0,y0,x1,y1}], bbox:{x0,y0,x1,y1}, lines }] in reading order.
 */
export function groupWordsIntoBubbles(words) {
  if (!words.length) return [];
  const ws = words.map((w) => ({ t: w.text, x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 })).sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0);
  // 1. lines: words on the same row whose gap is a space, not the margin between two bubbles
  const lines = [];
  for (const w of ws) {
    const cy = (w.y0 + w.y1) / 2, h = w.y1 - w.y0;
    let line = null;
    for (const l of lines) {
      const ly = (l.y0 + l.y1) / 2, lh = l.y1 - l.y0;
      const sameRow = Math.abs(cy - ly) <= Math.min(h, lh) * 0.5;
      const unit = Math.max(h, lh);
      const near = w.x0 - l.x1 <= unit * 1.0 && l.x0 - w.x1 <= unit * 1.0; // a space is ~0.3-0.6 of a letter's height; two bubbles are further apart
      if (sameRow && near) { line = l; break; }
    }
    if (!line) { line = { words: [], x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }; lines.push(line); }
    line.words.push(w);
    line.x0 = Math.min(line.x0, w.x0); line.y0 = Math.min(line.y0, w.y0); line.x1 = Math.max(line.x1, w.x1); line.y1 = Math.max(line.y1, w.y1);
  }
  lines.forEach((l) => l.words.sort((a, b) => a.x0 - b.x0));
  // 2. blocks (union-find over lines). Two lines belong together only when they are a normal line spacing apart, equally tall, overlap a
  //    lot AND are aligned (left edges, centres or right edges): lines of two separate bubbles or caption boxes that merely sit under each
  //    other are not lumped into one block.
  const parent = lines.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      const ha = a.y1 - a.y0, hb = b.y1 - b.y0, h = Math.max(ha, hb);
      const gap = Math.max(b.y0 - a.y1, a.y0 - b.y1);
      const wa = a.x1 - a.x0, wb = b.x1 - b.x0;
      const overlapX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
      const minW = Math.min(wa, wb);
      const similar = Math.min(ha, hb) / h > 0.7;
      const aligned = Math.abs(a.x0 - b.x0) <= h * 1.2 || Math.abs(a.x1 - b.x1) <= h * 1.2 || Math.abs((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) <= Math.max(wa, wb) * 0.25 + h * 0.5;
      if (gap <= h * 0.7 && similar && overlapX >= minW * 0.5 && aligned) parent[find(j)] = find(i);
    }
  }
  const groups = new Map();
  lines.forEach((l, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(l); });
  const bubbles = [];
  groups.forEach((ls) => {
    ls.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const all = ls.flatMap((l) => l.words);
    bubbles.push({
      text: ls.map((l) => l.words.map((w) => w.t).join(" ")).join(" ").replace(/\s+/g, " ").trim(),
      words: all,
      lines: ls.length,
      bbox: { x0: Math.min(...all.map((w) => w.x0)), y0: Math.min(...all.map((w) => w.y0)), x1: Math.max(...all.map((w) => w.x1)), y1: Math.max(...all.map((w) => w.y1)) },
    });
  });
  // reading order: top→bottom, then left→right (bubbles whose tops are within half a line count as one row)
  const rowH = Math.max(1, Math.min(...bubbles.map((b) => (b.bbox.y1 - b.bbox.y0) / b.lines)));
  bubbles.sort((a, b) => (Math.abs(a.bbox.y0 - b.bbox.y0) < rowH * 0.6 ? a.bbox.x0 - b.bbox.x0 : a.bbox.y0 - b.bbox.y0));
  return bubbles;
}

/** Drops bubbles that are almost certainly not lettering (a single stray token, or very low confidence overall). */
export function filterBubbles(bubbles) {
  return bubbles.filter((b) => /[A-Za-z0-9]/.test(b.text) || /^[!?]{1,3}$/.test(b.text));
}

/**
 * Words from a PDF text layer (pdf.js getTextContent items) → pixel boxes in the page's viewport.
 * `toView(x, y)` maps PDF user space to viewport pixels (viewport.convertToViewportPoint).
 * Each item is split into words, with x positions shared out by character count.
 */
// Relative advance width of a character in a typical comic / sans face (only the proportions matter).
const NARROW_CHARS = "iljtfI.,:;!'|`";
const WIDE_CHARS = "mwMW@";
export function charWeight(ch) {
  if (ch === " ") return 0.32;
  if (NARROW_CHARS.includes(ch)) return 0.32;
  if (WIDE_CHARS.includes(ch)) return 1.45;
  if (/[A-Z]/.test(ch)) return 1.1;
  if (/[rs\-"()]/.test(ch)) return 0.7;
  return 1;
}

export function wordsFromTextItems(items, toView) {
  const out = [];
  for (const it of items) {
    const str = it && typeof it.str === "string" ? it.str : "";
    if (!str.trim()) continue;
    const [a, b, , , e, f] = it.transform;
    const fontH = Math.hypot(a, b) || it.height || 1;
    const width = it.width || fontH * 0.5 * str.length;
    const p0 = toView(e, f);
    const p1 = toView(e + width, f + fontH);
    const left = Math.min(p0[0], p1[0]), right = Math.max(p0[0], p1[0]);
    const top = Math.min(p0[1], p1[1]), bottom = Math.max(p0[1], p1[1]);
    // Where each word sits inside the item: by the typical WIDTH of each letter ("i" is narrow, "W" is wide),
    // not by letter count, so a word in the middle of a long line lands on the printed word, not beside it.
    const cum = [0];
    for (let i = 0; i < str.length; i++) cum.push(cum[i] + charWeight(str[i]));
    const total = Math.max(1e-6, cum[str.length]);
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str))) {
      const x0 = left + ((right - left) * cum[m.index]) / total;
      const x1 = left + ((right - left) * cum[m.index + m[0].length]) / total;
      out.push({ text: m[0], conf: 100, x0, y0: top, x1, y1: bottom });
    }
  }
  return out;
}

// ───────────────────────────── book structure ─────────────────────────────

/** "01_Asterix_the_Gaul.pdf" → "Asterix the Gaul". */
export function titleFromFilename(name) {
  return String(name || "")
    .replace(/\.pdf$/i, "")
    .replace(/^[\d\s._-]+(?=[A-Za-z])/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s*[-–]\s*/g, " – ")
    .replace(/\s+/g, " ")
    .trim() || "Comic";
}

const NUM_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty";
const CHAPTER_RE = new RegExp(`^(chapter|part|episode|issue|book|act|story|volume|vol\\.?|tale|scene)\\s*(?:no\\.?\\s*)?(\\d{1,3}|[ivxlc]{1,6}|${NUM_WORDS})\\b[\\s.:–—-]*(.*)$`, "i");

/** If a lettering block reads like a chapter heading ("Chapter 2: The Storm"), returns its title, else null. */
export function chapterTitleFromText(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length > 90) return null;
  const m = t.match(CHAPTER_RE);
  if (!m) return null;
  const label = m[1].replace(/\.$/, "");
  const head = `${label[0].toUpperCase()}${label.slice(1).toLowerCase()} ${/^[ivxlc]+$/i.test(m[2]) ? m[2].toUpperCase() : /^\d/.test(m[2]) ? m[2] : m[2][0].toUpperCase() + m[2].slice(1).toLowerCase()}`;
  const rest = m[3].replace(/^[\s.:–—-]+|[\s.:–—-]+$/g, "");
  return rest ? `${head}: ${rest}` : head;
}

/**
 * Chapters of an imported comic.
 *   outline:  [{ title, page }] from the PDF's own bookmarks (page = 1-based PDF page number), best source
 *   headings: [{ page, title }] chapter-title pages recognised from their lettering (fallback)
 * Returns [{ title, startPage }] — always at least one chapter, always starting at page 1.
 */
export function planChapters({ outline = [], headings = [], bookTitle, numPages }) {
  const clean = (list) => {
    const seen = new Set();
    return list
      .filter((c) => c && c.page >= 1 && c.page <= numPages && String(c.title || "").trim())
      .sort((a, b) => a.page - b.page)
      .filter((c) => (seen.has(c.page) ? false : (seen.add(c.page), true)))
      .map((c) => ({ title: String(c.title).replace(/\s+/g, " ").trim().slice(0, 120), startPage: c.page }));
  };
  let chapters = clean(outline);
  // A single bookmark that just repeats the title is not a chapter structure.
  if (chapters.length === 1 && chapters[0].title.toLowerCase() === String(bookTitle || "").toLowerCase()) chapters = [];
  if (chapters.length < 2) chapters = clean(headings).length >= 1 ? clean(headings) : chapters;
  if (!chapters.length) return [{ title: bookTitle || "Comic", startPage: 1 }];
  if (chapters[0].startPage > 1) chapters.unshift({ title: chapters.length > 1 || chapters[0].startPage > 2 ? "Opening" : bookTitle || "Comic", startPage: 1 });
  return chapters;
}

/** Flattens a pdf.js outline tree into [{ title, ref|dest }] (children after their parent). */
export function flattenOutline(items, depth = 0, out = []) {
  for (const it of items || []) {
    if (it && it.title) out.push({ title: it.title, dest: it.dest, depth });
    if (it && it.items && it.items.length) flattenOutline(it.items, depth + 1, out);
  }
  return out;
}

// ───────────────────────────── assembling the comic ─────────────────────────────

// Positions are stored in thousandths of the panel crop, with one decimal (a tenth of a thousandth, a fraction of a pixel): a word at the very
// edge of a bubble, in a panel corner or on the frame keeps its true position and size. Nothing is clamped, so a word that reaches past
// the crop keeps its negative / over-1000 coordinate, and no word is compressed into the crop.
const per1000 = (v) => Math.round(v * 10000) / 10;
// a word's width / height can never round to nothing: a zero-size box would be untappable
const size1000 = (v) => Math.max(0.5, per1000(v));

/**
 * Pixel bubbles (relative to a panel crop of cropW×cropH pixels) → the bubbles stored in the story:
 *   { who:"", kind:"say", text, words:[[word, x, y, w, h], …] } with all numbers in thousandths of the crop.
 * The reader lays one tappable area per word exactly over the printed lettering.
 */
export function bubblesForStorage(bubbles, cropW, cropH) {
  return bubbles.map((b) => ({
    who: "",
    kind: "say",
    text: b.text,
    words: b.words.map((w) => [w.t, per1000(w.x0 / cropW), per1000(w.y0 / cropH), size1000((w.x1 - w.x0) / cropW), size1000((w.y1 - w.y0) / cropH)]),
  }));
}

/** One imported page → the page object the comic reader draws. */
export function makeComicPage({ pdfPage, W, H, paper, panels }) {
  return {
    setting: "",
    sum: "",
    sheet: { aspect: W / H, paper: `rgb(${paper.r},${paper.g},${paper.b})`, pdfPage },
    panels: panels.map((p, i) => ({
      id: `pdf${pdfPage}-${i}`,
      scene: "", act: "", face: "", cam: "", fx: "",
      narration: "",
      bubbles: p.bubbles || [],
      who: [], charIds: [], loc: "", locId: "",
      image: p.image || null,
      status: p.image ? "done" : "stripped",
      error: null,
      box: p.box, // fractions of the page, in the page's own coordinates
    })),
  };
}

export function makeImportedComic(pages, extra = {}) {
  return { v: COMIC_PDF_VERSION, imported: true, stage: "approved", pages, ...extra };
}

/** Plain text of an imported comic, in reading order (search, word counts, "story so far"). */
export function importedComicText(pages) {
  const lines = [];
  for (const pg of pages) for (const pn of pg.panels) for (const b of pn.bubbles || []) if (b.text) lines.push(b.text);
  return lines.join("\n\n");
}

// ───────────────────────────── lettering rescue ─────────────────────────────
// The page-wide OCR pass (sparse-text mode) skips some lettering: a caption box whose frame is thick or broken, a word
// in the middle of a bubble, … A word that was never read has no tappable area at all. So after that pass the page is
// searched for lines of dark ink, letter-sized, sitting on a light background, that no recognised word accounts for;
// each such line is then read again on its own (`rescueLettering` in app.jsx).

/**
 * What does the inside of a word box look like? Printed lettering is black ink on white / cream paper (and the grey of its
 * anti-aliasing): nearly every pixel of its box is "paper" or "ink". The "words" an OCR engine reads out of the drawing sit on
 * colour: hair, wood, skin, folds. Looked at INSIDE the box on purpose; the ground around a word is not a safe test (the next
 * line of bold lettering, or the bubble's outline, is right there).
 *   img: { data, width, height } RGBA, box: { x0, y0, x1, y1 } in the same pixels.
 * Returns { printed, ink }: the share of pixels that are neutral / pale (paper, ink, anti-aliasing) and the share that are dark ink.
 */
export function printedShare(img, box) {
  const { width: W, height: H, data } = img;
  const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W, Math.ceil(box.x1));
  const y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H, Math.ceil(box.y1));
  // the brightness of the paper in the box (the 90th percentile of its lum) sets how dark ink is: bold black lettering is far below any
  // limit, the thin grey pen lettering of an old print is not
  const hist = new Int32Array(256);
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * W + x) * 4; hist[Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2])]++; n++; }
  if (!n) return { printed: 0, ink: 0 };
  let acc = 0, bg = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.9) { bg = v; break; } }
  const inkThr = Math.max(115, Math.min(185, bg - 60));
  let printed = 0, ink = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * W + x) * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const ch = Math.max(r, g, b) - Math.min(r, g, b);
      if (ch <= 28 || (l >= 205 && ch <= 110)) printed++;
      if (l < inkThr && ch <= 60) ink++;
    }
  }
  return { printed: printed / n, ink: ink / n };
}

/** Is this box printed lettering (see printedShare)? A box that is all ink (a shadow) or has no ink at all is not. */
export function looksPrinted(img, box) {
  const { printed, ink } = printedShare(img, box);
  return printed >= 0.72 && ink >= 0.05 && ink <= 0.85;
}

/**
 * Drops the "words" that OCR read out of the drawing: hatching became words like "To)" or "gs", opened a translation of nothing when
 * tapped, and stretched the rectangle of the bubble it was grouped into far over the drawing. A real word is printed lettering
 * (looksPrinted); a one- or two-character fragment is believed only when it is a real short word, or stands in a line right
 * next to an unmistakable word.
 */
export function dropWordsOnArt(img, words, opts = {}) {
  const SHORT = /^(?:a|i|am|an|as|at|ay|be|by|do|go|ho|he|if|in|is|it|ma|me|my|no|of|oh|ok|on|or|pa|so|to|up|us|we|ya|ah|eh|uh|hm|mm|ha|hi|yo|ow|aw)$/i;
  const SYMBOLS = /[=\\/_*~<>{}|^`]/;
  const nLetters = (t) => (String(t).match(/[A-Za-z]/g) || []).length;
  const printed = words.map((w) => looksPrinted(img, w));
  const anchors = words.filter((w, i) => nLetters(w.text) >= 3 && /[AEIOUYaeiouy]/.test(w.text) && printed[i] && !SYMBOLS.test(w.text));
  const hasNeighbour = (w) => {
    const h = Math.max(4, w.y1 - w.y0);
    const cy = (w.y0 + w.y1) / 2;
    return anchors.some((o) => {
      if (o === w || Math.abs((o.y0 + o.y1) / 2 - cy) > Math.max(h, o.y1 - o.y0) * 0.6) return false;
      const gap = o.x0 >= w.x1 ? o.x0 - w.x1 : w.x0 >= o.x1 ? w.x0 - o.x1 : 0;
      return gap <= Math.max(h, o.y1 - o.y0) * 2.2;
    });
  };
  return words.filter((w, i) => {
    const t = String(w.text);
    if (SYMBOLS.test(t)) return false; // symbols no lettering contains: hatching read as characters
    const letters = nLetters(t);
    if (!printed[i]) return letters >= 3 && /[AEIOUYaeiouy]/.test(t) && w.conf >= 90 && printedShare(img, w).printed >= 0.5; // sound-effect lettering over the art
    if (letters + (t.match(/[0-9]/g) || []).length <= 2 && letters < 3) {
      return SHORT.test(t.replace(/[^A-Za-z]/g, "")) || hasNeighbour(w);
    }
    return true;
  });
}

/**
 * Keeps only the pieces of ink that are the size of a letter (or a fused word): a speech-bubble outline, a panel frame or a
 * line of the drawing is one huge connected piece of ink, and used to be smeared together with the lettering inside it
 * (so the whole bubble looked like "not text" and its words were never rescued). Removes the big pieces in place.
 */
function keepLetterSizedInk(ink, W, H, ref, maxRatio) {
  const N = W * H;
  const seen = new Uint8Array(N);
  const stack = new Int32Array(N);
  const order = new Int32Array(N);
  const maxH = ref * maxRatio * 1.15;
  const maxW = ref * maxRatio * 1.8;
  for (let s0 = 0; s0 < N; s0++) {
    if (!ink[s0] || seen[s0]) continue;
    let sp = 0, cnt = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
    stack[sp++] = s0; seen[s0] = 1;
    while (sp) {
      const i = stack[--sp];
      order[cnt++] = i;
      const x = i % W, y = (i - x) / W;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W || (!dx && !dy)) continue;
          const j = yy * W + xx;
          if (ink[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    // too big to be a letter: an outline or a line of the drawing, which are HOLLOW (a thin curve in a large box). A solid block
    // (bold lettering whose lines touch) is kept; the line finder cuts it into lines.
    const solid = cnt / (bw * bh) >= 0.14 && bh <= ref * 16 && bw <= ref * 24;
    if ((bh > maxH || bw > maxW) && !solid) for (let k = 0; k < cnt; k++) ink[order[k]] = 0;
  }
}

/**
 * Lines of lettering-like ink that no known word covers.
 *   img:      { data, width, height } RGBA (canvas ImageData)
 *   known:    word boxes already recognised, in the SAME pixel space as img
 *   refH:     typical letter height in that space (0 = guess from the image size)
 * Returns [{ x0, y0, x1, y1, glyph? }] (one text line each), most text-like first. `glyph: true` marks a single upright stroke
 * that stands right next to a read word: the word "I", which no OCR pass reads on its own.
 */
export function findMissedLetteringLines(img, known, refH, opts = {}) {
  const { width: W, height: H, data } = img;
  const N = W * H;
  const ref = Math.max(5, refH || Math.round(Math.max(W, H) * 0.0085));
  const inkMax = opts.inkMax || 140;
  const maxRatio = opts.maxLetterRatio || 5;
  const light = new Uint8Array(N);
  const ink = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    if (l >= 200 && Math.max(r, g, b) - Math.min(r, g, b) <= 55) light[i] = 1;
    else if (l <= inkMax && Math.max(r, g, b) - Math.min(r, g, b) <= 60) ink[i] = 1; // lettering is black: the dark BROWNS of the drawing (hair, wood, shadows) are not ink
  }
  // what is already read does not count
  for (const k of known) {
    // the padding covers a box that is a little off the printed word, but it is capped: on a long word 10% would swallow
    // the next letter, and a lone "I" standing between two words is exactly that
    const mx = Math.min((k.x1 - k.x0) * 0.1 + 1, ref * 0.3 + 1), my = (k.y1 - k.y0) * 0.15 + 1;
    const xa = Math.max(0, Math.floor(k.x0 - mx)), xb = Math.min(W - 1, Math.ceil(k.x1 + mx));
    const ya = Math.max(0, Math.floor(k.y0 - my)), yb = Math.min(H - 1, Math.ceil(k.y1 + my));
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) ink[y * W + x] = 0;
  }
  // outlines and drawing lines are not lettering: only letter-sized pieces of ink take part
  keepLetterSizedInk(ink, W, H, ref, maxRatio);
  // a read word standing right next to this box on the same line (what makes a lone stroke "I")
  const nearKnown = (x0, y0, x1, y1) => {
    const cy = (y0 + y1) / 2;
    return known.some((k) => {
      if (Math.abs((k.y0 + k.y1) / 2 - cy) > Math.max(ref * 0.7, (k.y1 - k.y0) * 0.6)) return false;
      const gap = k.x0 >= x1 ? k.x0 - x1 : x0 >= k.x1 ? x0 - k.x1 : 0;
      return gap <= ref * 2.2;
    });
  };
  // join the letters of a line: smear the ink sideways (a word gap is ~0.35 of the letter height, so 0.9 bridges words
  // too) and a little vertically
  const dx = Math.max(2, Math.round(ref * 0.9));
  const dy = Math.max(1, Math.round(ref * 0.18));
  const smearX = new Uint8Array(N);
  for (let y = 0; y < H; y++) {
    let last = -1e9;
    for (let x = 0; x < W; x++) { if (ink[y * W + x]) last = x; if (x - last <= dx) smearX[y * W + x] = 1; }
    last = 1e9;
    for (let x = W - 1; x >= 0; x--) { if (ink[y * W + x]) last = x; if (last - x <= dx) smearX[y * W + x] = 1; }
  }
  const smear = new Uint8Array(N);
  for (let x = 0; x < W; x++) {
    let last = -1e9;
    for (let y = 0; y < H; y++) { if (smearX[y * W + x]) last = y; if (y - last <= dy) smear[y * W + x] = 1; }
    last = 1e9;
    for (let y = H - 1; y >= 0; y--) { if (smearX[y * W + x]) last = y; if (last - y <= dy) smear[y * W + x] = 1; }
  }
  const label = new Int32Array(N);
  const stack = new Int32Array(N);
  const out = [];
  let id = 0;
  for (let s0 = 0; s0 < N; s0++) {
    if (!smear[s0] || label[s0]) continue;
    id++;
    let sp = 0;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, inkN = 0;
    stack[sp++] = s0; label[s0] = id;
    while (sp) {
      const i = stack[--sp];
      const x = i % W, y = (i - x) / W;
      if (ink[i]) { inkN++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x > 0 && smear[i - 1] && !label[i - 1]) { label[i - 1] = id; stack[sp++] = i - 1; }
      if (x < W - 1 && smear[i + 1] && !label[i + 1]) { label[i + 1] = id; stack[sp++] = i + 1; }
      if (y > 0 && smear[i - W] && !label[i - W]) { label[i - W] = id; stack[sp++] = i - W; }
      if (y < H - 1 && smear[i + W] && !label[i + W]) { label[i + W] = id; stack[sp++] = i + W; }
    }
    if (x1 < 0) continue;
    x1++; y1++;
    // lines of bold lettering touch each other and arrive as ONE tall blob: cut it at the rows that have (almost) no ink
    let cands = [{ x0, y0, x1, y1, inkN }];
    if (y1 - y0 > ref * 1.8 && y1 - y0 <= ref * 16) {
      const bhh = y1 - y0;
      const rows = new Int32Array(bhh);
      let mx = 0;
      for (let y = y0; y < y1; y++) {
        let c = 0;
        for (let x = x0; x < x1; x++) { const i = y * W + x; if (ink[i] && label[i] === id) c++; }
        rows[y - y0] = c;
        if (c > mx) mx = c;
      }
      const thr = Math.max(1, mx * 0.12);
      const maxGap = Math.max(1, Math.round(ref * 0.12));
      const segs = [];
      let start = -1, lastOn = -1;
      for (let k = 0; k <= bhh; k++) {
        const on = k < bhh && rows[k] >= thr;
        if (on) { if (start < 0) start = k; lastOn = k; }
        else if (start >= 0 && (k === bhh || k - lastOn > maxGap)) { segs.push([start, lastOn + 1]); start = -1; }
      }
      if (segs.length > 1) {
        cands = [];
        for (const [sa, sb] of segs) {
          let sx0 = W, sx1 = -1, n = 0;
          for (let y = y0 + sa; y < y0 + sb; y++) for (let x = x0; x < x1; x++) {
            const i = y * W + x;
            if (ink[i] && label[i] === id) { n++; if (x < sx0) sx0 = x; if (x > sx1) sx1 = x; }
          }
          if (sx1 >= 0) cands.push({ x0: sx0, y0: y0 + sa, x1: sx1 + 1, y1: y0 + sb, inkN: n });
        }
      }
    }
    for (const cd of cands) {
      const { x0, y0, x1, y1, inkN } = cd;
      const bw = x1 - x0, bh = y1 - y0;
      if (bh < ref * 0.55 || bh > ref * maxRatio || bw > W * 0.8) continue; // a single line of lettering (display / sound-effect lettering can be several times taller than the body text)
      let glyph = false;
      if (bw < ref * 1.3 || bw < bh * 1.2) {
        // too narrow for a line of text: only a single upright stroke of letter height right next to a read word ("I") passes
        if (!(bw >= Math.max(1, ref * 0.12) && bw <= bh * 0.75 && bh >= ref * 0.7 && bh <= ref * 1.7 && nearKnown(x0, y0, x1, y1))) continue;
        glyph = true;
      }
      const dens = inkN / (bw * bh);
      if (glyph ? dens < 0.4 : (dens < 0.07 || dens > 0.72)) continue;
      // lettering sits on paper / a bubble: the ground around the ink must be mostly light
      const gx0 = Math.max(0, Math.floor(x0 - ref * 0.4)), gx1 = Math.min(W, Math.ceil(x1 + ref * 0.4));
      const gy0 = Math.max(0, Math.floor(y0 - ref * 0.4)), gy1 = Math.min(H, Math.ceil(y1 + ref * 0.4));
      let lightN = 0, tot = 0;
      for (let y = gy0; y < gy1; y++) for (let x = gx0; x < gx1; x++) { tot++; if (light[y * W + x]) lightN++; }
      const lightFrac = lightN / Math.max(1, tot);
      if (lightFrac < 0.55) continue;
      out.push({ x0, y0, x1, y1, glyph, score: lightFrac * (1 - Math.abs(dens - 0.3)) });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, opts.max || 40).map(({ x0, y0, x1, y1, glyph }) => (glyph ? { x0, y0, x1, y1, glyph: true } : { x0, y0, x1, y1 }));
}

/**
 * Adds words found by a rescue read to the words of the page pass. A rescue word is added only when it is real-looking
 * (letters, sensible confidence) and does not sit on a word that is already there; where it overlaps an existing word it
 * replaces it only when it is clearly more confident.
 */
export function mergeRescuedWords(base, extra) {
  const out = base.slice();
  const overlaps = (a, b) => {
    const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    if (ix <= 0 || iy <= 0) return false;
    const inter = ix * iy;
    const minA = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
    return inter / Math.max(1, minA) > 0.3;
  };
  const lettersOf = (t) => (String(t).match(/[A-Za-z]/g) || []).length;
  for (const w of extra) {
    const letters = lettersOf(w.text);
    // Tesseract's confidence is erratic on a small single-line crop (a correct "MEANWHILE" can score 5), so the shape of
    // the word decides: mostly letters, and a vowel — the line itself was already picked as lettering-like ink.
    const okShape = letters >= 3 ? /[AEIOUYaeiouy]/.test(w.text) && letters / String(w.text).length >= 0.6 : (SMALL_OK.test(String(w.text).replace(/[^A-Za-z]/g, "")) || LONE_I_GLYPH.test(String(w.text)));
    if (!okShape) continue;
    const hit = out.findIndex((o) => overlaps(o, w));
    if (hit < 0) out.push(w);
    else if (w.conf > out[hit].conf + 25 && letters >= lettersOf(out[hit].text)) out[hit] = w;
  }
  return out;
}


// ───────────────────────────── extra reading passes ─────────────────────────────
// One OCR pass never reads every word: a word touching a bubble outline, lettering on a tinted bubble, a word
// next to a drawing. So a page is read more than once (the whole page, then every panel on its own, enlarged and
// contrast-stretched) and the readings are merged here. A word found by any pass becomes tappable.

const overlapRatio = (a, b) => {
  const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (ix <= 0 || iy <= 0) return 0;
  const minA = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
  return (ix * iy) / Math.max(1, minA);
};

/** Does this read look like a real printed word (letters, or a digit), not hatching the recogniser invented? */
export function looksLikeLettering(text, conf) {
  const t = String(text || "");
  const letters = (t.match(/[A-Za-z]/g) || []).length;
  const digits = (t.match(/[0-9]/g) || []).length;
  if (t.length === 1 && LONE_I_GLYPH.test(t)) return true; // maybe the word "I" (cleanOcrWords keeps it only when it stands next to a word)
  if (!letters && !digits) return false;
  if (letters + digits < t.replace(/[^\w]/g, "").length) return false;
  const alnumShare = (letters + digits) / Math.max(1, t.length);
  if (alnumShare < 0.55) return false;
  if (letters + digits === 1) return SMALL_OK.test(t.replace(/[^A-Za-z]/g, "")) || digits === 1 || (Number(conf) || 0) >= 60;
  // comic sound words ("BRR", "PSST", "HMM") have no vowel, so a vowel is not required — confidence decides instead
  return /[AEIOUYaeiouy0-9]/.test(t) || (Number(conf) || 0) >= 45;
}

/**
 * Merges the words of an additional full read into the words already found. A new word is added when it does not sit on a
 * known word; where it overlaps one, it replaces it only if it is clearly more confident (and not shorter).
 */
export function mergePassWords(base, extra) {
  const out = base.slice();
  const lettersOf = (t) => (String(t).match(/[A-Za-z0-9]/g) || []).length;
  for (const w of extra) {
    if (!looksLikeLettering(w.text, w.conf)) continue;
    if (w.x1 - w.x0 < 2 || w.y1 - w.y0 < 3) continue;
    let hit = -1;
    for (let i = 0; i < out.length; i++) if (overlapRatio(out[i], w) > 0.3) { hit = i; break; }
    if (hit < 0) out.push(w);
    else if (w.conf > out[hit].conf + 20 && lettersOf(w.text) >= lettersOf(out[hit].text)) out[hit] = w;
  }
  return out;
}

// ───────────────────────────── tappable areas ─────────────────────────────
// Every stored word of a bubble becomes one tappable area, in thousandths of its panel. The reader decides which word a
// tap means with pickWordArea, over the WHOLE PAGE at once (a word on the edge of one panel can be tapped from the next).

export const COMIC_WORD_TOKEN_RE = /[A-Za-z]+(?:'[A-Za-z]+)?|[^A-Za-z\s]+|\s+/g; // the same split ClickableText uses
// "’" (the typographic apostrophe OCR often prints) is written as "'" so DON’T stays ONE word, like in a normal text
const straighten = (t) => String(t).replace(/[’‘`´]/g, "'");

/** Is this token something a reader can tap and have translated (a word or a number, not bare punctuation)? */
export function isTappableToken(tok) {
  return /[A-Za-z0-9]/.test(tok);
}

/**
 * bubbles: the story's bubbles of ONE panel ({ text, words:[[w,x,y,w,h],…] }).
 * Returns [{ key, bi, wi, tok, tokenIndex, tokens, content, source, x, y, w, h }] — x/y/w/h in thousandths of the panel.
 * One stored word = one area, laid exactly over that word's own stored box: nothing is estimated from offsets in the bubble text (the old
 * cursor arithmetic drifted whenever a word's text and the bubble text differed by one character). A stored word that holds two tappable
 * tokens ("WELL-KNOWN") gets two areas that share its box. `tok` is what is translated; `content`/`tokens` are the sentence (the words of the
 * bubble in order) the tap belongs to.
 */
export function wordAreasOfBubbles(bubbles, srcBase) {
  const out = [];
  (bubbles || []).forEach((bub, bi) => {
    if (!bub || !Array.isArray(bub.words) || !bub.words.length) return;
    const parts = bub.words.map((w) => straighten((w && w[0]) || ""));
    const perWord = parts.map((t) => t.match(COMIC_WORD_TOKEN_RE) || []);
    // the sentence: the words joined by a space, each tokenised on its own, so a word's token index is just a count of the tokens before it
    const tokens = [];
    const base = [];
    perWord.forEach((toks, i) => {
      if (i > 0) tokens.push(" ");
      base.push(tokens.length);
      toks.forEach((t) => tokens.push(t));
    });
    const content = parts.join(" ");
    bub.words.forEach((w, wi) => {
      if (!w || w.length < 5) return;
      const toks = perWord[wi];
      const tappable = [];
      toks.forEach((t, k) => { if (isTappableToken(t)) tappable.push(k); });
      if (!tappable.length) return; // bare punctuation: nothing to translate
      const clean = (t) => (/[A-Za-z]/.test(t) ? t : t.replace(/[^0-9]/g, ""));
      if (tappable.length === 1) {
        out.push({ key: `${bi}-${wi}`, bi, wi, tok: clean(toks[tappable[0]]), tokenIndex: base[wi] + tappable[0], tokens, content, source: `${srcBase}-b${bi}`, x: w[1], y: w[2], w: Math.max(0.5, w[3]), h: Math.max(0.5, w[4]) });
        return;
      }
      // several tokens in one printed word: the box is shared out by character position, cut halfway through what lies between them
      const text = parts[wi];
      const starts = [];
      let pos = 0;
      toks.forEach((t) => { starts.push(pos); pos += t.length; });
      const len = Math.max(1, text.length);
      tappable.forEach((k, n) => {
        const s0 = starts[k], s1 = starts[k] + toks[k].length;
        const cutL = n === 0 ? 0 : (starts[tappable[n - 1]] + toks[tappable[n - 1]].length + s0) / 2 / len;
        const cutR = n === tappable.length - 1 ? 1 : (s1 + starts[tappable[n + 1]]) / 2 / len;
        out.push({ key: `${bi}-${wi}-${n}`, bi, wi, tok: clean(toks[k]), tokenIndex: base[wi] + k, tokens, content, source: `${srcBase}-b${bi}`, x: w[1] + w[3] * cutL, y: w[2], w: Math.max(0.5, w[3] * (cutR - cutL)), h: Math.max(0.5, w[4]) });
      });
    });
  });
  return out;
}

/**
 * The tap in the SAME unit as the stored word boxes: thousandths (0-1000) of the element the areas are laid over.
 *   rect: that element's on-screen rectangle { left, top, width, height } (getBoundingClientRect), clientX/clientY: the event's position.
 * Returns { px, py, sx, sy }: the tap in thousandths and the on-screen pixels per thousandth (what pickWordAreaEx needs), or null for an
 * element without a size.
 */
export function tapToThousandths(rect, clientX, clientY) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const sx = rect.width / 1000;
  const sy = rect.height / 1000;
  return { px: (clientX - rect.left) / sx, py: (clientY - rect.top) / sy, sx, sy };
}

/**
 * Which word did the finger mean? `areas` are in thousandths of the element the tap landed on (page or panel), `px,py` the tap in the
 * same unit, `sx,sy` the on-screen pixels per thousandth (so the slack below is measured in REAL pixels).
 * Only the word's own box answers a tap, with 3 px of slack on every side for a fingertip and nothing more. The white of a bubble, the
 * gap between two lines or two words, the outline and the drawing never answer: there is no fallback to "the nearest word of the bubble".
 * When the slack touches several boxes, the one the tap is inside wins, then the nearest, then the smallest.
 * Returns { area, exact } where exact is true whenever an area was found.
 */
export function pickWordAreaEx(areas, px, py, sx, sy) {
  if (!areas || !areas.length) return { area: null, exact: false };
  // 1. strict containment: the tap lies inside the word's own box. Several boxes may contain it (a loose box over a tight one, split
  //    tokens): the SMALLEST is the most specific word, so it wins.
  let inside = null;
  for (const a of areas) {
    if (px >= a.x && px <= a.x + a.w && py >= a.y && py <= a.y + a.h) {
      if (!inside || a.w * a.h < inside.w * inside.h) inside = a;
    }
  }
  if (inside) return { area: inside, exact: true };
  // 2. fingertip slack: 3 px around a box, the nearest box (then the smallest) wins; slack never reaches a box the tap is not near
  const SLACK = 3; // px
  let best = null;
  let bestScore = Infinity;
  for (const a of areas) {
    const dx = Math.max(a.x - px, 0, px - (a.x + a.w)) * sx;
    const dy = Math.max(a.y - py, 0, py - (a.y + a.h)) * sy;
    if (dx > SLACK || dy > SLACK) continue;
    const score = Math.hypot(dx, dy) * 1e6 + a.w * a.h;
    if (score < bestScore) { bestScore = score; best = a; }
  }
  return { area: best, exact: !!best };
}

export function pickWordArea(areas, px, py, sx, sy) {
  return pickWordAreaEx(areas, px, py, sx, sy).area;
}

/**
 * Cuts the text of a recognised line into the tappable word under a point. `words` are page/crop pixels
 * ({text,x0,y0,x1,y1}), (px,py) the tapped point in the same space. Used by the on-tap reader for lettering that the import never read.
 * Returns { tok, tokens, tokenIndex, content, word } or null.
 */
export function tapWordFromLine(words, px, py) {
  const ws = (words || []).filter((w) => /[A-Za-z0-9]/.test(w.text)).slice().sort((a, b) => a.x0 - b.x0);
  if (!ws.length) return null;
  let hit = -1, bestD = Infinity;
  ws.forEach((w, i) => {
    const dx = Math.max(w.x0 - px, 0, px - w.x1);
    const dy = Math.max(w.y0 - py, 0, py - w.y1);
    const d = Math.hypot(dx, dy);
    if (d < bestD) { bestD = d; hit = i; }
  });
  const w = ws[hit];
  const slack = Math.max(4, (w.y1 - w.y0) * 0.6);
  if (bestD > slack) return null;
  const content = straighten(ws.map((x) => x.text).join(" "));
  const tokens = content.match(COMIC_WORD_TOKEN_RE) || [];
  let pos = 0;
  const starts = tokens.map((t) => { const p = pos; pos += t.length; return p; });
  let off = 0;
  for (let i = 0; i < hit; i++) off += straighten(ws[i].text).length + 1;
  let tokenIndex = -1;
  for (let i = 0; i < tokens.length; i++) if (isTappableToken(tokens[i]) && starts[i] >= off && starts[i] < off + straighten(w.text).length) { tokenIndex = i; break; }
  if (tokenIndex < 0) return null;
  const tok = /[A-Za-z]/.test(tokens[tokenIndex]) ? tokens[tokenIndex] : tokens[tokenIndex].replace(/[^0-9]/g, "");
  return { tok, tokens, tokenIndex, content, word: w };
}

/**
 * Finds the printed WORDS of a picture from its pixels alone, one tight box per word, without any OCR.
 *   img: { data, width, height } RGBA (a panel picture), lh: the height of a capital letter in these pixels.
 * 1. Speech bubbles and caption boxes are the big pieces of light paper.
 * 2. The black ink pieces (letters) sitting in such paper are collected; lines that touch each other (bold lettering) are cut
 *    apart at the rows with the least ink; outlines and lines of the drawing are far bigger than a letter and are ignored.
 * 3. Letters are grouped into lines, and a line is cut into words wherever the gap is wider than a gap between letters.
 * The boxes hug the ink, so two words never overlap, a lone "I" has a box of its own, and nothing outside lettering has one.
 * Returns [{ x0, y0, x1, y1, region, narrow }] (picture pixels); `narrow` marks a single upright stroke (the word "I").
 */
function segmentCore(img, lh, peel, adaptive) {
  const { width: W, height: H, data } = img;
  const N = W * H;
  const ink = new Uint8Array(N);
  const paper = new Uint8Array(N);
  const lum = new Uint8Array(N);
  const chr = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    chr[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }
  // How dark must a pixel be to be ink? Not a fixed number: bold black lettering is far below 135, but the thin pen lettering of an old
  // printed comic is grey (110-170) on cream paper, and a fixed 135 shatters it into dots. The limit follows the brightness of the paper
  // around: the brightest pixel within about a line (block maxima, 3x3 blocks), minus a margin.
  const cell = Math.max(6, Math.round(lh * 1.5));
  const gw = Math.ceil(W / cell), gh = Math.ceil(H / cell);
  const cmax = new Uint8Array(gw * gh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const c = ((y / cell) | 0) * gw + ((x / cell) | 0); if (lum[y * W + x] > cmax[c]) cmax[c] = lum[y * W + x]; }
  const thrCell = new Uint8Array(gw * gh);
  for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
    let bg = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = cy + dy, xx = cx + dx; if (yy >= 0 && yy < gh && xx >= 0 && xx < gw && cmax[yy * gw + xx] > bg) bg = cmax[yy * gw + xx]; }
    thrCell[cy * gw + cx] = adaptive ? Math.max(135, Math.min(185, bg - 65)) : 135;
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const l = lum[i], ch = chr[i];
      if (l < thrCell[((y / cell) | 0) * gw + ((x / cell) | 0)] && ch <= 70) ink[i] = 1; // lettering is black / dark grey, never coloured
      else if (l >= 150 && ch <= 150) paper[i] = 1; // white, cream or tinted (yellow caption) ground; the dark ground of the drawing is not paper
    }
  }
  const stack = new Int32Array(N);
  // pieces of paper (4-connected)
  const paperLab = new Int32Array(N);
  const paperInfo = [null];
  for (let s0 = 0; s0 < N; s0++) {
    if (!paper[s0] || paperLab[s0]) continue;
    const id = paperInfo.length;
    let sp = 0, n = 0;
    stack[sp++] = s0; paperLab[s0] = id;
    while (sp) {
      const i = stack[--sp];
      n++;
      const x = i % W, y = (i - x) / W;
      if (x > 0 && paper[i - 1] && !paperLab[i - 1]) { paperLab[i - 1] = id; stack[sp++] = i - 1; }
      if (x < W - 1 && paper[i + 1] && !paperLab[i + 1]) { paperLab[i + 1] = id; stack[sp++] = i + 1; }
      if (y > 0 && paper[i - W] && !paperLab[i - W]) { paperLab[i - W] = id; stack[sp++] = i - W; }
      if (y < H - 1 && paper[i + W] && !paperLab[i + W]) { paperLab[i + W] = id; stack[sp++] = i + W; }
    }
    paperInfo.push({ n, comps: [], lumSum: 0, chSum: 0, k: 0 });
  }
  // ink pieces (8-connected)
  let inkLab = new Int32Array(N);
  let inkInfo = [null];
  const labelInk = () => {
    inkLab = new Int32Array(N);
    inkInfo = [null];
    for (let s0 = 0; s0 < N; s0++) {
      if (!ink[s0] || inkLab[s0]) continue;
      const id = inkInfo.length;
      let sp = 0, n = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      stack[sp++] = s0; inkLab[s0] = id;
      while (sp) {
        const i = stack[--sp];
        n++;
        const x = i % W, y = (i - x) / W;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= W || (!dx && !dy)) continue;
            const j = yy * W + xx;
            if (ink[j] && !inkLab[j]) { inkLab[j] = id; stack[sp++] = j; }
          }
        }
      }
      inkInfo.push({ n, x0, y0, x1: x1 + 1, y1: y1 + 1 });
    }
  };
  const ink0 = ink.slice(); // the ink as it was seen, before any outline is peeled off
  labelInk();
  // Letters that touch the bubble's outline (or the frame, or a line of the drawing) are one piece of ink with it, far too big to be a
  // letter. The outline is a THIN line and bold lettering is thicker, so the thin ink of such pieces is peeled off (everything whose
  // local thickness is not much more than the line's own) and what remains are the letters; their boxes are widened by the peeled width.
  const isStruct = (c) => c.x1 - c.x0 > lh * 9 || c.y1 - c.y0 > lh * 4.2;
  const fromStruct = new Uint8Array(N);
  let peelPad = 0;
  if (peel && inkInfo.some((c, i) => i && isStruct(c) && c.n > lh * 4)) {
    const hRun = new Int16Array(N);
    const vRun = new Int16Array(N);
    for (let y = 0; y < H; y++) {
      let x = 0;
      while (x < W) {
        if (!ink[y * W + x]) { x++; continue; }
        let e = x;
        while (e < W && ink[y * W + e]) e++;
        for (let k = x; k < e; k++) hRun[y * W + k] = Math.min(32000, e - x);
        x = e;
      }
    }
    for (let x = 0; x < W; x++) {
      let y = 0;
      while (y < H) {
        if (!ink[y * W + x]) { y++; continue; }
        let e = y;
        while (e < H && ink[e * W + x]) e++;
        for (let k = y; k < e; k++) vRun[k * W + x] = Math.min(32000, e - y);
        y = e;
      }
    }
    const hist = new Int32Array(80);
    let total = 0;
    for (let i = 0; i < N; i++) {
      if (!ink[i]) continue;
      const c = inkInfo[inkLab[i]];
      if (!isStruct(c)) continue;
      hist[Math.min(79, Math.min(hRun[i], vRun[i]))]++;
      total++;
    }
    if (total > 0) {
      let acc = 0, T = 1;
      for (let k = 0; k < 80; k++) { acc += hist[k]; if (acc >= total * 0.4) { T = k; break; } }
      T = Math.min(T, Math.max(1, Math.round(lh * 0.2))); // an outline is a thin line: never thicker than a fifth of a letter's height (big dark parts of the drawing are no outline)
      const thr = Math.max(1, Math.floor(T * 1.15 + 0.01)); // the line's own thickness, and a hair more
      // The outline is the ink within its own thickness of the DRAWING outside the bubble; a letter that touches it is farther in.
      // "Drawing" = neither ink nor paper nor the grey fringe next to paper.
      const nearPaper = new Uint8Array(N);
      for (let y = 0; y < H; y++) {
        let last = -1e9;
        for (let x = 0; x < W; x++) { if (paper[y * W + x]) last = x; if (x - last <= 2) nearPaper[y * W + x] = 1; }
        last = 1e9;
        for (let x = W - 1; x >= 0; x--) { if (paper[y * W + x]) last = x; if (last - x <= 2) nearPaper[y * W + x] = 1; }
      }
      const near2 = new Uint8Array(N);
      for (let x = 0; x < W; x++) {
        let last = -1e9;
        for (let y = 0; y < H; y++) { if (nearPaper[y * W + x]) last = y; if (y - last <= 2) near2[y * W + x] = 1; }
        last = 1e9;
        for (let y = H - 1; y >= 0; y--) { if (nearPaper[y * W + x]) last = y; if (last - y <= 2) near2[y * W + x] = 1; }
      }
      const isArt = (i) => !ink[i] && !paper[i] && !near2[i];
      const depth = new Uint8Array(N);
      const queue = new Int32Array(N);
      let qh = 0, qt = 0;
      for (let i = 0; i < N; i++) {
        if (!ink[i] || !isStruct(inkInfo[inkLab[i]])) continue;
        const x = i % W, y = (i - x) / W;
        let seed = false;
        for (let dy = -1; dy <= 1 && !seed; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H || (!dx && !dy)) continue;
          if (isArt(yy * W + xx)) { seed = true; break; }
        }
        if (seed) { depth[i] = 1; queue[qt++] = i; }
      }
      while (qh < qt) {
        const i = queue[qh++];
        if (depth[i] >= T) continue;
        const x = i % W, y = (i - x) / W;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H || (!dx && !dy)) continue;
          const j = yy * W + xx;
          if (ink[j] && !depth[j] && isStruct(inkInfo[inkLab[j]])) { depth[j] = depth[i] + 1; queue[qt++] = j; }
        }
      }
      peelPad = 1; // the peeled line was one thickness thick: only a pixel is given back
      for (let i = 0; i < N; i++) {
        if (!ink[i]) continue;
        if (!isStruct(inkInfo[inkLab[i]])) continue;
        if (depth[i] > 0 || Math.min(hRun[i], vRun[i]) <= thr) ink[i] = 0; else fromStruct[i] = 1;
      }
      labelInk();
    }
  }
  // letter-sized pieces with the ground around each (a ring a few pixels outside the box: the pixels right at the ink are grey
  // anti-aliasing): the ground must be flat and bright, whatever its colour
  const cuts = (c, id) => {
    const h = c.y1 - c.y0;
    const rows = new Int32Array(h);
    for (let y = c.y0; y < c.y1; y++) { let k = 0; for (let x = c.x0; x < c.x1; x++) if (inkLab[y * W + x] === id) k++; rows[y - c.y0] = k; }
    const lines = Math.max(2, Math.round(h / (lh * 1.05)));
    const mean = rows.reduce((a, b) => a + b, 0) / h;
    const out = [c.y0];
    for (let j = 1; j < lines; j++) {
      const mid = Math.round((h * j) / lines);
      let best = -1, bv = Infinity;
      for (let y = Math.max(1, mid - Math.round(lh * 0.3)); y <= Math.min(h - 2, mid + Math.round(lh * 0.3)); y++) if (rows[y] < bv) { bv = rows[y]; best = y; }
      if (best < 0 || bv > mean * 0.6) return null; // no clear valley: not text
      out.push(c.y0 + best);
    }
    out.push(c.y1);
    return out;
  };
  const ringOf = (x0, y0, x1, y1) => {
    const d = Math.max(3, Math.round(lh * 0.12));
    const around = new Map();
    let ground = 0;
    const pix = [];
    const sample = (x, y) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = y * W + x;
      if (ink0[i]) return;
      ground++;
      const k = paperLab[i];
      if (k) { around.set(k, (around.get(k) || 0) + 1); pix.push(i, k); }
    };
    for (let x = x0 - d; x <= x1 + d; x++) { sample(x, y0 - d); sample(x, y1 + d); }
    for (let y = y0 - d; y <= y1 + d; y++) { sample(x0 - d, y); sample(x1 + d, y); }
    let best = 0, bn = 0;
    around.forEach((v, k) => { if (v > bn) { bn = v; best = k; } });
    if (!ground || !best) return null;
    // colour and flatness of the PAPER around the piece (the grey fringes of neighbouring letters do not count)
    let sum = 0, sq = 0, chs = 0, n = 0;
    for (let q = 0; q < pix.length; q += 2) {
      if (pix[q + 1] !== best) continue;
      const l = lum[pix[q]];
      sum += l; sq += l * l; chs += chr[pix[q]]; n++;
    }
    const mean = sum / n;
    return { paper: best, share: bn / ground, mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)), ch: chs / n };
  };
  const addComp = (c, fs) => {
    const r = ringOf(c.x0, c.y0, c.x1, c.y1);
    if (!r || r.share < (fs ? 0.3 : 0.45) || r.mean < 150) return;
    const P = paperInfo[r.paper];
    P.comps.push({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, n: c.n, fs, mean: r.mean, ch: r.ch, std: r.std, share: r.share });
  };
  // Two words can touch (bold slanted capitals: the tail of a "Y" meets the "D" after it) and arrive as ONE piece of ink. Between two words the
  // columns of the piece are (almost) empty for a few pixels, which they are not between the letters of one word (there the strokes overlap
  // or the gap is a single column): the piece is cut there. Applies only to a piece that is wider than a word usually is.
  const splitComp = (c, id) => {
    const w = c.x1 - c.x0;
    if (w <= lh * 2.5) return [c];
    const cols = new Int32Array(w);
    for (let y = c.y0; y < c.y1; y++) for (let x = c.x0; x < c.x1; x++) if (inkLab[y * W + x] === id) cols[x - c.x0]++;
    const nz = Array.from(cols).filter((v) => v > 0).sort((a, b) => a - b);
    if (nz.length < 8) return [c];
    const med = nz[nz.length >> 1];
    const thr = Math.max(1, Math.floor(med * 0.2));
    const minGap = Math.max(3, Math.round(lh * 0.2)); // as wide as a word gap: never a gap between the letters of one word
    const minSide = Math.max(2, Math.round(lh * 0.6));
    let best = -1, bestLen = 0, run = -1;
    for (let x = minSide; x <= w - minSide; x++) {
      if (cols[x] <= thr) { if (run < 0) run = x; const len = x - run + 1; if (len > bestLen) { bestLen = len; best = run + (len >> 1); } } else run = -1;
    }
    if (best < 0 || bestLen < minGap) return [c];
    const part = (xa, xb) => {
      let x0 = W, x1 = -1, y0 = H, y1 = -1, n = 0;
      for (let y = c.y0; y < c.y1; y++) for (let x = c.x0 + xa; x < c.x0 + xb; x++) if (inkLab[y * W + x] === id) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      return n >= 3 ? { x0, y0, x1: x1 + 1, y1: y1 + 1, n } : null;
    };
    const left = part(0, best), right = part(best + 1, w);
    const out = [];
    if (left) out.push(...splitComp(left, id));
    if (right) out.push(...splitComp(right, id));
    return out.length ? out : [c];
  };
  for (let id = 1; id < inkInfo.length; id++) {
    const c = inkInfo[id];
    if (c.n < 3) continue;
    const bw = c.x1 - c.x0, bh = c.y1 - c.y0;
    if (bw > lh * 9 && bh > lh * 1.5) continue; // outline / line of the drawing that is still too big
    const fs = fromStruct[(c.y0 * W + c.x0)] === 1 || (() => { for (let y = c.y0; y < c.y1; y++) for (let x = c.x0; x < c.x1; x++) if (inkLab[y * W + x] === id && fromStruct[y * W + x]) return true; return false; })();
    if (bh <= lh * 1.5) { for (const piece of splitComp(c, id)) addComp(piece, fs); continue; }
    if (bh > lh * 4.2) continue;
    const ys = cuts(c, id);
    if (!ys) continue;
    for (let k = 0; k + 1 < ys.length; k++) {
      let x0 = W, x1 = -1, y0 = H, y1 = -1, n = 0;
      for (let y = ys[k]; y < ys[k + 1]; y++) for (let x = c.x0; x < c.x1; x++) if (inkLab[y * W + x] === id) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (n >= 3) addComp({ x0, y0, x1: x1 + 1, y1: y1 + 1, n }, fs);
    }
  }
  // paper with lettering on it → lines → words
  const words = [];
  let region = 0;
  for (let id = 1; id < paperInfo.length; id++) {
    const L = paperInfo[id];
    if (L.comps.length < 2) continue;
    const meanLum = L.comps.reduce((a, c) => a + c.mean, 0) / L.comps.length;
    const meanCh = L.comps.reduce((a, c) => a + c.ch, 0) / L.comps.length;
    const white = meanLum >= 205 && meanCh <= 24; // a bubble (pale skin and cream are not white enough); anything else (a yellow caption box, a bright part of the drawing) must prove itself
    if (!white && L.comps.length < 5) continue;
    if (white && L.comps.length < 3 && L.n < lh * lh * 20) continue; // two letters: only on bubble-sized paper
    const comps = L.comps.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
    const lines = [];
    for (const c of comps) {
      const cy = (c.y0 + c.y1) / 2;
      let ln = null;
      for (const l of lines) if (Math.abs(l.cy - cy) <= lh * 0.55) { ln = l; break; }
      if (!ln) { ln = { cy, items: [] }; lines.push(ln); }
      ln.items.push(c);
      ln.cy = ln.items.reduce((a, b) => a + (b.y0 + b.y1) / 2, 0) / ln.items.length;
    }
    // which lines are believed
    const good = lines.filter((ln) => {
      // a line made only of pieces peeled off an outline is the outline, not lettering: letters that touched it stand in a line with other letters
      if (ln.items.every((c) => c.fs)) return false;
      if (white) return ln.items.length >= 2 || !ln.items[0].fs;
      // on a coloured ground a line needs at least three solid letters of one size standing on one baseline, on a flat ground
      const big = ln.items.filter((c) => c.y1 - c.y0 >= lh * 0.5 && c.std <= 14 && c.share >= 0.6 && c.n / ((c.x1 - c.x0) * (c.y1 - c.y0)) >= 0.25 && (c.x1 - c.x0) <= (c.y1 - c.y0) * 2.6);
      if (big.length < 3) return false;
      const hs = big.map((c) => c.y1 - c.y0);
      if (Math.max(...hs) / Math.min(...hs) > 1.7) return false;
      const med = (arr) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)];
      const top = med(big.map((c) => c.y0)), bot = med(big.map((c) => c.y1));
      return big.filter((c) => Math.abs(c.y0 - top) <= lh * 0.25 && Math.abs(c.y1 - bot) <= lh * 0.25).length >= 3;
    });
    if (!good.some((l) => l.items.length >= 2)) continue;
    region++;
    for (const ln of good) {
      ln.items.sort((a, b) => a.x0 - b.x0);
      const lineWords = [];
      let cur = null;
      for (const c of ln.items) {
        const small = c.y1 - c.y0 < lh * 0.55; // a comma, a dot, an apostrophe: sticks to the word before it
        if (cur && c.x0 - cur.x1 <= lh * (small ? 0.4 : 0.22)) {
          cur.x0 = Math.min(cur.x0, c.x0); cur.y0 = Math.min(cur.y0, c.y0); cur.x1 = Math.max(cur.x1, c.x1); cur.y1 = Math.max(cur.y1, c.y1); cur.k++; cur.n += c.n; cur.fs = cur.fs || c.fs;
        } else {
          if (cur) lineWords.push(cur);
          cur = { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, k: 1, n: c.n, fs: c.fs, region, firstSmall: c.y1 - c.y0 < lh * 0.8 && c.y1 <= ln.cy + lh * 0.1 };
        }
      }
      if (cur) lineWords.push(cur);
      // Two words whose letters overlap in x (the italic tail of one over the start of the next) were joined by the gaps between boxes. The
      // ink itself still has a few empty columns between them: cut a joined group there (never inside a word, where no such valley exists)
      const cutAtValleys = (w) => {
        const wd = w.x1 - w.x0;
        if (wd <= lh * 2.5 || w.k < 2) return [w];
        const cols = new Int32Array(wd);
        for (let y = Math.floor(w.y0); y < Math.ceil(w.y1); y++) for (let x = w.x0; x < w.x1; x++) if (ink[y * W + x]) cols[x - w.x0]++;
        const nz = Array.from(cols).filter((v) => v > 0).sort((a, b) => a - b);
        if (nz.length < 8) return [w];
        const med = nz[nz.length >> 1];
        const thr = Math.max(1, Math.floor(med * 0.2));
        const minGap = Math.max(3, Math.round(lh * 0.2)); // as wide as a word gap: never a gap between the letters of one word
        const minSide = Math.max(2, Math.round(lh * 0.6));
        let best = -1, bestLen = 0, run = -1;
        for (let x = minSide; x <= wd - minSide; x++) {
          if (cols[x] <= thr) { if (run < 0) run = x; const len = x - run + 1; if (len > bestLen) { bestLen = len; best = run + (len >> 1); } } else run = -1;
        }
        if (best < 0 || bestLen < minGap) return [w];
        const cut = w.x0 + best;
        const mine = ln.items.filter((c) => (c.x0 + c.x1) / 2 >= w.x0 && (c.x0 + c.x1) / 2 <= w.x1);
        const part = (xa, xb) => {
          const cs = mine.filter((c) => (c.x0 + c.x1) / 2 >= xa && (c.x0 + c.x1) / 2 < xb);
          if (!cs.length) return null;
          return { x0: Math.min(...cs.map((c) => c.x0)), y0: Math.min(...cs.map((c) => c.y0)), x1: Math.max(...cs.map((c) => c.x1)), y1: Math.max(...cs.map((c) => c.y1)), k: cs.length, n: cs.reduce((a, c) => a + c.n, 0), fs: cs.some((c) => c.fs), region, firstSmall: false };
        };
        const L = part(w.x0, cut), R = part(cut, w.x1 + 1);
        if (!L || !R) return [w];
        L.firstSmall = w.firstSmall;
        return [...cutAtValleys(L), ...cutAtValleys(R)];
      };
      for (let i = lineWords.length - 1; i >= 0; i--) { const parts = cutAtValleys(lineWords[i]); if (parts.length > 1) lineWords.splice(i, 1, ...parts); }
      // a contraction ("THAT'S", "I'LL", "YOU'RE"): the part after the apostrophe starts with a small mark high on the line and has at most
      // two letters; it belongs to the word before it
      for (const w of lineWords) {
        const prev = words.length && words[words.length - 1].region === region && words[words.length - 1].lineKey === ln ? words[words.length - 1] : null;
        if (prev && w.firstSmall && w.k <= 3 && w.x0 - prev.x1 <= lh * 0.7) {
          prev.x1 = Math.max(prev.x1, w.x1); prev.y0 = Math.min(prev.y0, w.y0); prev.y1 = Math.max(prev.y1, w.y1); prev.k += w.k; prev.n += w.n; prev.fs = prev.fs || w.fs;
        } else { w.lineKey = ln; words.push(w); }
      }
    }
  }
  return words
    .filter((w) => {
      const fill = w.n / Math.max(1, (w.x1 - w.x0) * (w.y1 - w.y0));
      if (fill < 0.14) return false; // a thin diagonal line (speed lines, hair) is no letter
      if (w.k === 1 && (w.y1 - w.y0) < lh * 0.75) return false; // a speck on its own is no word
      if (w.k === 1 && fill < 0.3) return false; // a single thin stroke (a piece of a bubble's tail, a line of the drawing) is no letter
      if (w.fs && (w.y1 - w.y0 > lh * 1.35 || w.y1 - w.y0 < lh * 0.6 || fill < 0.25)) return false; // a piece of an outline is not letter-shaped
      // a letter that touched the outline stands in a word with other letters; a single small piece on its own is the outline
      if (w.fs && w.k === 1 && !((w.x1 - w.x0) >= lh * 0.28 && (w.y1 - w.y0) >= lh * 0.8 && fill >= 0.4)) return false;
      return true;
    })
    .map((w) => {
      const fill = w.n / Math.max(1, (w.x1 - w.x0) * (w.y1 - w.y0));
      // a word that touched the outline lost the width of the peeled line at the touching end: give it back
      const pad = w.fs ? peelPad : 0;
      return { x0: Math.max(0, w.x0 - pad), y0: w.y0, x1: Math.min(W, w.x1 + pad), y1: w.y1, region: w.region, fill, fs: !!w.fs, narrow: w.k === 1 && (w.x1 - w.x0) <= (w.y1 - w.y0) * 0.95 && fill >= 0.4 };
    });
}

/**
 * Splits the boxes of one piece of paper (already in reading order, see readingOrder) into separate sentences: a new unit starts when the
 * next line is more than ~one line away below, or when two words on the same line are far apart (two bubbles, two caption boxes).
 * Returns an array parallel to `order` with the unit number of each box.
 */
export function splitReadingGroups(boxes, order, lh) {
  const ids = [];
  let gid = 0;
  let prev = null;
  let lineBottom = -Infinity;
  for (const i of order) {
    const b = boxes[i];
    if (prev) {
      const sameLine = Math.abs((b.y0 + b.y1) / 2 - (prev.y0 + prev.y1) / 2) <= lh * 0.55;
      if (sameLine) { if (b.x0 - prev.x1 > lh * 2.5) gid++; }
      else if (b.y0 - lineBottom > lh * 0.9) gid++;
    }
    if (!prev || Math.abs((b.y0 + b.y1) / 2 - (prev.y0 + prev.y1) / 2) > lh * 0.55) lineBottom = b.y1; else lineBottom = Math.max(lineBottom, b.y1);
    ids.push(gid);
    prev = b;
  }
  return ids;
}

/** The boxes in reading order: line by line (top to bottom), each line left to right. Returns the indices. */
export function readingOrder(boxes, lh) {
  const idx = boxes.map((_, i) => i).sort((a, b) => (boxes[a].y0 + boxes[a].y1) - (boxes[b].y0 + boxes[b].y1));
  const lines = [];
  for (const i of idx) {
    const cy = (boxes[i].y0 + boxes[i].y1) / 2;
    let ln = null;
    for (const l of lines) if (Math.abs(l.cy - cy) <= lh * 0.55) { ln = l; break; }
    if (!ln) { ln = { cy, items: [] }; lines.push(ln); }
    ln.items.push(i);
    ln.cy = ln.items.reduce((a, k) => a + (boxes[k].y0 + boxes[k].y1) / 2, 0) / ln.items.length;
  }
  lines.sort((a, b) => a.cy - b.cy);
  return lines.flatMap((l) => l.items.sort((a, b) => boxes[a].x0 - boxes[b].x0));
}

/**
 * The sentence a word belongs to: `texts` are the words of one bubble in reading order (null = not read yet), `idx` the tapped one.
 * Returns { tok, tokens, tokenIndex, content } like tapWordFromLine, or null when that word has no text.
 */
export function tokenContext(texts, idx) {
  if (texts[idx] == null) return null;
  let content = "";
  let off = 0;
  texts.forEach((t, i) => {
    if (t == null) return;
    if (content) content += " ";
    if (i === idx) off = content.length;
    content += straighten(t);
  });
  const own = straighten(texts[idx]);
  const tokens = content.match(COMIC_WORD_TOKEN_RE) || [];
  let pos = 0;
  const starts = tokens.map((t) => { const p = pos; pos += t.length; return p; });
  let tokenIndex = -1;
  for (let i = 0; i < tokens.length; i++) if (isTappableToken(tokens[i]) && starts[i] >= off && starts[i] < off + own.length) { tokenIndex = i; break; }
  if (tokenIndex < 0) return null;
  const tok = /[A-Za-z]/.test(tokens[tokenIndex]) ? tokens[tokenIndex] : tokens[tokenIndex].replace(/[^0-9]/g, "");
  return { tok, tokens, tokenIndex, content };
}

/**
 * One segmentation of a picture. A quick pass over the whole picture finds the bubbles and their words; then every bubble is looked at
 * again in a small window of its own with the outline peeled off (the expensive part), so that a letter touching the outline keeps its
 * place in its word. The window's words replace the bubble's words when the window found at least as many.
 */
function segmentOnce(img, lh) {
  // Two readings of the ink: the fixed limit (bold lettering stays apart) and the paper-relative one (thin lettering stays whole, but bold
  // lettering gets fatter and melts together). For every bubble the reading whose words look more like words wins.
  const qa = segmentCore(img, lh, false, false);
  const qb = segmentCore(img, lh, false, true);
  const { width: W, height: H, data } = img;
  const regions = [];
  [[qa, "A"], [qb, "B"]].forEach(([list, mode]) => {
    const m = new Map();
    list.forEach((w) => { if (!m.has(w.region)) m.set(w.region, []); m.get(w.region).push(w); });
    m.forEach((ws) => {
      regions.push({ mode, ws, x0: Math.min(...ws.map((w) => w.x0)), y0: Math.min(...ws.map((w) => w.y0)), x1: Math.max(...ws.map((w) => w.x1)), y1: Math.max(...ws.map((w) => w.y1)) });
    });
  });
  if (!regions.length) return [];
  // how word-like a set of boxes is: right height, not a melted giant, not a fragment
  const score = (ws) => ws.reduce((n, w) => {
    const h = w.y1 - w.y0, wd = w.x1 - w.x0;
    return n + (h >= lh * 0.7 && h <= lh * 1.45 && wd <= lh * 9 && wd >= lh * 0.3 ? 1 : -1);
  }, 0);
  const par = regions.map((_, i) => i);
  const find = (i) => (par[i] === i ? i : (par[i] = find(par[i])));
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i], b = regions[j];
      if (a.mode === b.mode) continue;
      const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), t = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      if (w <= 0 || t <= 0) continue;
      if (w * t >= 0.3 * Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0))) par[find(j)] = find(i);
    }
  }
  const groups = new Map();
  regions.forEach((r, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); });
  const chosen = [];
  groups.forEach((rs) => {
    const A = rs.filter((r) => r.mode === "A").flatMap((r) => r.ws);
    const B = rs.filter((r) => r.mode === "B").flatMap((r) => r.ws);
    const sa = score(A), sb = score(B);
    // the looser reading wins only when clearly better (it is the one that can invent words); on its own it needs real evidence
    if (A.length && (sa >= sb || !B.length)) chosen.push({ ws: A, mode: false });
    else if (B.length && (A.length ? sb > sa : sb >= 3)) chosen.push({ ws: B, mode: true });
  });
  const out = [];
  let next = 1;
  chosen.forEach(({ ws, mode }) => {
    // the same bubbles again in a small window of their own, with the outline peeled off (the expensive part)
    const byRegion = new Map();
    ws.forEach((w) => { if (!byRegion.has(w.region)) byRegion.set(w.region, []); byRegion.get(w.region).push(w); });
    byRegion.forEach((rw) => {
      const x0 = Math.min(...rw.map((w) => w.x0)), y0 = Math.min(...rw.map((w) => w.y0));
      const x1 = Math.max(...rw.map((w) => w.x1)), y1 = Math.max(...rw.map((w) => w.y1));
      const pad = Math.ceil(lh * 1.6);
      const cx0 = Math.max(0, Math.floor(x0 - pad)), cy0 = Math.max(0, Math.floor(y0 - pad));
      const cx1 = Math.min(W, Math.ceil(x1 + pad)), cy1 = Math.min(H, Math.ceil(y1 + pad));
      const cw = cx1 - cx0, ch = cy1 - cy0;
      const sub = new Uint8ClampedArray(cw * ch * 4);
      for (let y = 0; y < ch; y++) sub.set(data.subarray(((cy0 + y) * W + cx0) * 4, ((cy0 + y) * W + cx0 + cw) * 4), y * cw * 4);
      const fine = segmentCore({ width: cw, height: ch, data: sub }, lh, true, mode);
      const mine = fine.filter((w) => {
        const mx = cx0 + (w.x0 + w.x1) / 2, my = cy0 + (w.y0 + w.y1) / 2;
        return mx >= x0 - lh * 0.8 && mx <= x1 + lh * 0.8 && my >= y0 - lh * 0.8 && my <= y1 + lh * 0.8;
      });
      const use = mine.length >= rw.length ? mine.map((w) => ({ ...w, x0: w.x0 + cx0, x1: w.x1 + cx0, y0: w.y0 + cy0, y1: w.y1 + cy0 })) : rw;
      const id = next++;
      use.forEach((w) => out.push({ ...w, region: id }));
    });
  });
  return out;
}

/**
 * The height of a capital letter in this picture, found from the picture itself and nothing else (the stored words' boxes are often
 * loose or wrong, and a wrong height makes every word merge into a giant box). Each candidate height is tried with a quick segmentation;
 * the right one is the one whose words are the size it assumed: with a height that is too big, words melt into huge boxes, with one that
 * is too small the letters are too tall to be letters, and in both cases few words come out the size the candidate expects.
 * Returns 0 when nothing in the picture looks like lettering.
 */
export function estimateLetterHeight(img, seed) {
  const maxLh = Math.max(14, Math.min(img.height * 0.12, 90));
  const cands = new Set();
  for (let v = 8; v <= maxLh; v *= 1.3) cands.add(Math.round(v));
  if (seed > 6 && seed <= maxLh * 1.5) cands.add(Math.round(seed));
  const scored = [];
  // a half-size copy for the candidates of 12 px and up: four times fewer pixels, and the letters are still 6 px or more
  let half = null;
  const halfOf = () => {
    if (half) return half;
    const W2 = img.width >> 1, H2 = img.height >> 1;
    const d = new Uint8ClampedArray(W2 * H2 * 4);
    for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
      const o = ((2 * y) * img.width + 2 * x) * 4, o2 = o + img.width * 4, q = (y * W2 + x) * 4;
      for (let k = 0; k < 3; k++) d[q + k] = (img.data[o + k] + img.data[o + 4 + k] + img.data[o2 + k] + img.data[o2 + 4 + k]) >> 2;
      d[q + 3] = 255;
    }
    half = { width: W2, height: H2, data: d };
    return half;
  };
  for (const c of [...cands].sort((a, b) => a - b)) {
    const useHalf = c >= 12 && img.width >= 200 && img.height >= 200;
    let best = -Infinity;
    for (const adaptive of [false, true]) { // bold lettering is judged with the fixed limit, thin lettering with the paper-relative one
      const ws = useHalf ? segmentCore(halfOf(), Math.max(6, Math.round(c / 2)), false, adaptive) : segmentCore(img, c, false, adaptive);
      let score = 0;
      for (const w0 of ws) {
        const w = useHalf ? { x0: w0.x0 * 2, x1: w0.x1 * 2, y0: w0.y0 * 2, y1: w0.y1 * 2 } : w0;
        const r = (w.y1 - w.y0) / c;
        if (r >= 0.72 && r <= 1.35) score += 1 + Math.min(2, (w.x1 - w.x0) / c / 4);
        else score -= 0.5;
      }
      if (score > best) best = score;
    }
    scored.push([c, best]);
  }
  const top = Math.max(0, ...scored.map((x) => x[1]));
  if (top < 3) return 0;
  // near-equal scores: the larger height (a too-small candidate scores a little on fragments of real letters)
  return Math.max(...scored.filter((x) => x[1] >= top * 0.9).map((x) => x[0]));
}

/**
 * segmentOnce with the letter height measured from the picture itself: without a guess (or with a guess of 0) the height is estimated
 * (estimateLetterHeight); a guess is only a hint for where to look. When the words it finds are clearly taller or shorter than the height
 * that was used, the picture is segmented again with the measured height. `result.lh` is the height that was used.
 */
export function segmentTextWords(img, lhGuess) {
  let lh = estimateLetterHeight(img, lhGuess) || Math.max(6, lhGuess || Math.round(img.height * 0.03));
  let words = segmentOnce(img, lh);
  // a height that is far off finds nothing: try other sizes until there is text
  for (const f of [2, 0.5, 3.5, 0.3, 0.15]) {
    if (words.length >= 3) break;
    const cand = Math.max(6, Math.round(lh * f));
    const w2 = segmentOnce(img, cand);
    if (w2.length >= 3) { words = w2; lh = cand; }
  }
  const hs = words.filter((w) => !w.narrow && w.x1 - w.x0 > (w.y1 - w.y0) * 1.2).map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  if (hs.length >= 4) {
    const med = hs[Math.floor(hs.length / 2)];
    if (Math.abs(med / lh - 1) > 0.2) { lh = Math.max(6, med); words = segmentOnce(img, lh); }
  }
  words.lh = lh;
  return words;
}

/**
 * The tight box of the ink inside a loose box (a stored word's OCR box is usually bigger than the word). The ink limit follows the paper
 * brightness inside the box (see printedShare). Returns { x0, y0, x1, y1 } inside the given box, or null when there is no ink in it.
 */
export function snapBoxToInk(img, box) {
  const { width: W, height: H, data } = img;
  const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W, Math.ceil(box.x1));
  const y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H, Math.ceil(box.y1));
  if (x1 <= x0 || y1 <= y0) return null;
  const hist = new Int32Array(256);
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * W + x) * 4; hist[Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2])]++; n++; }
  let acc = 0, bg = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.9) { bg = v; break; } }
  const thr = Math.max(115, Math.min(185, bg - 60));
  let a = W, b = H, c = -1, d = -1, cnt = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * W + x) * 4;
      const r = data[p], g = data[p + 1], bl = data[p + 2];
      if (0.299 * r + 0.587 * g + 0.114 * bl < thr && Math.max(r, g, bl) - Math.min(r, g, bl) <= 70) { cnt++; if (x < a) a = x; if (x > c) c = x; if (y < b) b = y; if (y > d) d = y; }
    }
  }
  return cnt >= 3 ? { x0: a, y0: b, x1: c + 1, y1: d + 1 } : null;
}

/**
 * Everything the analysis of ONE panel needs from its pixels, in one pure function so that it can run on a worker thread (the app keeps the
 * screen responsive while a page is read) or, when no worker is available, right on the main thread — the very same code either way.
 *   idata: the panel's pixels; work: the same enlarged `up` times for small lettering (null when up is 1); hints: the stored words' boxes
 *   (in panel pixels, each { tok, x0, y0, x1, y1, bi }); panelH: the panel's height in pixels.
 * Returns { merged, lh }: the word boxes (see mergeBlobsAndHints) and the letter height in panel pixels.
 */
export function analysePanelPixels({ idata, work, up, hints, panelH }) {
  const w0 = work || idata;
  const wordsUp = segmentTextWords(w0, 0);
  const words = up > 1 ? wordsUp.map((w) => ({ ...w, x0: w.x0 / up, y0: w.y0 / up, x1: w.x1 / up, y1: w.y1 / up })) : wordsUp;
  const lh = (wordsUp.lh || panelH * 0.03 * up) / up;
  // the stored words, made fit to join the boxes found from the ink: giants dropped, boxes snapped to their ink, hatching read as a word dropped
  const snapped = [];
  for (const h of hints) {
    if (h.y1 - h.y0 > lh * 2.4 || h.x1 - h.x0 > lh * 12) continue;
    const sb = snapBoxToInk(idata, h);
    if (sb) snapped.push({ ...h, ...sb, text: h.tok, conf: 70 });
  }
  const hintsOk = dropWordsOnArt(idata, snapped);
  // zero loss: every box found from the ink and every stored word that the ink search missed
  const merged = mergeBlobsAndHints(words, hintsOk, lh);
  return { merged, lh };
}

/**
 * Puts the two sources of word boxes together so that NO word is lost and none is doubled:
 *   blobs: boxes found from the ink (tight, but a thin or blurred word may come out in pieces, or not at all),
 *   hints: the stored words (each one word, with its text, but boxes that are loose and a text that may be misread), already validated.
 *  - a hint and one blob of about the same place and size are the same word: the blob's tight box carries the hint's text;
 *  - several blobs inside one single-word hint, close together, are pieces of that word: the hint's box replaces them;
 *  - blobs inside a hint with a real word gap between them are two words the import had glued: the blobs win;
 *  - a hint no blob touches is a word the ink search missed: it stays, with its own box.
 * Returns [{ x0, y0, x1, y1, region, hint, from, narrow }] (region: the blob region it belongs to, or "h<n>" when none).
 */
export function mergeBlobsAndHints(blobs, hints, lh) {
  const area = (b) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
  const inter = (a, b) => { const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), t = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0); return w > 0 && t > 0 ? w * t : 0; };
  const iou = (a, b) => { const i = inter(a, b); return i ? i / (area(a) + area(b) - i) : 0; };
  const dropped = new Set();
  const paired = new Map(); // blob -> hint text
  const hintBoxes = [];
  const sane = (hints || []).filter((h) => h.y1 - h.y0 <= lh * 2.4 && h.x1 - h.x0 <= lh * 12 && h.x1 > h.x0 && h.y1 > h.y0);
  for (const h of sane) {
    const ha = area(h);
    const inside = blobs.filter((b) => !dropped.has(b) && inter(b, h) >= 0.65 * area(b));
    const touching = blobs.filter((b) => !dropped.has(b) && iou(b, h) >= 0.35);
    const free = blobs.filter((b) => !dropped.has(b) && inter(b, h) > 0);
    const text = String(h.tok || "");
    const letters = (text.match(/[A-Za-z0-9]/g) || []).length || 1;
    const wordSized = (h.x1 - h.x0) / letters >= lh * 0.35 && (h.x1 - h.x0) / letters <= lh * 1.3;
    // a blob that matches the stored box well IS that word, even when the stored box is loose and other blobs lie inside it (a box that
    // took in the line above): the other blobs stay words of their own
    const bestBlob = touching.slice().sort((a, b) => iou(b, h) - iou(a, h))[0];
    if (bestBlob && iou(bestBlob, h) >= 0.4 && area(bestBlob) >= 0.4 * ha && area(bestBlob) <= 2.5 * ha && !paired.has(bestBlob)) {
      paired.set(bestBlob, text);
      continue;
    }
    if (touching.length === 1 && inside.length <= 1 && area(touching[0]) >= 0.4 * ha && area(touching[0]) <= 2.5 * ha && !paired.has(touching[0])) {
      paired.set(touching[0], text); // the same word
      continue;
    }
    if (inside.length >= 1 && wordSized && h.y1 - h.y0 <= lh * 1.8) {
      const sorted = inside.slice().sort((a, b) => a.x0 - b.x0);
      let glued = false;
      for (let i = 1; i < sorted.length; i++) if (sorted[i].x0 - sorted[i - 1].x1 >= lh * 0.55) glued = true;
      if (!glued && !(inside.length === 1 && area(inside[0]) >= 0.55 * ha)) {
        inside.forEach((b) => dropped.add(b)); // pieces of this word
        hintBoxes.push({ x0: h.x0, y0: h.y0, x1: h.x1, y1: h.y1, hint: text, bi: h.bi });
        continue;
      }
      if (!glued && inside.length === 1) { paired.set(inside[0], text); continue; }
      continue; // glued words: the blobs win and this hint is not used
    }
    // the ink search missed this word, or found only a sliver of it (a neighbour's edge): the stored word stays with its own box
    const covered = free.reduce((sum, b) => sum + inter(b, h), 0) / Math.max(1, ha);
    if (covered < 0.5) hintBoxes.push({ x0: h.x0, y0: h.y0, x1: h.x1, y1: h.y1, hint: text, bi: h.bi });
  }
  const out = [];
  for (const b of blobs) {
    if (dropped.has(b)) continue;
    out.push({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, region: b.region, hint: paired.get(b) || null, from: "blob", narrow: !!b.narrow, fill: b.fill });
  }
  const placed = [];
  for (const hb of hintBoxes) {
    if (placed.some((p) => iou(p, hb) > 0.5)) continue; // one word, one box
    placed.push(hb);
    const cx = (hb.x0 + hb.x1) / 2, cy = (hb.y0 + hb.y1) / 2;
    // the sentence it belongs to: the nearest blob (within three letter heights) gives its region
    let near = null, nd = lh * 3;
    for (const o of out) {
      if (o.from !== "blob") continue;
      const d = Math.hypot(Math.max(o.x0 - cx, 0, cx - o.x1), Math.max(o.y0 - cy, 0, cy - o.y1));
      if (d <= nd) { nd = d; near = o; }
    }
    out.push({ ...hb, region: near ? near.region : `h${hb.bi}`, from: "hint", narrow: false, fill: 1 });
  }
  return out;
}

// ── a small English lexicon, to choose between readings of a word ──
/** Decodes the Bloom-filter lexicon of lexicon.js. Returns { has(word) }: 0 = not a word, 1 = a word, 2 = a common word. */
export function makeLexicon(L) {
  const dec = (o) => { const bin = atob(o.b64); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return { m: o.m, bits: a }; };
  const A = dec(L.all), C = dec(L.common), k = L.k;
  const fnv = (s, seed) => { let h = (2166136261 ^ seed) >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
  const test = (o, w) => {
    const h1 = fnv(w, 0x9747b28c), h2 = (fnv(w, 0x85ebca6b) | 1) >>> 0;
    for (let i = 0; i < k; i++) { const pos = (h1 + i * h2) % o.m; if (!(o.bits[pos >> 3] & (1 << (pos & 7)))) return false; }
    return true;
  };
  return { has: (w) => { const s = String(w).toLowerCase(); return /^[a-z]{1,18}$/.test(s) ? (test(C, s) ? 2 : test(A, s) ? 1 : 0) : 0; } };
}

const CONTRACTION_ENDINGS = new Set(["s", "t", "d", "m", "ll", "re", "ve"]);
/** Is this text an English word (letters and apostrophes / hyphens, punctuation around it ignored)? `lex.has` as in makeLexicon. */
export function wordKnown(text, lex) {
  const core = String(text).replace(/[’‘]/g, "'").replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, "").toLowerCase();
  if (!core) return false;
  if (/^[0-9]+$/.test(core)) return true;
  const known = (w) => (w.length === 1 ? w === "a" || w === "i" : lex.has(w) > 0);
  if (core.includes("-")) { const parts = core.split("-"); return parts.every((p) => p && wordKnown(p, lex)); }
  if (core.includes("'")) {
    const i = core.lastIndexOf("'");
    const base = core.slice(0, i), suf = core.slice(i + 1);
    if (!base || !CONTRACTION_ENDINGS.has(suf)) return false;
    return known(base) || (suf === "t" && base.endsWith("n") && known(base.slice(0, -1)));
  }
  return known(core);
}

const CONFUSABLE = new Set(["DP", "DO", "OQ", "OC", "CG", "IL", "IT", "IJ", "LT", "MN", "MH", "NH", "UV", "VY", "EF", "BR", "RP", "SZ", "AR", "TY", "UO"]);
const subCost = (a, b) => (a === b ? 0 : CONFUSABLE.has(a + b) || CONFUSABLE.has(b + a) ? 0.4 : 1.0);
const insCost = (ch) => ("WMILNH".includes(ch) ? 0.4 : 1.0);
const DEL_COST = 0.9;

/**
 * The nearest English word to a misread word, by edit operations weighted by how bold slanted capitals are really misread (D↔P, a lost W
 * or M, I↔L…). Returns { text, cost } (capitals) or null when nothing is near enough (maxCost) — e.g. a name. At most two operations.
 */
export function correctWord(text, lex, maxCost) {
  const w = String(text).toUpperCase();
  if (!/^[A-Z]{3,18}$/.test(w)) return null;
  const known = (s) => s.length >= 2 && lex.has(s) > 0;
  let best = null;
  const consider = (s, cost) => {
    if (!known(s) || cost > maxCost) return;
    const tier = lex.has(s) === 2 ? 0 : 0.01; // a common word is preferred at equal cost
    if (!best || cost + tier < best.cost + best.tier) best = { text: s, cost, tier };
  };
  const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const neighbours = (s, cost, cheapOnly) => {
    const out = [];
    for (let i = 0; i < s.length; i++) {
      if (!cheapOnly || cost + DEL_COST <= maxCost) out.push([s.slice(0, i) + s.slice(i + 1), cost + DEL_COST]);
      for (const ch of ALPHA) {
        if (ch === s[i]) continue;
        const c = cost + subCost(s[i], ch);
        if (c <= maxCost) out.push([s.slice(0, i) + ch + s.slice(i + 1), c]);
      }
    }
    for (let i = 0; i <= s.length; i++) for (const ch of ALPHA) { const c = cost + insCost(ch); if (c <= maxCost) out.push([s.slice(0, i) + ch + s.slice(i), c]); }
    return out;
  };
  const level1 = neighbours(w, 0, false);
  level1.forEach(([s, c]) => consider(s, c));
  for (const [s, c] of level1) {
    if (c + 0.4 > maxCost) continue; // a second operation costs at least 0.4
    for (const [s2, c2] of neighbours(s, c, true)) { if (c2 - c <= 0.4 + 1e-9 || c2 <= maxCost) consider(s2, c2); }
  }
  return best ? { text: best.text, cost: best.cost } : null;
}

/**
 * Chooses the final text of a word from everything known about it:
 *   cands: the readings of the picture [{ text, n (readings that agreed), conf }], hint: the stored word of the import (or null).
 * A word of the lexicon beats one that is not; among words, the readings of the picture win when two or more agree, otherwise the stored
 * word does (its OCR saw a larger picture). When nothing is a word, the nearest word is taken if it is near enough (one confusable letter
 * or a lost W when picture and import agree on the misreading, a bit more when they disagree); otherwise the best reading stays (a name).
 */
export function chooseReading(cands, hint, lex) {
  const list = (cands || []).filter((c) => c && c.text).slice().sort((a, b) => b.n - a.n || b.conf - a.conf);
  const key = (t) => String(t).toUpperCase().replace(/[^A-Z0-9']/g, "");
  const h = hint ? String(hint) : null;
  const known = list.filter((c) => wordKnown(c.text, lex));
  const hintKnown = h && wordKnown(h, lex);
  if (known.length) {
    const top = known[0];
    if (hintKnown && key(h) !== key(top.text) && top.n < 2) return h;
    return top.text;
  }
  if (hintKnown) return h;
  // nothing is a word: correct the likeliest misreading when a word is near
  const top = list[0];
  const agree = !!(top && h && key(top.text) === key(h));
  const maxCost = agree ? 0.5 : 1.2;
  const pool = [];
  if (top) pool.push(top.text);
  if (h && !agree) pool.push(h);
  let best = null;
  for (const t of pool) {
    const m = String(t).match(/^([^A-Za-z]*)([A-Za-z]+)([^A-Za-z]*)$/);
    if (!m) continue;
    const fix = correctWord(m[2], lex, maxCost);
    if (fix && (!best || fix.cost < best.cost)) best = { text: m[1] + fix.text + m[3], cost: fix.cost };
  }
  if (best) return best.text;
  return top ? top.text : h;
}
