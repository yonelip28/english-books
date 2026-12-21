import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createPdfExtractors } from "../src/pdfExtract.js";

// pdf.js + pdf-lib are only needed by this test; it is skipped where they are not installed.
async function tryLoad() {
  const req = createRequire(import.meta.url);
  const roots = [process.env.NPM_GLOBAL_ROOT, "/home/claude/.npm-global/lib/node_modules", ""].filter((x) => x !== undefined);
  for (const root of roots) {
    try {
      const pdfjs = await import(root ? `${root}/pdfjs-dist/legacy/build/pdf.mjs` : "pdfjs-dist/legacy/build/pdf.mjs");
      const pdfLib = root ? req(`${root}/pdf-lib`) : req("pdf-lib");
      return { pdfjs, pdfLib };
    } catch (e) { /* try next */ }
  }
  return null;
}

async function makeTextPdf(pdfLib) {
  const doc = await pdfLib.PDFDocument.create();
  const font = await doc.embedFont(pdfLib.StandardFonts.TimesRoman);
  doc.setTitle("Test Book");
  doc.setAuthor("Tester");
  const pages = [
    ["CHAPTER ONE", "It was a bright cold day in April and the clocks were striking thirteen."],
    ["The hallway smelt of boiled cabbage and old rag mats."],
  ];
  for (const lines of pages) {
    const page = doc.addPage([400, 600]);
    lines.forEach((ln, i) => page.drawText(ln, { x: 30, y: 540 - i * 22, size: i === 0 && ln === "CHAPTER ONE" ? 20 : 11, font }));
  }
  return new Uint8Array(await doc.save());
}

test("shared extractor reads a text PDF in Node (lines, font sizes, metadata) through the platform object", async (t) => {
  const libs = await tryLoad();
  if (!libs) return t.skip("pdfjs-dist / pdf-lib not installed here");
  const bytes = await makeTextPdf(libs.pdfLib);
  const progress = [];
  const x = createPdfExtractors({
    pdfjsLib: libs.pdfjs,
    Tesseract: null,
    createCanvas: () => { throw new Error("no canvas in this test"); }, // images/covers are best-effort: must not break text extraction
    createOcrWorker: async () => null,
    pdfOptions: {},
  });
  const out = await x.extractPdfText(bytes, (page, total) => progress.push([page, total]));
  assert.equal(out.pages.length, 2);
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.equal(out.meta.title, "Test Book");
  assert.equal(out.meta.author, "Tester");
  const first = out.pages[0].lines;
  assert.equal(first[0].text, "CHAPTER ONE");
  assert.ok(first[0].fontSize > first[1].fontSize, "heading is larger than body text");
  assert.match(first[1].text, /bright cold day/);
  assert.equal(out.frontCoverImage, null);
});
