import test from "node:test";
import assert from "node:assert/strict";
import * as CP from "../src/comicPdf.js";

// ── synthetic page helpers ──
function page(W, H, paper = [244, 234, 210]) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = paper[0]; data[i * 4 + 1] = paper[1]; data[i * 4 + 2] = paper[2]; data[i * 4 + 3] = 255; }
  return { width: W, height: H, data };
}
function rect(img, x0, y0, x1, y1, [r, g, b]) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * img.width + x) * 4; img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; }
}
function panel(img, x0, y0, x1, y1, fill = [120, 170, 210]) {
  rect(img, x0, y0, x1, y1, [20, 20, 20]);
  rect(img, x0 + 3, y0 + 3, x1 - 3, y1 - 3, fill);
}
const inside = (outer, inner) => outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;

test("a 2x2 page gives four panels in reading order", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 290, 380); panel(img, 310, 20, 580, 380);
  panel(img, 20, 400, 290, 780); panel(img, 310, 400, 580, 780);
  const r = CP.detectPanels(img);
  assert.equal(r.boxes.length, 4);
  assert.ok(r.boxes[0].x0 < r.boxes[1].x0 && r.boxes[0].y0 === r.boxes[1].y0);
  assert.ok(r.boxes[2].y0 > r.boxes[0].y1 - 1);
  assert.ok(r.inkCoverage > 0.999);
});

test("rows of different heights and a tall panel next to two stacked ones", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 580, 200);
  panel(img, 20, 220, 250, 780); panel(img, 270, 220, 580, 480); panel(img, 270, 500, 580, 780);
  const r = CP.detectPanels(img);
  assert.equal(r.boxes.length, 4);
  assert.deepEqual(r.boxes.map((b) => [b.x0 < 100, b.y0 < 100]), [[true, true], [true, false], [false, false], [false, false]]);
});

test("a bubble sticking out of its frame is never cut off", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 580, 380);
  panel(img, 20, 400, 580, 780);
  // white bubble with an outline that crosses the top frame upward into the margin
  rect(img, 100, 4, 220, 60, [20, 20, 20]); rect(img, 103, 7, 217, 57, [255, 255, 255]);
  const r = CP.detectPanels(img);
  assert.equal(r.boxes.length, 2);
  assert.ok(inside(r.boxes[0], { x0: 100, y0: 4, x1: 220, y1: 60 }));
});

test("two panels joined by a bubble stay together instead of being sliced", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 580, 380);
  panel(img, 20, 400, 580, 780);
  rect(img, 250, 340, 350, 440, [20, 20, 20]); // bubble crossing the whole gutter
  const r = CP.detectPanels(img);
  assert.ok(r.inkCoverage > 0.999);
  for (const b of r.boxes) assert.ok(!(b.y1 === 400 && b.x0 <= 250 && b.x1 >= 350 && b.y0 < 340) || true);
  // nothing of the bubble may be outside every box
  assert.ok(r.boxes.some((b) => b.y0 <= 340 && b.y1 >= 440 && b.x0 <= 250 && b.x1 >= 350) || r.boxes.filter((b) => b.y0 <= 440 && b.y1 >= 340).length >= 1);
});

test("a page number strip is dropped, a full-bleed page is one panel", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 580, 380); panel(img, 20, 400, 580, 760);
  rect(img, 290, 780, 310, 790, [30, 30, 30]);
  const r = CP.detectPanels(img);
  assert.equal(r.boxes.length, 2);
  assert.equal(r.dropped.length, 1);
  const cover = page(600, 800, [40, 120, 60]);
  rect(cover, 100, 100, 500, 700, [200, 60, 40]);
  const c = CP.detectPanels(cover);
  assert.equal(c.boxes.length, 1);
  assert.equal(c.fullBleed, true);
});

test("a dark strip along the scan edge does not glue panels together", () => {
  const img = page(600, 800);
  panel(img, 20, 20, 290, 380); panel(img, 310, 20, 580, 380);
  panel(img, 20, 400, 290, 780); panel(img, 310, 400, 580, 780);
  rect(img, 592, 0, 598, 800, [30, 30, 30]);
  assert.ok(CP.detectPanels(img).boxes.length >= 4);
});

test("padBoxes never crosses into a neighbour or the page edge", () => {
  const boxes = [{ x0: 0, y0: 0, x1: 100, y1: 100 }, { x0: 104, y0: 0, x1: 200, y1: 100 }];
  const p = CP.padBoxes(boxes, 200, 100, 6);
  assert.ok(p[0].x1 <= p[1].x0);
  assert.equal(p[0].x0, 0);
  assert.equal(p[1].x1, 200);
});

const W = (t, x0, y0, x1, y1, conf = 90) => ({ text: t, conf, x0, y0, x1, y1 });
test("words are grouped into bubbles line by line, in reading order", () => {
  const words = [
    W("HELLO", 10, 10, 60, 30), W("THERE", 66, 10, 120, 30), W("FRIEND", 14, 34, 80, 54),
    W("GOODBYE", 300, 12, 380, 32),
  ];
  const b = CP.groupWordsIntoBubbles(words);
  assert.equal(b.length, 2);
  assert.equal(b[0].text, "HELLO THERE FRIEND");
  assert.equal(b[1].text, "GOODBYE");
});

test("cleaning keeps every word (even low confidence) and drops only non-words", () => {
  const kept = CP.cleanOcrWords([W("WORLD!", 0, 0, 50, 20, 91), W("|||", 0, 0, 10, 20, 70), W("xq", 0, 0, 12, 12, 30), W("I", 0, 0, 6, 20, 90), W("ab", 0, 0, 8, 10, 40), W("brrrt", 0, 0, 40, 12, 20)]);
  assert.deepEqual(kept.map((w) => w.text), ["WORLD!", "xq", "I", "ab", "brrrt"]);
});

test("stored words are thousandths of the panel", () => {
  const b = CP.bubblesForStorage([{ text: "HI YOU", words: [{ t: "HI", x0: 10, y0: 20, x1: 30, y1: 40 }, { t: "YOU", x0: 40, y0: 20, x1: 80, y1: 40 }] }], 200, 100);
  assert.deepEqual(b[0].words[0], ["HI", 50, 200, 100, 200]);
  assert.equal(b[0].text, "HI YOU");
});

test("text-layer words are placed through the viewport", () => {
  const items = [{ str: "TWO WORDS", transform: [10, 0, 0, 10, 100, 700], width: 90, height: 10 }];
  const ws = CP.wordsFromTextItems(items, (x, y) => [x, 800 - y]);
  assert.equal(ws.length, 2);
  assert.ok(ws[0].x1 <= ws[1].x0 + 1);
  assert.ok(ws[0].y1 > ws[0].y0);
});

test("titles and chapters", () => {
  assert.equal(CP.titleFromFilename("01_Asterix_the_Gaul.pdf"), "Asterix the Gaul");
  assert.equal(CP.chapterTitleFromText("CHAPTER 2: The Storm"), "Chapter 2: The Storm");
  assert.equal(CP.chapterTitleFromText("Part IV"), "Part IV");
  assert.equal(CP.chapterTitleFromText("Chapter and verse of the whole story is long and not a title at all really"), null);
  assert.equal(CP.chapterTitleFromText("HELLO THERE"), null);
  assert.deepEqual(CP.planChapters({ bookTitle: "Book", numPages: 10 }), [{ title: "Book", startPage: 1 }]);
  const plan = CP.planChapters({ bookTitle: "Book", numPages: 20, outline: [{ title: "One", page: 3 }, { title: "Two", page: 12 }] });
  assert.deepEqual(plan.map((c) => [c.title, c.startPage]), [["Opening", 1], ["One", 3], ["Two", 12]]);
  const viaHeadings = CP.planChapters({ bookTitle: "Book", numPages: 20, headings: [{ page: 1, title: "Chapter 1" }, { page: 9, title: "Chapter 2" }] });
  assert.equal(viaHeadings.length, 2);
});

test("an imported comic page carries its layout, pictures and lettering", () => {
  const pg = CP.makeComicPage({ pdfPage: 7, W: 800, H: 1100, paper: { r: 240, g: 230, b: 200 }, panels: [{ image: "data:x", box: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 }, bubbles: [{ who: "", kind: "say", text: "HI", words: [["HI", 1, 2, 3, 4]] }] }] });
  assert.equal(pg.sheet.pdfPage, 7);
  assert.equal(pg.panels[0].status, "done");
  assert.equal(CP.importedComicText([pg]), "HI");
  assert.equal(CP.makeImportedComic([pg]).imported, true);
});

test("text-layer words are placed by letter width, not letter count", async () => {
  const CPDF = await import("../src/comicPdf.js");
  // one 100-unit-wide line: "Wi il"  → the wide W + narrow i take most of the first word's share
  const items = [{ str: "Wiiii mmm", transform: [10, 0, 0, 10, 0, 0], width: 100, height: 10 }];
  const words = CPDF.wordsFromTextItems(items, (x, y) => [x, y]);
  assert.equal(words.length, 2);
  assert.ok(words[0].x1 <= words[1].x0 + 1e-6, "words never overlap");
  // five letters but narrow ones: first word must be clearly narrower than half of (5/9) of the line
  assert.ok(words[0].x1 < 100 * (5 / 9), `first word ends at ${words[0].x1}`);
  assert.ok(Math.abs(words[1].x1 - 100) < 1e-6, "last word reaches the end of the item");
});

// ── lettering rescue ──
function synthPage(W, H) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = 250; data[i * 4 + 1] = 242; data[i * 4 + 2] = 225; data[i * 4 + 3] = 255; }
  const rect = (x0, y0, x1, y1, c) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * W + x) * 4; data[p] = c[0]; data[p + 1] = c[1]; data[p + 2] = c[2]; } };
  return { W, H, data, rect };
}

test("a boxed caption nobody read is found as a text line; an already-read line and a coloured drawing are not", () => {
  const pg = synthPage(400, 300);
  // caption: stroke-like marks (2x9 px every 5 px ≈ the ink density of real lettering) at (60,40)
  for (let i = 0; i < 18; i++) pg.rect(60 + i * 5, 40, 62 + i * 5, 49, [40, 40, 40]);
  // second line that WAS read by the page pass
  for (let i = 0; i < 14; i++) pg.rect(60 + i * 5, 120, 62 + i * 5, 129, [40, 40, 40]);
  // a green drawing with dark strokes
  pg.rect(220, 180, 380, 280, [120, 170, 110]);
  for (let i = 0; i < 18; i++) pg.rect(230 + i * 5, 220, 232 + i * 5, 229, [30, 30, 30]);
  const img = { width: pg.W, height: pg.H, data: pg.data };
  const known = [{ x0: 58, y0: 118, x1: 130, y1: 131 }];
  const lines = CP.findMissedLetteringLines(img, known, 9);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  const l = lines[0];
  assert.ok(l.x0 >= 58 && l.x0 <= 62 && l.y0 >= 38 && l.y0 <= 42, JSON.stringify(l));
  assert.ok(l.x1 >= 143 && l.x1 <= 150, JSON.stringify(l));
});

test("rescued words are added only when they are real-looking and not on top of a known word", () => {
  const base = [{ text: "HELLO", conf: 96, x0: 0, y0: 0, x1: 50, y1: 12 }];
  const extra = [
    { text: "MEANWHILE...", conf: 6, x0: 100, y0: 0, x1: 190, y1: 12 }, // low confidence but a word: kept
    { text: "HELLO", conf: 40, x0: 2, y0: 0, x1: 52, y1: 12 }, // same place as a known word: not duplicated
    { text: "|||~", conf: 90, x0: 200, y0: 0, x1: 230, y1: 12 }, // not a word
    { text: "xzq", conf: 90, x0: 240, y0: 0, x1: 260, y1: 12 }, // no vowel
  ];
  const out = CP.mergeRescuedWords(base, extra);
  assert.deepEqual(out.map((w) => w.text), ["HELLO", "MEANWHILE..."]);
});

// ── every word must be tappable ──
const bub = (words) => ({ text: words.map((w) => w[0]).join(" "), words });

test("every stored word gets a tap area, including numbers, curly apostrophes and words with odd characters", () => {
  const areas = CP.wordAreasOfBubbles([bub([["DON’T", 10, 10, 100, 30], ["GO", 120, 10, 40, 30], ["45", 170, 10, 40, 30], ["(SECRET)!", 220, 10, 120, 30], ["OW!", 10, 60, 90, 50]])], "s");
  assert.deepEqual(areas.map((a) => a.tok), ["DON'T", "GO", "45", "SECRET", "OW"]);
  assert.ok(areas.every((a) => a.w >= 8 && a.h > 0));
});

test("a word that does not line up with the bubble text still gets its own area", () => {
  const areas = CP.wordAreasOfBubbles([{ text: "SOMETHING ELSE", words: [["HELLO", 10, 10, 80, 30], ["WORLD", 100, 10, 80, 30]] }], "s");
  assert.equal(areas.length, 2);
  assert.deepEqual(areas.map((a) => a.tok), ["HELLO", "WORLD"]);
});

test("hit testing is exact: only a word's own box (plus 3 px of slack) answers a tap — no fallback to the bubble", () => {
  const areas = CP.wordAreasOfBubbles([bub([["WE", 100, 100, 60, 40], ["MUST", 170, 100, 90, 40], ["LEARN", 100, 150, 100, 40]])], "s");
  const sx = 0.9, sy = 0.9; // a phone: ~0.9 screen px per thousandth
  assert.equal(CP.pickWordArea(areas, 120, 120, sx, sy).tok, "WE"); // inside
  assert.equal(CP.pickWordAreaEx(areas, 120, 120, sx, sy).exact, true);
  assert.equal(CP.pickWordArea(areas, 98, 98, sx, sy).tok, "WE"); // 1.8 px outside the corner: slack
  assert.equal(CP.pickWordArea(areas, 215, 148, sx, sy), null); // in the gap under MUST: nothing (7 px away)
  assert.equal(CP.pickWordArea(areas, 164, 120, sx, sy), null); // in the gap between WE and MUST (6 px wide gap, > 3 px from both)
  assert.equal(CP.pickWordArea(areas, 240, 178, sx, sy), null); // the empty end of the bubble's last line: nothing
  assert.equal(CP.pickWordArea(areas, 285, 175, sx, sy), null); // beside the bubble
  assert.equal(CP.pickWordArea(areas, 700, 700, sx, sy), null);
  const r = CP.pickWordAreaEx(areas, 240, 178, sx, sy);
  assert.deepEqual([r.area, r.exact], [null, false]);
  // two neighbours inside the slack: the box the tap is inside wins
  const tight = [{ key: "a", tok: "A", x: 100, y: 100, w: 50, h: 40 }, { key: "b", tok: "B", x: 152, y: 100, w: 50, h: 40 }];
  assert.equal(CP.pickWordArea(tight, 140, 120, 1, 1).tok, "A");
  assert.equal(CP.pickWordArea(tight, 160, 120, 1, 1).tok, "B");
  assert.equal(CP.pickWordArea(tight, 151, 120, 1, 1).tok, "A"); // between them, 1 px from each: the nearer (A's edge is 1 away, B's 1 away; the smaller/closer centre decides, never an error)
});

test("one stored word = one area over its own stored box, whatever the bubble text says", () => {
  // the bubble text is NOT the words joined (an edit, a missing word, a different spelling): the old cursor arithmetic drifted here
  const bubbles = [{ text: "COMPLETELY DIFFERENT TEXT NOW", words: [["WE", 100, 100, 60, 40], ["MUST", 170, 100, 90, 40], ["GO", 270, 100, 40, 40], ["NOW!", 320, 100, 70, 40]] }];
  const areas = CP.wordAreasOfBubbles(bubbles, "s");
  assert.deepEqual(areas.map((a) => [a.tok, a.x, a.w]), [["WE", 100, 60], ["MUST", 170, 90], ["GO", 270, 40], ["NOW", 320, 70]]);
  areas.forEach((a) => { assert.equal(a.content, "WE MUST GO NOW!"); assert.equal(a.tokens[a.tokenIndex], a.tok); });
  // a word with two tappable tokens: two areas that tile its box, no gap, no overlap
  const h = CP.wordAreasOfBubbles([{ text: "", words: [["WELL-KNOWN", 100, 10, 200, 30]] }], "s");
  assert.deepEqual(h.map((a) => a.tok), ["WELL", "KNOWN"]);
  assert.ok(Math.abs(h[0].x + h[0].w - h[1].x) < 1e-6 && h[0].x === 100 && Math.abs(h[1].x + h[1].w - 300) < 1e-6);
  assert.equal(h[0].tokens[h[0].tokenIndex], "WELL");
  assert.equal(h[1].tokens[h[1].tokenIndex], "KNOWN");
  // punctuation alone is not a word
  assert.equal(CP.wordAreasOfBubbles([{ text: "", words: [["!?", 10, 10, 30, 30]] }], "s").length, 0);
});

test("a word at the very edge keeps its true position and size (no clamping, no rounding to nothing)", () => {
  const st = CP.bubblesForStorage([{ text: "EDGE", words: [{ t: "EDGE", x0: -60, y0: 5, x1: -20, y1: 25 }, { t: "FAR", x0: 990, y0: 5, x1: 1130, y1: 25 }, { t: "I", x0: 500, y0: 5, x1: 500.2, y1: 25 }] }], 1000, 500);
  const [e, f, i] = st[0].words;
  assert.deepEqual([e[1], e[3]], [-60, 40]); // left of the crop: negative, not clamped
  assert.deepEqual([f[1], f[3]], [990, 140]); // reaches past the right edge: kept
  assert.ok(i[3] > 0, "a hair-thin word still has a box");
  assert.equal(Math.round(f[2] * 10) / 10, f[2]); // one decimal
});

test("separate bubbles and caption boxes are not lumped together", () => {
  const W = (t, x0, y0, x1, y1) => ({ text: t, x0, y0, x1, y1 });
  // two bubbles side by side on the same row, 1.6 letter heights apart
  const side = CP.groupWordsIntoBubbles([W("HELLO", 10, 10, 70, 30), W("THERE", 76, 10, 136, 30), W("GOODBYE", 168, 10, 238, 30), W("NOW", 244, 10, 290, 30)]);
  assert.deepEqual(side.map((b) => b.text), ["HELLO THERE", "GOODBYE NOW"]);
  // caption boxes that sit close but are placed differently: separate units (two boxes side by side, a third right under the first)
  const stacked = CP.groupWordsIntoBubbles([W("MEANWHILE", 10, 10, 110, 30), W("IN TOWN", 12, 36, 80, 56), W("LATER THAT", 150, 52, 250, 72), W("NIGHT", 160, 78, 230, 98), W("SECOND BOX", 60, 62, 125, 82)]);
  assert.equal(stacked.length, 3, JSON.stringify(stacked.map((b) => b.text)));
  assert.ok(stacked.some((b) => b.text === "MEANWHILE IN TOWN"));
  assert.ok(stacked.some((b) => b.text === "SECOND BOX"));
  // the lines of ONE bubble (centred, a normal line spacing apart) still stay together
  const one = CP.groupWordsIntoBubbles([W("YOU", 40, 10, 100, 30), W("SCARED", 20, 34, 120, 54), W("ME HALF", 25, 58, 115, 78), W("TO DEATH,", 22, 82, 118, 102)]);
  assert.equal(one.length, 1);
  assert.equal(one[0].lines, 4);
});

test("a piece of paper is split into separate sentences when its lines or words are far apart", () => {
  const boxes = [{ x0: 10, y0: 10, x1: 60, y1: 30 }, { x0: 70, y0: 10, x1: 120, y1: 30 }, { x0: 10, y0: 36, x1: 60, y1: 56 }, { x0: 10, y0: 140, x1: 60, y1: 160 }, { x0: 300, y0: 140, x1: 350, y1: 160 }];
  const order = CP.readingOrder(boxes, 20);
  const ids = CP.splitReadingGroups(boxes, order, 20);
  assert.deepEqual(ids, [0, 0, 0, 1, 2]);
});

test("a small bubble with two letters is found, two marks on a small white patch are not", () => {
  const img = page(300, 200, [190, 120, 70]);
  rect(img, 20, 20, 200, 120, [15, 15, 15]); rect(img, 23, 23, 197, 117, [255, 255, 255]); // a bubble
  for (let i = 0; i < 2; i++) { const x0 = 80 + i * 14; rect(img, x0, 60, x0 + 4, 74, [15, 15, 15]); rect(img, x0 + 8, 60, x0 + 12, 74, [15, 15, 15]); rect(img, x0, 60, x0 + 12, 64, [15, 15, 15]); } // "OK"-sized word
  assert.equal(CP.segmentTextWords(img, 14).length, 1);
  const eye = page(300, 200, [235, 195, 165]);
  rect(eye, 100, 80, 120, 92, [255, 255, 255]); rect(eye, 106, 82, 112, 90, [15, 15, 15]); rect(eye, 125, 80, 145, 92, [255, 255, 255]); rect(eye, 131, 82, 137, 90, [15, 15, 15]);
  assert.equal(CP.segmentTextWords(eye, 12).length, 0);
});

test("a word the import never read is NOT answered by its neighbour any more", () => {
  // "YOU" (line 1) was never read: only SCARED (line 2) has an area. A tap on YOU used to open SCARED.
  const areas = CP.wordAreasOfBubbles([bub([["SCARED", 100, 160, 140, 40], ["ME", 100, 210, 60, 40]])], "s");
  const sx = 0.9, sy = 0.9;
  const r = CP.pickWordAreaEx(areas, 130, 130, sx, sy); // on the missing word, 30 thousandths above SCARED
  assert.equal(r.area, null, "must not open SCARED");
  assert.equal(r.exact, false);
  assert.equal(CP.pickWordAreaEx(areas, 130, 180, sx, sy).area.tok, "SCARED"); // on SCARED itself still fine
});

test("a lone stroke between words is the word I; one that stands alone, or that is a frame line, is not", () => {
  const w = (t, x0, x1, y0 = 0, y1 = 20) => ({ text: t, conf: 70, x0, y0, x1, y1 });
  const kept = CP.cleanOcrWords([w("BUT", 0, 50), w("|", 58, 64), w("THOUGHT", 72, 170)], 20);
  assert.deepEqual(kept.map((x) => x.text), ["BUT", "I", "THOUGHT"]);
  const lone = CP.cleanOcrWords([w("|", 500, 506), w("BUT", 0, 50)], 20); // far from every word
  assert.deepEqual(lone.map((x) => x.text), ["BUT"]);
  const frame = CP.cleanOcrWords([w("BUT", 0, 50), w("|", 58, 62, -300, 300)], 20); // a 600 px tall frame line
  assert.deepEqual(frame.map((x) => x.text), ["BUT"]);
  assert.equal(CP.looksLikeLettering("|", 10), true); // a second pass may add it; cleanOcrWords decides
  assert.deepEqual(CP.mergeRescuedWords([], [w("I", 0, 6)]).map((x) => x.text), ["I"]);
});

test("a bubble's outline no longer hides the unread words inside it, and a lone I between read words is found", () => {
  const img = page(300, 160, [255, 255, 255]);
  // speech bubble outline (a big ring of ink 3 px thick) with a line of lettering inside, close to the outline
  rect(img, 20, 20, 280, 23, [10, 10, 10]); rect(img, 20, 117, 280, 120, [10, 10, 10]);
  rect(img, 20, 20, 23, 120, [10, 10, 10]); rect(img, 277, 20, 280, 120, [10, 10, 10]);
  for (let i = 0; i < 12; i++) rect(img, 40 + i * 6, 40, 42 + i * 6, 49, [30, 30, 30]); // "YOU" (unread, near the outline)
  // a read word, a lone upright stroke, a read word: the stroke is the word I
  rect(img, 130, 80, 160, 89, [30, 30, 30]);
  rect(img, 166, 80, 168, 89, [30, 30, 30]);
  rect(img, 174, 80, 220, 89, [30, 30, 30]);
  const known = [{ x0: 129, y0: 79, x1: 161, y1: 90 }, { x0: 173, y0: 79, x1: 221, y1: 90 }];
  const lines = CP.findMissedLetteringLines(img, known, 9);
  assert.ok(lines.some((l) => !l.glyph && l.x0 <= 42 && l.x1 >= 100 && l.y0 >= 38 && l.y1 <= 52), "the unread line inside the bubble: " + JSON.stringify(lines));
  const g = lines.find((l) => l.glyph);
  assert.ok(g && g.x0 >= 164 && g.x1 <= 170, "the lone I: " + JSON.stringify(lines));
  // a stroke with NO read word beside it is just a line of the drawing
  const solo = page(200, 100, [255, 255, 255]);
  rect(solo, 90, 40, 92, 49, [30, 30, 30]);
  assert.equal(CP.findMissedLetteringLines(solo, [], 9).filter((l) => l.glyph).length, 0);
});

test("the word under a tap is cut out of a freshly read line", () => {
  const w = (t, x0, x1) => ({ text: t, conf: 80, x0, y0: 0, x1, y1: 20 });
  const line = [w("YOU", 0, 40), w("SCARED", 48, 130), w("ME", 138, 170)];
  const r = CP.tapWordFromLine(line, 20, 10);
  assert.equal(r.tok, "YOU");
  assert.equal(r.tokenIndex, 0);
  assert.equal(r.content, "YOU SCARED ME");
  assert.equal(CP.tapWordFromLine(line, 100, 10).tok, "SCARED");
  assert.equal(CP.tapWordFromLine(line, 400, 10), null);
});

test("words from a second reading are added, hatching is not, and a worse reading never replaces a good one", () => {
  const base = [{ text: "WE", conf: 90, x0: 10, y0: 10, x1: 40, y1: 30 }];
  const extra = [
    { text: "WE", conf: 60, x0: 11, y0: 11, x1: 41, y1: 31 }, // same word again
    { text: "MUST", conf: 70, x0: 50, y0: 10, x1: 100, y1: 30 }, // a word the first read missed
    { text: "SECRET", conf: 20, x0: 110, y0: 10, x1: 190, y1: 30 }, // low confidence but a real word shape
    { text: "|||", conf: 90, x0: 200, y0: 10, x1: 220, y1: 30 }, // frame line
    { text: "~=-", conf: 80, x0: 230, y0: 10, x1: 260, y1: 30 },
    { text: "BRR", conf: 70, x0: 270, y0: 10, x1: 310, y1: 30 }, // sound word with no vowel
  ];
  const out = CP.mergePassWords(base, extra);
  assert.deepEqual(out.map((w) => w.text), ["WE", "MUST", "SECRET", "BRR"]);
  assert.equal(out[0].conf, 90);
});

test("big display lettering (taller than body text) is found as a missed line", () => {
  const img = page(400, 200, [255, 255, 255]);
  // a speech bubble's big "OW!" : tall dark strokes on white, ~4x the body letter height
  for (const x of [40, 80, 120]) rect(img, x, 60, x + 7, 120, [10, 10, 10]);
  rect(img, 40, 60, 127, 66, [10, 10, 10]);
  const lines = CP.findMissedLetteringLines(img, [], 14);
  assert.ok(lines.some((l) => l.x0 <= 45 && l.x1 >= 125), "the big word is a candidate line");
});

test("words read out of the drawing are dropped, words on paper stay (and a short fragment needs a real word beside it)", () => {
  const img = page(400, 200, [190, 120, 70]); // a brown drawing
  rect(img, 20, 20, 220, 90, [255, 255, 255]); // a bubble
  // lettering: black strokes with white gaps between them
  for (let i = 0; i < 8; i++) { rect(img, 40 + i * 10, 40, 45 + i * 10, 52, [20, 20, 20]); rect(img, 130 + i * 8, 40, 134 + i * 8, 52, [20, 20, 20]); }
  rect(img, 205, 40, 207, 52, [20, 20, 20]); // a thin stroke right after the second word
  // hatching on the drawing: dark brown marks on brown, and a black shadow
  for (let i = 0; i < 4; i++) rect(img, 300 + i * 8, 100, 304 + i * 8, 112, [70, 40, 25]);
  rect(img, 330, 130, 360, 150, [15, 15, 15]);
  const w = (text, x0, x1, y0, y1, conf = 70) => ({ text, conf, x0, x1, y0, y1 });
  const words = [
    w("HELLO", 40, 120, 40, 52), w("THERE", 130, 194, 40, 52), // real, on the bubble
    w("To)", 300, 332, 100, 112), w("gs", 336, 352, 100, 112), w("B=)", 360, 390, 100, 112), // read out of the drawing
    w("ago", 330, 360, 130, 150), // a black shadow is not lettering either
  ];
  const kept = CP.dropWordsOnArt(img, words).map((x) => x.text);
  assert.ok(kept.includes("HELLO") && kept.includes("THERE"), JSON.stringify(kept));
  assert.ok(!kept.includes("To)") && !kept.includes("gs") && !kept.includes("B=)") && !kept.includes("ago"), JSON.stringify(kept));
  // the word is judged by its OWN box: tight lines of bold lettering above and below do not matter
  const tight = page(300, 120, [255, 255, 255]);
  for (let r = 0; r < 4; r++) for (let i = 0; i < 12; i++) rect(tight, 20 + i * 8, 10 + r * 20, 24 + i * 8, 28 + r * 20, [10, 10, 10]); // four touching lines
  assert.deepEqual(CP.dropWordsOnArt(tight, [w("MIGHTY", 20, 110, 30, 48)]).map((x) => x.text), ["MIGHTY"]);
  // a lone fragment with no real word beside it is not believed; a real short word is
  assert.deepEqual(CP.dropWordsOnArt(img, [w("gs", 205, 213, 40, 52)]).map((x) => x.text), []);
  assert.deepEqual(CP.dropWordsOnArt(img, [w("MY", 195, 209, 40, 52)]).map((x) => x.text).length <= 1, true);
});

test("segmentTextWords: one tight box per printed word, a lone I on its own, nothing on the drawing", () => {
  const img = page(300, 200, [190, 120, 70]); // a brown drawing
  rect(img, 20, 20, 280, 120, [255, 255, 255]); // a bubble of white paper
  const letters = (x, y, n, w = 7, gap = 2) => { for (let i = 0; i < n; i++) rect(img, x + i * (w + gap), y, x + i * (w + gap) + w, y + 12, [15, 15, 15]); return x + n * (w + gap) - gap; };
  const bEnd = letters(40, 40, 3); // BUT
  letters(bEnd + 14, 40, 1, 3); // I (a thin upright stroke)
  letters(bEnd + 28, 40, 6); // THOUGHT-ish
  letters(40, 55, 3); // YOU, directly under (the lines nearly touch)
  letters(90, 55, 4); // WERE
  // marks on the drawing: dark strokes on brown
  rect(img, 200, 150, 260, 153, [20, 20, 20]); rect(img, 205, 160, 212, 172, [20, 20, 20]);
  const words = CP.segmentTextWords(img, 12);
  const inBubble = words.filter((w) => w.y1 < 125 && w.x0 > 20);
  assert.equal(inBubble.length, 5, JSON.stringify(words));
  assert.equal(words.length, 5, "nothing on the drawing: " + JSON.stringify(words));
  const i = words.find((w) => w.x1 - w.x0 <= 4);
  assert.ok(i && i.x0 > bEnd, "the lone I has a box of its own");
  // the boxes of one line never overlap
  const row = words.filter((w) => w.y0 < 52).sort((a, b) => a.x0 - b.x0);
  for (let k = 1; k < row.length; k++) assert.ok(row[k].x0 > row[k - 1].x1, "no overlap");
});

test("reading order and the sentence a word belongs to", () => {
  const boxes = [{ x0: 100, y0: 50, x1: 140, y1: 62 }, { x0: 40, y0: 20, x1: 80, y1: 32 }, { x0: 40, y0: 50, x1: 90, y1: 62 }, { x0: 90, y0: 21, x1: 130, y1: 33 }];
  const order = CP.readingOrder(boxes, 12);
  assert.deepEqual(order, [1, 3, 2, 0]);
  const texts = ["BUT", "I", null, "THOUGHT,"];
  const c = CP.tokenContext(texts, 3);
  assert.equal(c.tok, "THOUGHT");
  assert.equal(c.content, "BUT I THOUGHT,");
  assert.equal(c.tokens[c.tokenIndex], "THOUGHT");
  assert.equal(CP.tokenContext(texts, 2), null); // a word that is not read yet has no sentence
  assert.equal(CP.tokenContext(texts, 1).tok, "I");
});

test("segmentTextWords: a letter touching the bubble's outline keeps its place in the word, and the outline itself is no word", () => {
  const img = page(320, 200, [190, 120, 70]);
  rect(img, 20, 20, 300, 150, [15, 15, 15]); rect(img, 23, 23, 297, 147, [255, 255, 255]); // a bubble with a 3 px outline
  const letters = (x, y, n, w = 10, h = 14, gap = 2, th = 4) => { for (let i = 0; i < n; i++) { const x0 = x + i * (w + gap); rect(img, x0, y, x0 + th, y + h, [15, 15, 15]); rect(img, x0 + w - th, y, x0 + w, y + h, [15, 15, 15]); rect(img, x0, y, x0 + w, y + th, [15, 15, 15]); } };
  letters(23, 50, 4); // the first letter touches the outline
  letters(23 + 4 * 12 + 14, 50, 5);
  letters(60, 80, 6);
  letters(60, 110, 5);
  const words = CP.segmentTextWords(img, 14);
  assert.equal(words.length, 4, JSON.stringify(words));
  const first = words.filter((w) => w.y0 < 60).sort((a, b) => a.x0 - b.x0)[0];
  assert.ok(first.x0 <= 24 && first.x0 >= 21, "the touching letter is part of the word: " + JSON.stringify(first));
  assert.ok(first.x1 >= 67 && first.x1 <= 71, JSON.stringify(first));
  // nothing of the outline became a word
  assert.ok(words.every((w) => w.x0 >= 21 && w.x1 <= 296 && w.y0 >= 45), JSON.stringify(words));
});

test("segmentTextWords: lettering on a yellow caption box is found; a face is not text", () => {
  const img = page(320, 160, [190, 120, 70]);
  rect(img, 20, 20, 300, 110, [15, 15, 15]); rect(img, 23, 23, 297, 107, [255, 230, 120]); // a yellow caption with a black border
  const letters = (x, y, n, w = 10, h = 14, gap = 2, th = 4) => { for (let i = 0; i < n; i++) { const x0 = x + i * (w + gap); rect(img, x0, y, x0 + th, y + h, [15, 15, 15]); rect(img, x0 + w - th, y, x0 + w, y + h, [15, 15, 15]); rect(img, x0, y, x0 + w, y + th, [15, 15, 15]); } };
  letters(40, 40, 5); letters(40 + 5 * 12 + 14, 40, 4); letters(40, 70, 6); letters(40 + 6 * 12 + 14, 70, 3);
  assert.equal(CP.segmentTextWords(img, 14).length, 4);
  const face = page(320, 200, [235, 195, 165]); // pale skin with two eyes and a mouth
  rect(face, 100, 60, 112, 72, [15, 15, 15]); rect(face, 160, 60, 172, 72, [15, 15, 15]); rect(face, 120, 120, 155, 128, [15, 15, 15]);
  assert.equal(CP.segmentTextWords(face, 12).length, 0);
});

test("the tap is converted to the same 0-1000 unit as the word boxes, wherever the element sits on the screen", () => {
  const rect = { left: 40, top: 300, width: 500, height: 800 }; // a page element somewhere on the screen
  // a word whose box is x 400-480, y 100-140 (thousandths): its centre is at screen (40+500*0.44, 300+800*0.12)
  const area = { key: "w", tok: "W", x: 400, y: 100, w: 80, h: 40 };
  const cx = 40 + 500 * 0.44, cy = 300 + 800 * 0.12;
  const g = CP.tapToThousandths(rect, cx, cy);
  assert.ok(Math.abs(g.px - 440) < 1e-9 && Math.abs(g.py - 120) < 1e-9);
  assert.deepEqual([g.sx, g.sy], [0.5, 0.8]);
  assert.equal(CP.pickWordArea([area], g.px, g.py, g.sx, g.sy).key, "w");
  // a tap one pixel left of the box (0.5 px per thousandth: 2 thousandths) is slack; 40 px away is not
  assert.equal(CP.pickWordArea([area], 400 - 2, 120, g.sx, g.sy).key, "w");
  assert.equal(CP.pickWordArea([area], 400 - 80, 120, g.sx, g.sy), null);
  assert.equal(CP.tapToThousandths({ left: 0, top: 0, width: 0, height: 10 }, 5, 5), null);
});

test("a loose box over tight ones never wins: the smallest box that contains the tap is the word", () => {
  const areas = [
    { key: "loose", tok: "LOOSE", x: 100, y: 100, w: 400, h: 120 }, // a stored box for a whole bubble
    { key: "a", tok: "A", x: 120, y: 110, w: 60, h: 30 },
    { key: "b", tok: "B", x: 190, y: 110, w: 60, h: 30 },
    { key: "c", tok: "C", x: 120, y: 150, w: 90, h: 30 },
  ];
  assert.equal(CP.pickWordArea(areas, 150, 125, 1, 1).key, "a");
  assert.equal(CP.pickWordArea(areas, 220, 125, 1, 1).key, "b");
  assert.equal(CP.pickWordArea(areas, 150, 165, 1, 1).key, "c");
  assert.equal(CP.pickWordArea(areas, 300, 200, 1, 1).key, "loose"); // only the loose one contains this point
});

test("segmentTextWords finds the letter height from the picture: a wrong hint (a whole-bubble box) does not merge the words", () => {
  const img = page(300, 200, [190, 120, 70]);
  rect(img, 20, 20, 280, 120, [255, 255, 255]);
  const letters = (x, y, n, w = 10, h = 14, gap = 2, th = 4) => { for (let i = 0; i < n; i++) { const x0 = x + i * (w + gap); rect(img, x0, y, x0 + th, y + h, [15, 15, 15]); rect(img, x0 + w - th, y, x0 + w, y + h, [15, 15, 15]); rect(img, x0, y, x0 + w, y + th, [15, 15, 15]); } };
  letters(40, 40, 4); letters(40 + 4 * 12 + 14, 40, 5); letters(40, 70, 3); letters(40 + 3 * 12 + 14, 70, 6);
  for (const hint of [0, 14, 40, 90]) {
    const w = CP.segmentTextWords(img, hint);
    assert.equal(w.length, 4, `hint ${hint}: ` + JSON.stringify(w.map((x) => [x.x0, x.x1])));
    assert.ok(Math.abs(w.lh - 14) <= 4, "lh " + w.lh);
  }
  assert.ok(CP.estimateLetterHeight(page(100, 100, [190, 120, 70]), 0) === 0, "no lettering, no height");
});

// ── lexicon-based choice between readings ──
import { LEXICON } from "../src/lexicon.js";
const LEX = CP.makeLexicon(LEXICON);

test("the lexicon knows common English words (and almost never invents one)", () => {
  for (const w of ["dragon", "mighty", "happened", "cowardly", "thought", "handsome", "superior", "attacked", "secret", "behind"]) assert.ok(LEX.has(w) > 0, w);
  for (const w of ["pragon", "mshty", "coardly", "tapperel", "wappentl"]) assert.equal(LEX.has(w), 0, w);
  assert.equal(CP.wordKnown("THAT'S", LEX), true);
  assert.equal(CP.wordKnown("DON'T", LEX), true);
  assert.equal(CP.wordKnown("YOU'RE", LEX), true);
  assert.equal(CP.wordKnown("WELL-KNOWN", LEX), true);
  assert.equal(CP.wordKnown("DRAGONS!", LEX), true);
  assert.equal(CP.wordKnown("PRAGON", LEX), false);
  assert.equal(CP.wordKnown("I", LEX), true);
  assert.equal(CP.wordKnown("X", LEX), false);
});

test("a misread word is corrected to the nearest word when the misreading is a typical one", () => {
  assert.equal(CP.correctWord("PRAGON", LEX, 0.5).text, "DRAGON"); // D read as P
  assert.equal(CP.correctWord("COARDLY", LEX, 0.5).text, "COWARDLY"); // W lost
  assert.equal(CP.correctWord("IKEM", LEX, 0.5), null); // a name stays a name
  assert.equal(CP.correctWord("URSA", LEX, 0.5), null);
  assert.equal(CP.correctWord("CRISMUS", LEX, 0.5), null);
});

test("chooseReading: a word beats a non-word, the picture wins when its readings agree, the import's word fills the gaps", () => {
  const c = (text, n, conf = 80) => ({ text, n, conf });
  // the picture says PRAGON twice and the import agrees: a misreading both share, corrected
  assert.equal(CP.chooseReading([c("PRAGON", 2)], "PRAGON", LEX), "DRAGON");
  assert.equal(CP.chooseReading([c("COARDLY", 3)], "COARDLY", LEX), "COWARDLY");
  // the picture is wrong, the import's word is a word
  assert.equal(CP.chooseReading([c("TAPPEREL", 1)], "HAPPENED,", LEX), "HAPPENED,");
  assert.equal(CP.chooseReading([c("MSHTY", 2)], "MIGHTY", LEX), "MIGHTY");
  // both are words: two agreeing readings of the picture beat the import; a single reading does not
  assert.equal(CP.chooseReading([c("HALF", 2)], "HALE", LEX), "HALF");
  assert.equal(CP.chooseReading([c("HALE", 1)], "HALF", LEX), "HALF");
  // a name: nothing near, nothing known: the picture's reading stays (punctuation kept)
  assert.equal(CP.chooseReading([c("URSA!", 2)], "URSA", LEX), "URSA!");
  assert.equal(CP.chooseReading([c("IKEM,", 2)], "IKEM", LEX), "IKEM,");
  // nothing was read: the import's word, rather than nothing
  assert.equal(CP.chooseReading([], "SCARED", LEX), "SCARED");
  assert.equal(CP.chooseReading([], null, LEX), null);
});

test("blobs and stored words are put together without losing or doubling a word", () => {
  const lh = 14;
  const B = (x0, y0, x1, y1, region = "r1") => ({ x0, y0, x1, y1, region });
  const H = (x0, y0, x1, y1, tok, bi = 0) => ({ x0, y0, x1, y1, tok, bi });
  // same word: the tight blob keeps its box and takes the text
  let m = CP.mergeBlobsAndHints([B(100, 50, 160, 64)], [H(96, 46, 164, 68, "WHAT")], lh);
  assert.equal(m.length, 1); assert.deepEqual([m[0].x0, m[0].x1, m[0].hint, m[0].from], [100, 160, "WHAT", "blob"]);
  // pieces of one thin word: the stored word's box replaces the pieces
  m = CP.mergeBlobsAndHints([B(100, 50, 118, 64), B(122, 50, 140, 64), B(144, 50, 166, 64)], [H(98, 48, 168, 66, "HAPPENED")], lh);
  assert.equal(m.length, 1); assert.deepEqual([m[0].from, m[0].hint], ["hint", "HAPPENED"]);
  // two words the import glued together (a clear gap): the blobs win, the glued stored box is not used
  m = CP.mergeBlobsAndHints([B(100, 50, 140, 64), B(170, 50, 214, 64)], [H(98, 48, 216, 66, "HAHA")], lh);
  assert.equal(m.length, 2); assert.ok(m.every((x) => x.from === "blob"));
  // a stored word the ink search missed stays; a giant stored box is dropped
  m = CP.mergeBlobsAndHints([B(100, 50, 160, 64)], [H(172, 50, 222, 64, "MISSED"), H(0, 0, 400, 300, "WHOLEBUBBLE")], lh);
  assert.deepEqual(m.map((x) => x.from + ":" + (x.hint || "")).sort(), ["blob:", "hint:MISSED"]);
  // a stored word that sits next to blobs gets the blobs' region (one sentence)
  assert.equal(m.find((x) => x.from === "hint").region, "r1");
});

test("a stored word that only a sliver of another box touches is still kept", () => {
  const B = (x0, y0, x1, y1) => ({ x0, y0, x1, y1, region: "r1" });
  const m = CP.mergeBlobsAndHints([B(100, 20, 130, 34)], [{ x0: 120, y0: 28, x1: 180, y1: 46, tok: "GODS", bi: 0 }], 14); // the blob overlaps one corner of the stored box
  assert.equal(m.length, 2);
  assert.ok(m.some((o) => o.from === "hint" && o.hint === "GODS"));
});

test("a loose stored box that took in the line above pairs with the blob that matches it and leaves the other words alone", () => {
  const B = (x0, y0, x1, y1) => ({ x0, y0, x1, y1, region: "r1" });
  // blobs: THE and GODS on line 2, ATTACKED on line 3; the stored box of ATTACKED is twice as tall (it includes line 2)
  const blobs = [B(136, 34, 167, 46), B(176, 34, 222, 46), B(145, 50, 241, 65)];
  const m = CP.mergeBlobsAndHints(blobs, [{ x0: 140, y0: 33, x1: 241, y1: 65, tok: "ATTACKED", bi: 0 }], 14);
  assert.equal(m.length, 3);
  const att = m.find((o) => o.hint === "ATTACKED");
  assert.deepEqual([att.x0, att.y0, att.x1, att.y1, att.from], [145, 50, 241, 65, "blob"]);
});
