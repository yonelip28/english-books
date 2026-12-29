import test from "node:test";
import assert from "node:assert/strict";
import * as VE from "../src/videoEngine.js";

const tok = /[A-Za-z]+(?:'[A-Za-z]+)?/g;

test("chunks cover the whole video, one chapter per 10 minutes", () => {
  assert.deepEqual(VE.chunkPlan(30), [{ index: 0, start: 0, end: 30 }]);
  assert.equal(VE.chunkPlan(600.5).length, 1);
  const p = VE.chunkPlan(7300);
  assert.equal(p.length, 13);
  assert.equal(p[12].end, 7300);
});

test("youtube links are recognised, other links are not", () => {
  for (const u of ["https://youtu.be/dQw4w9WgXcQ?t=3", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=1", "https://youtube.com/shorts/dQw4w9WgXcQ", "https://m.youtube.com/watch?v=dQw4w9WgXcQ"]) assert.equal(VE.youtubeId(u), "dQw4w9WgXcQ", u);
  for (const u of ["https://example.com/watch?v=dQw4w9WgXcQ", "https://youtube.com/watch?v=short", "nonsense", ""]) assert.equal(VE.youtubeId(u), null, u);
});

test("punctuated text keeps the exact time of every word", () => {
  const words = VE.wordsFromWhisper({
    words: [["Hello", 0.5, 0.9], ["my", 1.0, 1.2], ["friend", 1.2, 1.8], ["It's", 4.0, 4.3], ["2026", 4.4, 5.0], ["now", 5.1, 5.4]].map(([word, start, end]) => ({ word, start, end })),
    segments: [{ text: " Hello, my friend.", start: 0.4, end: 1.9 }, { text: " It's 2026 now!", start: 4, end: 5.5 }],
  });
  assert.deepEqual(words.map((w) => w.w), ["Hello,", "my", "friend.", "It's", "2026", "now!"]);
  assert.equal(words[2].s, 1.2);
  const { content, times } = VE.buildChapterText(words);
  assert.equal(content, "Hello, my friend.\n\nIt's 2026 now!"); // a long pause starts a new paragraph
  const d = VE.decodeTimes(times);
  // one time per tappable token, each pointing at the start of that token (digits are not tappable)
  assert.deepEqual(d.chars, [...content.matchAll(tok)].map((m) => m.index));
  assert.equal(content.slice(d.chars[3]).startsWith("It's"), true);
  assert.equal(d.starts[2], 1.2);
  assert.equal(VE.wordIndexAt(d, 0.2), -1);
  assert.equal(VE.wordIndexAt(d, 1.3), 2);
  assert.equal(VE.wordIndexAt(d, 3.9), -1); // long silence
  assert.equal(VE.wordIndexAt(d, 5.2), 4);
  assert.equal(VE.timeOfChar(d, d.chars[3]), 4);
  assert.equal(VE.sentenceStart(d, content, 4), 3);
});

test("silence that the model filled with words is dropped", () => {
  assert.deepEqual(VE.wordsFromWhisper({ words: [{ word: "you", start: 1, end: 2 }], segments: [{ text: " you", start: 0, end: 2, no_speech_prob: 0.9, avg_logprob: -1.2 }] }), []);
});

test("sentence times (Gemini) are spread over the words, relative answers are shifted", () => {
  const w = VE.wordsFromSentences([{ s: "0:01", e: "0:03", t: "Good morning everyone." }], 600, 1200);
  assert.equal(w.length, 3);
  assert.equal(w[0].s, 601);
  assert.equal(w[2].e, 603);
  assert.ok(w[1].s > 601 && w[1].s < 603);
});

test("the overlap between chunks is counted once", () => {
  const w = [{ w: "a", s: 599.2, e: 599.6 }, { w: "b", s: 599.9, e: 600.3 }, { w: "c", s: 601, e: 601.4 }];
  assert.deepEqual(VE.wordsInRange(w, 0, 600, false).map((x) => x.w), ["a"]);
  assert.deepEqual(VE.wordsInRange(w, 600, 1200, false).map((x) => x.w), ["b", "c"]);
});

const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const groqAnswer = (word) => reply(200, { words: [{ word, start: 3, end: 3.5 }], segments: [{ text: ` ${word}.`, start: 3, end: 3.5 }] });

test("a quota limit moves to the second model, then waits; finished chapters are not redone", async () => {
  const calls = [];
  const answers = [reply(429, { error: { message: "limit, try again in 7s" } }), groqAnswer("two"), groqAnswer("three")];
  const chapters = {};
  await VE.transcribeVideo({
    source: { file: {} }, duration: 1500, done: [true],
    keys: () => ({ groq: "k" }),
    extract: async () => new Blob(["x"]),
    fetchImpl: async (url, o) => { calls.push(o.body.get("model")); return answers.shift(); },
    onChapter: (c, r) => { chapters[c.index] = r; },
  });
  assert.deepEqual(calls, ["whisper-large-v3", "whisper-large-v3-turbo", "whisper-large-v3-turbo"]);
  assert.deepEqual(Object.keys(chapters), ["1", "2"]);
  assert.equal(chapters[1].content, "two.");
  // the clip starts 2 s before the chapter: 3 s into the clip = 601 s into the video
  assert.equal(VE.decodeTimes(chapters[1].times).starts[0], 601);
});

test("both models limited: waits and tries again", async () => {
  let waited = 0;
  const answers = [reply(429, {}, { "retry-after": "1" }), reply(429, {}, { "retry-after": "1" }), groqAnswer("ok")];
  let now = Date.now();
  const real = Date.now;
  Date.now = () => now;
  try {
    const got = [];
    await VE.transcribeVideo({
      source: { file: {} }, duration: 20, keys: () => ({ groq: "k" }), extract: async () => new Blob(["x"]),
      fetchImpl: async () => answers.shift(), wait: async (ms) => { waited += ms; now += ms; }, onChapter: (c, r) => got.push(r.content),
    });
    assert.deepEqual(got, ["ok."]);
    assert.ok(waited >= 5000);
  } finally { Date.now = real; }
});

test("youtube needs Gemini and sends the chapter's range", async () => {
  await assert.rejects(VE.transcribeVideo({ source: { youtubeUrl: "u" }, duration: 10, keys: () => ({ groq: "k" }), onChapter() {} }), /Gemini/);
  let body;
  const got = [];
  await VE.transcribeVideo({
    source: { youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, duration: 900, done: [true],
    keys: () => ({ gemini: "g", geminiModel: "gemini-test" }),
    fetchImpl: async (url, o) => { body = JSON.parse(o.body); return reply(200, { candidates: [{ content: { parts: [{ text: '[{"s":"10:05","e":"10:07","t":"Hello there."}]' }] } }] }); },
    onChapter: (c, r) => got.push(r),
  });
  assert.equal(body.contents[0].parts[0].video_metadata.start_offset, "600s");
  assert.equal(body.contents[0].parts[0].video_metadata.end_offset, "900s");
  assert.equal(got[0].content, "Hello there.");
  assert.equal(VE.decodeTimes(got[0].times).starts[0], 605);
});

test("a wrong key stops with a clear message; stopping aborts", async () => {
  await assert.rejects(VE.transcribeVideo({ source: { file: {} }, duration: 10, keys: () => ({ groq: "bad" }), extract: async () => new Blob(["x"]), fetchImpl: async () => reply(401, {}), onChapter() {} }), /המפתח של Groq/);
  const c = new AbortController();
  c.abort();
  await assert.rejects(VE.transcribeVideo({ source: { file: {} }, duration: 10, keys: () => ({ groq: "k" }), signal: c.signal, onChapter() {} }), { name: "AbortError" });
});
