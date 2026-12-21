import test from "node:test";
import assert from "node:assert/strict";
import { isAllCapsLettering, normalizeCapsWord, fixCapsSavedWords } from "../src/textCase.js";

const COMIC = "THE ORIGIN OF THIS RECIPE IS LOST IN THE MISTS OF TIME.";
const NORMAL = "The castle was built long before the origin of the recipe was lost.";

test("comic lettering is detected; ordinary text is not", () => {
  assert.equal(isAllCapsLettering(COMIC), true);
  assert.equal(isAllCapsLettering(NORMAL), false);
  assert.equal(isAllCapsLettering(""), false);
});

test("a word tapped in all-caps lettering is shown in lower case", () => {
  assert.equal(normalizeCapsWord("ORIGIN", COMIC), "origin");
  assert.equal(normalizeCapsWord("INVINCIBLE", "THE CHAMPION FELT INVINCIBLE!"), "invincible");
  assert.equal(normalizeCapsWord("SUPERIOR NUMBERS", "WERE YOU ATTACKED BY SUPERIOR NUMBERS?"), "superior numbers");
});

test("pronoun I keeps its capital; single letters are untouched", () => {
  assert.equal(normalizeCapsWord("I'M", "I'M NOT AFRAID OF THEM"), "I'm");
  assert.equal(normalizeCapsWord("I", "I AM HERE"), "I");
  assert.equal(normalizeCapsWord("A", "A BIG BOAR"), "A");
});

test("words from ordinary text are never changed (a real acronym stays)", () => {
  assert.equal(normalizeCapsWord("NASA", "She worked at NASA for many years before she retired."), "NASA");
  assert.equal(normalizeCapsWord("Origin", COMIC), "Origin");
  assert.equal(normalizeCapsWord("origin", NORMAL), "origin");
});

test("already-saved capital words from comic lettering are fixed; others and the object identity are kept", () => {
  const words = {
    a: { id: "a", word: "INVINCIBLE", context: "THE CHAMPION FELT INVINCIBLE AFTER THE VICTORY." },
    b: { id: "b", word: "NASA", context: "She worked at NASA for years." },
    c: { id: "c", word: "apple", context: "" },
    d: { id: "d", word: "ORIGIN", context: "" }, // typed into the dictionary by hand: left alone
  };
  const out = fixCapsSavedWords(words);
  assert.equal(out.a.word, "invincible");
  assert.equal(out.b.word, "NASA");
  assert.equal(out.d.word, "ORIGIN");
  assert.equal(fixCapsSavedWords(out), out, "nothing left to fix -> same object");
});
