// Run: node tests/ebookImport.test.mjs <fixtures dir>   (fixtures: test.epub, test.mobi — built by make_fixtures.py)
import fs from "node:fs";
import zlib from "node:zlib";
import assert from "node:assert/strict";
import { parseEbook } from "../src/ebookImport.js";

globalThis.pako = { inflateRaw: (d) => new Uint8Array(zlib.inflateRawSync(d)) };
const dir = process.argv[2] || new URL("./fixtures", import.meta.url).pathname;
const read = (f) => new Uint8Array(fs.readFileSync(`${dir}/${f}`));

// EPUB
{
  const b = parseEbook(read("test.epub"), "test.epub");
  assert.equal(b.format, "epub");
  assert.ok(b.cover && b.cover.mime === "image/png", "cover");
  assert.equal(b.chapters.length, 2, "cover page is not a chapter");
  const [c1, c2] = b.chapters;
  assert.equal(c1.images.length, 2, "ch1 has two pictures");
  assert.equal(c1.images[0].mime, "image/jpeg");
  assert.equal(c1.images[1].mime, "image/png");
  // pictures sit at paragraph boundaries inside content, in reading order
  for (const im of c1.images) assert.ok(im.offset > 0 && im.offset < c1.content.length);
  assert.ok(c1.images[0].offset <= c1.images[1].offset);
  assert.ok(c1.content.slice(0, c1.images[0].offset).includes("Opening paragraph"));
  assert.ok(!c1.content.slice(0, c1.images[0].offset).includes("Closing"));
  // the inline picture does not cut its sentence in two
  assert.ok(c1.content.includes("picture in the middle."));
  assert.equal(c2.images.length, 1, "path with ../ resolves");
  console.log("EPUB ok", c1.images.map((i) => i.offset), c2.images.map((i) => i.offset));
}

// MOBI
{
  const b = parseEbook(read("test.mobi"), "test.mobi");
  assert.equal(b.format, "mobi");
  assert.equal(b.chapters.length, 2);
  assert.equal(b.chapters[0].images.length, 1);
  assert.equal(b.chapters[0].images[0].mime, "image/png");
  assert.equal(b.chapters[1].images.length, 1);
  assert.equal(b.chapters[1].images[0].mime, "image/jpeg");
  console.log("MOBI ok");
}
// TXT
{
  const para = (n) => Array.from({ length: n }, (_, i) => `Sentence number ${i + 1} walks slowly through the quiet little town and says something ordinary.`).join(" ");
  const wrap = (s) => s.replace(/(.{1,72})(\s+|$)/g, "$1\n").trim();
  const body = (n) => Array.from({ length: 6 }, () => wrap(para(n))).join("\n\n");
  const src = `Title: A Test Tale\nAuthor: Jane Roe\n\n*** START OF THE PROJECT GUTENBERG EBOOK A TEST TALE ***\n\nCHAPTER I.\nThe Beginning\n\n${body(14)}\n\nCHAPTER II.\n\n${body(14)}\n\n*** END OF THE PROJECT GUTENBERG EBOOK A TEST TALE ***\nlicense text`;
  const b = parseEbook(new TextEncoder().encode(src), "tale.txt");
  assert.equal(b.format, "txt");
  assert.equal(b.title, "A Test Tale");
  assert.equal(b.author, "Jane Roe");
  assert.equal(b.chapters.length, 2);
  assert.ok(/The Beginning/.test(b.chapters[0].title));
  assert.ok(!/license/.test(b.chapters[1].content), "Gutenberg footer removed");
  assert.ok(!/[^\n]\n[^\n]/.test(b.chapters[0].content), "hard-wrapped lines re-joined");
  // no extension, Windows-1252 bytes, plain file without chapters
  const w = parseEbook(Uint8Array.from(Buffer.from("Caf\xe9 owners wander through the market every single morning, talking about prices and weather and nothing at all.\n\n" + "More words follow here to make a second paragraph of the book, so that the whole little file is comfortably longer than thirty words.", "latin1")), "book");
  assert.equal(w.format, "txt");
  assert.ok(w.chapters[0].content.startsWith("Café"));
  // UTF-16 with BOM
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("A small story told in plain words, with enough text to be read as a book. " + "It goes on for a few more sentences so that it is clearly longer than thirty words in total.", "utf16le")]);
  assert.equal(parseEbook(new Uint8Array(u16), "s.txt").format, "txt");
  // an empty / binary file is refused
  assert.throws(() => parseEbook(new Uint8Array([0, 1, 2, 3, 0, 5]), "x.bin"));
  console.log("TXT ok");
}
console.log("ALL PASS");
