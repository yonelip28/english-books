// Token-saving chapter pipeline: damaged answers are salvaged, flaws are corrected paragraph by paragraph.
import test from "node:test";
import assert from "node:assert/strict";
import * as CP from "../src/chapterPipeline.js";

const P = ["Mia opened the old door and looked inside.", "The room was dark, but she was not afraid.", "Her brother called her name from the garden.", "She ran out and showed him the small key.", "They smiled, because the box was open at last."];
const TEXT = P.join("\n\n");
const run = (answers, extra = {}) => {
  const asked = [];
  return CP.reviewAndCorrect({
    content: TEXT,
    ask: async (user, max) => {
      asked.push({ user, max });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return typeof a === "string" ? a : JSON.stringify(a);
    },
    ...extra,
  }).then((r) => ({ ...r, asked }));
};

test("unescaped dialogue quotes do not cut the chapter", () => {
  const raw = '{"chapterTitle":"T","content":"He said "Stop!" and ran.\\n\\n"Why?", she asked, "tell me."","recap":"He ran."}';
  assert.equal(CP.extractJsonStringField(raw, "content"), 'He said "Stop!" and ran.\n\n"Why?", she asked, "tell me."');
  assert.equal(CP.extractJsonStringField(raw, "recap"), "He ran.");
});
test("a cut-off answer keeps its text and its scene plan", () => {
  const raw = '{"chapterTitle":"T","scenePlan":["one [a]","two"],"content":"It was late and th';
  assert.equal(CP.extractJsonStringField(raw, "content"), "It was late and th");
  assert.deepEqual(CP.extractJsonStringArray(raw, "scenePlan"), ["one [a]", "two"]);
  assert.equal(CP.extractJsonStringArray(raw, "outline"), null);
});
test("a damaged book plan is used only when its essential parts survived", () => {
  const raw = '{"subtopic":"sea","storyTitle":"The Key","tagline":"A "small" key","chapterTitle":"Door","cast":[{"name":"Mia","role":"girl"},{"name":"Tom","role":"boy"}],"arc":"They find it.","outline":[{"title":"A"';
  const p = CP.salvagePlan(raw);
  assert.equal(p.storyTitle, "The Key");
  assert.equal(p.cast.length, 2);
  assert.equal(CP.salvagePlan('{"storyTitle":"X"}'), null);
  assert.equal(CP.salvagePlan(""), null);
});
test("clean chapter: one reading, text untouched", async () => {
  const r = await run([{ ok: true, recap: "Mia finds a key." }], { needRecap: true });
  assert.deepEqual([r.ok, r.content, r.asked.length, r.recap], [true, TEXT, 1, "Mia finds a key."]);
});
test("a flaw costs one paragraph, and only it and its neighbours are read again", async () => {
  const r = await run([{ ok: false, reason: "x", fixes: [{ p: 5, text: "They laughed, because the little box was open at last." }] }, { ok: true }]);
  assert.equal(r.ok, true);
  assert.equal(CP.splitBlocks(r.content).blocks[4], "They laughed, because the little box was open at last.");
  assert.deepEqual(CP.splitBlocks(r.content).blocks.slice(0, 4), P.slice(0, 4));
  assert.match(r.asked[1].user, /\[P5\]/);
  assert.match(r.asked[1].user, /\[P4\]/);
  assert.doesNotMatch(r.asked[1].user, /\[P1\]/);
});
test("a correction that can not be used keeps its paragraph under review", async () => {
  const r = await run([{ ok: false, reason: "x", fixes: [{ p: 1, text: "BAD" }, { p: 5, text: "They laughed, because the little box was open at last." }] }, { ok: true }], { accept: (p) => p !== "BAD" });
  assert.match(r.asked[1].user, /\[P1\]/);
});
test("the editor's ok never overrules the free local checks", async () => {
  const r = await run([{ ok: true }, { ok: true }, { ok: true }], { localProblem: () => "the text repeats itself" });
  assert.equal(r.ok, false);
  assert.match(r.asked[0].user, /repeats itself/);
});
test("a complaint without a correction is asked about once more, then reported", async () => {
  const back = await run([{ ok: false, reason: "odd" }, { ok: true }]);
  assert.equal(back.ok, true);
  const bad = await run([{ ok: false, reason: "odd" }, { ok: false, reason: "odd" }]);
  assert.deepEqual([bad.ok, bad.asked.length, bad.content], [false, 2, TEXT]);
});
test("wrong as a whole -> rewrite; an unreachable editor -> error, never a silent pass", async () => {
  assert.equal((await run([{ ok: false, rewrite: true, reason: "a story" }])).rewrite, true);
  await assert.rejects(() => run([new Error("a"), "nonsense", new Error("c")]));
});
test("a chapter too big for the provider is read in parts", async () => {
  const big = Object.assign(new Error("Request too large"), { status: 413 });
  const r = await run([big, { ok: true }, { ok: false, reason: "x", fixes: [{ p: 4, text: "She ran out quickly and showed him the small key." }] }, { ok: true }]);
  assert.equal(r.ok, true);
  assert.match(r.content, /ran out quickly/);
});
test("cut-off and badly escaped editor answers: complete corrections are used, half ones are not", () => {
  const v = CP.parseEditorReply('```json\n{"ok":false,"reason":"r","fixes":[{"p":2,"text":"She said "no" to him."},{"p":3,"text":"Half a para');
  assert.deepEqual(v.fixes, [{ p: 2, text: 'She said "no" to him.' }]);
  assert.equal(CP.parseEditorReply("I am sorry"), null);
});
test("corrections never push the chapter under its minimum length", () => {
  const r = CP.applyFixes(TEXT, [{ p: 1, text: "Short." }, { p: 99, text: "x" }], { minWords: 42 });
  assert.deepEqual([r.text, r.applied], [TEXT, []]);
});
test("time limits follow the length of the answer", () => {
  assert.equal(CP.requestTimeoutMs(200), 90000);
  assert.ok(CP.requestTimeoutMs(7000) >= 200000);
  assert.equal(CP.requestTimeoutMs(99999), 300000);
});
test("unfinished work is kept, bounded, and handed out once", () => {
  const s = new CP.WorkStore(2);
  s.open("a").draft = 1;
  assert.equal(s.open("a").draft, 1);
  s.put("b", {}); s.put("c", {});
  assert.equal(s.take("a"), null);
  assert.ok(s.take("c"));
  assert.equal(s.take("c"), null);
});

test("a missing comma after the text does not glue the next field into the chapter", () => {
  const raw = '{"title":"T","content":"Tom walked to the old bridge."\n"recap":"Tom saw a boat."}';
  assert.equal(CP.extractJsonStringField(raw, "content"), "Tom walked to the old bridge.");
});

test("an empty correction never deletes a paragraph", () => {
  const text = "One two three.\n\nFour five six.\n\nSeven eight nine.";
  for (const fix of [{ p: 2 }, { p: 2, text: "" }, { p: 2, text: "[P2] " }]) {
    const r = CP.applyFixes(text, [fix], { minWords: 0 });
    assert.equal(r.text, text);
    assert.deepEqual(r.applied, []);
  }
});
