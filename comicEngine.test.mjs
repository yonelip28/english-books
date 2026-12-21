// Run:  node --test tests/        (Node 20+; no dependencies)
import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../src/comicEngine.js";

const info = { band: "A2", tense: "Simple present/past.", vocab: "Common words.", sentence: "Short sentences.", wordsPerChapter: 600 };
const bible = { cast: [{ name: "Maya", role: "brave girl", look: "10yo girl, red braids, yellow raincoat" }, { name: "Bolt", role: "robot", look: "small round blue robot" }], arc: "find the lost lighthouse" };
const plan = { pages: 2, panels: 4, maxBubble: 12, maxBubblesPerPanel: 2 };
const mkStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const ctxOf = (prev) => E.buildPersistentContext({ storyId: "s1", storyTitle: "Lighthouse", level: 3, info, plan, bible, styleNotes: "cartoon", previous: prev });

function framesJson(n, extra = {}) {
  return JSON.stringify({ page: { setting: "A windy beach", sum: "Maya finds a map.", frames: Array.from({ length: n }, (_, i) => ({ loc: i === 0 ? "Windy beach" : "L1", who: ["C1", "C2"], act: `Maya and Bolt walk along the windy beach and look at a map number ${i}.`, face: "Maya curious, Bolt calm", cam: i === 0 ? "establishing" : "medium", fx: "", nar: "", say: [{ by: "C1", k: "say", t: `Look at this map ${i}!` }, { by: "C2", k: "say", t: `Beep, I see it ${i}.` }] })) }, recap: "Maya found a map.", ...extra });
}

test("hash53 is deterministic and distinguishes inputs", () => {
  assert.equal(E.hash53("abc"), E.hash53("abc"));
  assert.notEqual(E.hash53("abc"), E.hash53("abd"));
});

test("persistent context: system prompt is byte-identical between calls (cache-friendly) and cast ids are stable", () => {
  const a = ctxOf();
  const b = ctxOf(a);
  assert.equal(a.system, b.system);
  assert.equal(a.cast[0].id, "C1");
  const bigger = E.buildPersistentContext({ storyId: "s1", storyTitle: "Lighthouse", level: 3, info, plan, bible: { ...bible, cast: [...bible.cast, { name: "Captain Finn", look: "old sailor" }] }, styleNotes: "cartoon", previous: a });
  assert.equal(bigger.cast.length, 3);
  assert.equal(bigger.cast[0].id, "C1");
  assert.equal(bigger.cast[2].id, "C3");
  assert.ok(a.system.includes("C1 Maya"));
});

test("normalizePage resolves ids to names, registers new places, keeps the scene", () => {
  const ctx = ctxOf();
  const r = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 0, isFinalPage: true });
  assert.ok(!r.error, r.error);
  assert.equal(r.page.panels.length, 4);
  assert.deepEqual(r.page.panels[0].who, ["Maya", "Bolt"]);
  assert.equal(r.page.panels[0].bubbles[0].who, "Maya");
  assert.equal(r.newLocations.length, 1);
  assert.equal(r.page.panels[1].locId, "L1");
  assert.equal(r.page.panels[0].status, "planned");
  assert.equal(r.recap, "Maya found a map.");
});

test("normalizePage: rejects only the unusable (Hebrew, too few frames, no speech at all) and REPAIRS the rest locally", () => {
  const ctx = ctxOf();
  const heb = JSON.parse(framesJson(4)); heb.page.frames[0].say[0].t = "שלום חבר";
  assert.match(E.normalizePage(heb, { plan, ctx, pageIndex: 0 }).error, /non-English/);
  assert.match(E.normalizePage(JSON.parse(framesJson(1)), { plan, ctx, pageIndex: 0 }).error, /frames/);
  // the same line said again and again → extra copies are dropped (no re-ask), the page is still accepted
  const rep = JSON.parse(framesJson(4)); rep.page.frames.forEach((f) => (f.say = [{ by: "C1", k: "say", t: "Hello there" }]));
  const repOut = E.normalizePage(rep, { plan, ctx, pageIndex: 0 });
  assert.ok(!repOut.error);
  assert.equal(repOut.page.panels.flatMap((x) => x.bubbles).length, 2);
  assert.ok(repOut.warnings.includes("a repeated line was dropped"));
  // an over-long bubble is shortened at a sentence end instead of rejected
  const long = JSON.parse(framesJson(4)); long.page.frames[0].say[0].t = Array.from({ length: 6 }, (_, i) => `This is a rather long sentence number ${i} here.`).join(" ");
  const longOut = E.normalizePage(long, { plan, ctx, pageIndex: 0 });
  assert.ok(!longOut.error);
  assert.ok(longOut.page.panels[0].bubbles[0].text.split(/\s+/).length <= plan.maxBubble * 2);
  // speech missing on the WHOLE page = the model broke the format → the only retry-worthy case
  const mute = JSON.parse(framesJson(4)); mute.page.frames.forEach((f) => (f.say = []));
  assert.match(E.normalizePage(mute, { plan, ctx, pageIndex: 0 }).error, /bubbles/);
  // a quiet page (one bubble) is accepted, with a warning only
  const quiet = JSON.parse(framesJson(4)); quiet.page.frames.forEach((f, i) => (f.say = i === 0 ? f.say.slice(0, 1) : []));
  const quietOut = E.normalizePage(quiet, { plan, ctx, pageIndex: 0 });
  assert.ok(!quietOut.error && quietOut.warnings.includes("few speech bubbles"));
});

test("system prompt carries the hard rules once (zero-shot compliance, no pre-check loop)", () => {
  const c = ctxOf();
  assert.match(c.system, /HARD RULES/);
  assert.match(c.system, /EXACTLY 4 frames/);
  assert.match(c.system, /NOT re-checked/);
});

test("generateChapterPages batchChapter: ONE request for the whole chapter; a short batch only tops up the missing page", async () => {
  const q = new E.ComicQueue({ lanes: { text: { max: 2, gapMs: 0 } } });
  const pg = JSON.parse(framesJson(4)).page;
  let calls = 0; const users = [];
  const callText = async (s, u) => { calls++; users.push(u); return calls === 1 ? JSON.stringify({ pages: [pg, pg], recap: "All done." }) : framesJson(4); };
  const base = { queue: q, callText, parseJson: JSON.parse, ctx: ctxOf(), plan, group: "b1", batchChapter: true, promptParams: { storyTitle: "L", chapterIndex: 0, totalChapters: 2, chapterTitle: "T", prevEntry: null, nextEntry: null, isLastChapter: false } };
  const res = await E.generateChapterPages(base);
  assert.equal(calls, 1); // both pages from a single call
  assert.equal(res.pages.length, 2);
  assert.equal(res.recap, "All done.");
  assert.match(users[0], /Write ALL 2 remaining pages/);
  // the model returned only one page → exactly one extra (per-page) call, not a full redo
  calls = 0;
  const q2 = new E.ComicQueue({ lanes: { text: { max: 2, gapMs: 0 } } });
  const callText2 = async () => { calls++; return calls === 1 ? JSON.stringify({ pages: [pg] }) : framesJson(4); };
  const res2 = await E.generateChapterPages({ ...base, queue: q2, callText: callText2, group: "b2" });
  assert.equal(calls, 2);
  assert.equal(res2.pages.length, 2);
  // unusable batch output falls back to the per-page flow instead of failing the chapter
  calls = 0;
  const q3 = new E.ComicQueue({ lanes: { text: { max: 2, gapMs: 0 } } });
  const callText3 = async (s, u) => { calls++; return /Write ALL/.test(u) ? "garbage" : framesJson(4); };
  const res3 = await E.generateChapterPages({ ...base, queue: q3, callText: callText3, group: "b3" });
  assert.equal(res3.pages.length, 2);
});

test("ProviderRouter: a 429 on the first provider moves the SAME request to the next one", async () => {
  const calls = [];
  const r = new E.ProviderRouter({ list: () => ["a", "b", "c"], sleep: async () => {} });
  const out = await r.run(async (id) => { calls.push(id); if (id === "a") { const e = new Error("rate"); e.status = 429; e.retryAfterMs = 5000; throw e; } return `ok-${id}`; });
  assert.equal(out, "ok-b");
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(r.isReady("a"), false);
  // next request skips the parked provider entirely
  calls.length = 0;
  await r.run(async (id) => { calls.push(id); return 1; });
  assert.deepEqual(calls, ["b"]);
});

test("ProviderRouter: when everyone is rate limited it gives a retryable error (queue backs off), hard failures are not retryable", async () => {
  const r = new E.ProviderRouter({ list: () => ["a", "b"], sleep: async () => {}, maxWaitMs: 50 });
  const rate = () => { const e = new Error("rate"); e.status = 429; e.retryAfterMs = 60000; throw e; };
  await assert.rejects(() => r.run(async () => rate()), (e) => e.name === "AllProvidersFailedError" && e.retryable === true);
  const r2 = new E.ProviderRouter({ list: () => ["a", "b"], sleep: async () => {}, maxWaitMs: 50 });
  const bad = () => { const e = new Error("bad key"); e.status = 401; throw e; };
  await assert.rejects(() => r2.run(async () => bad()), (e) => e.name === "AllProvidersFailedError" && e.retryable === false);
});

test("ProviderRouter: no providers → injected error (MissingApiKeyError in the app)", async () => {
  const r = new E.ProviderRouter({ list: () => [], noProviderError: () => new Error("NOKEY") });
  await assert.rejects(() => r.run(async () => 1), /NOKEY/);
});

test("ComicQueue never runs more than 2 tasks at once and keeps FIFO inside a priority", async () => {
  const q = new E.ComicQueue({ lanes: { text: { max: 5, gapMs: 0 } } });
  let live = 0, peak = 0; const order = [];
  const mk = (i) => q.enqueue({ key: `k${i}`, lane: "text", run: async () => { live++; peak = Math.max(peak, live); order.push(i); await new Promise((r) => setTimeout(r, 15)); live--; return i; } });
  const res = await Promise.all([0, 1, 2, 3, 4, 5].map(mk));
  assert.deepEqual(res, [0, 1, 2, 3, 4, 5]);
  assert.equal(peak, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
});

test("ComicQueue: higher priority jumps the line; duplicate keys share one run", async () => {
  const q = new E.ComicQueue({ maxConcurrent: 1, lanes: { text: { max: 1, gapMs: 0 } } });
  const order = []; let runs = 0;
  const blocker = q.enqueue({ key: "blocker", run: async () => { await new Promise((r) => setTimeout(r, 20)); order.push("blocker"); } });
  const low = q.enqueue({ key: "low", priority: 1, run: async () => { order.push("low"); } });
  const hi = q.enqueue({ key: "hi", priority: 5, run: async () => { order.push("hi"); } });
  const d1 = q.enqueue({ key: "dup", priority: 1, run: async () => { runs++; return 7; } });
  const d2 = q.enqueue({ key: "dup", priority: 1, run: async () => { runs++; return 8; } });
  assert.equal(await d1, 7); assert.equal(await d2, 7);
  await Promise.all([blocker, low, hi]);
  assert.equal(runs, 1);
  assert.deepEqual(order, ["blocker", "hi", "low"]);
  assert.equal(q.snapshot().stats.deduped, 1);
});

test("ComicQueue: 429 is retried with back-off and honours the provider hint; fatal errors are not retried", async () => {
  const q = new E.ComicQueue({ baseDelayMs: 10, jitter: 0, lanes: { text: { max: 2, gapMs: 0 } } });
  let n = 0; const delays = [];
  const out = await q.enqueue({ key: "r", onRetry: (i) => delays.push(i.delayMs), run: async () => { n++; if (n < 3) { const e = new Error("429"); e.status = 429; throw e; } return "done"; } });
  assert.equal(out, "done"); assert.equal(n, 3); assert.deepEqual(delays, [10, 20]);
  let m = 0;
  await assert.rejects(() => q.enqueue({ key: "f", run: async () => { m++; const e = new Error("bad"); e.status = 400; throw e; } }), /bad/);
  assert.equal(m, 1);
  let h = 0; const hd = [];
  await q.enqueue({ key: "hint", onRetry: (i) => hd.push(i.delayMs), run: async () => { h++; if (h < 2) { const e = new Error("429"); e.status = 429; e.retryAfterMs = 40; throw e; } } });
  assert.ok(hd[0] >= 40);
});

test("ComicQueue: gives up after maxAttempts; cancelGroup rejects queued and running work", async () => {
  const q = new E.ComicQueue({ baseDelayMs: 1, jitter: 0, maxAttempts: 3, lanes: { text: { max: 2, gapMs: 0 } } });
  let n = 0;
  await assert.rejects(() => q.enqueue({ key: "x", run: async () => { n++; const e = new Error("busy"); e.status = 503; throw e; } }), /busy/);
  assert.equal(n, 3);
  const q2 = new E.ComicQueue({ maxConcurrent: 1, lanes: { text: { max: 1, gapMs: 0 } } });
  const a = q2.enqueue({ key: "a", group: "g", run: async ({ signal }) => { await new Promise((r) => setTimeout(r, 30)); return "a"; } });
  const b = q2.enqueue({ key: "b", group: "g", run: async () => "b" });
  const c = q2.enqueue({ key: "c", group: "other", run: async () => "c" });
  const ra = assert.rejects(() => a, (e) => e.cancelled); // handlers first: cancelGroup rejects synchronously
  const rb = assert.rejects(() => b, (e) => e.cancelled);
  q2.cancelGroup("g");
  await ra; await rb;
  assert.equal(await c, "c");
});

test("generateChapterPages: ONE request per page, cached system prompt reused, partial resume pays only for the missing page", async () => {
  const q = new E.ComicQueue({ lanes: { text: { max: 2, gapMs: 0 } } });
  const ctx = ctxOf();
  const seenSystems = new Set(); let calls = 0;
  const callText = async (system, user) => { calls++; seenSystems.add(system); return framesJson(4); };
  const base = { queue: q, callText, parseJson: JSON.parse, ctx, plan, group: "g1", promptParams: { storyTitle: "Lighthouse", chapterIndex: 0, totalChapters: 3, chapterTitle: "The Map", chapterSummary: "", prevEntry: null, nextEntry: { title: "Next" }, isLastChapter: false } };
  const res = await E.generateChapterPages(base);
  assert.equal(calls, 2);
  assert.equal(seenSystems.size, 1);
  assert.equal(res.pages.length, 2);
  assert.equal(res.recap, "Maya found a map.");
  calls = 0;
  const res2 = await E.generateChapterPages({ ...base, group: "g1b", partial: { pages: res.pages.slice(0, 1), locations: res.locations } });
  assert.equal(calls, 1);
  assert.equal(res2.pages.length, 2);
});

test("generateChapterPages: a bad answer is repaired in-place (cheap retry), then succeeds", async () => {
  const q = new E.ComicQueue({ lanes: { text: { max: 2, gapMs: 0 } } });
  const ctx = ctxOf(); let calls = 0; const users = [];
  const callText = async (s, u) => { calls++; users.push(u); return calls === 1 ? "not json at all" : framesJson(4); };
  const res = await E.generateChapterPages({ queue: q, callText, parseJson: JSON.parse, ctx, plan: { ...plan, pages: 1 }, group: "g2", promptParams: { storyTitle: "t", chapterIndex: 1, totalChapters: 3, chapterTitle: "T", prevEntry: null, nextEntry: null, isLastChapter: false } });
  assert.equal(calls, 2);
  assert.match(users[1], /NOT VALID JSON/);
  assert.equal(res.pages.length, 1);
});

test("delta edit: dialogue change is free (no redraw); expression change redraws only that panel with the same seed", () => {
  const ctx = ctxOf();
  const r = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 0 });
  const panel = { ...r.page.panels[1], image: "data:image/png;base64,AAA", status: "done", seed: 123 };
  const t = E.applyPanelEdit(panel, { bubbles: [{ who: "Maya", kind: "shout", text: "Wow!" }] });
  assert.equal(t.redraw, false); assert.equal(t.panel.image, panel.image); assert.equal(t.panel.status, "done");
  const v = E.applyPanelEdit(panel, { face: "Maya terrified, Bolt calm" });
  assert.equal(v.redraw, true); assert.equal(v.panel.status, "queued"); assert.equal(v.panel.seed, 123);
  assert.equal(v.panel.redrawFrom, panel.image);
  assert.match(v.panel.scene, /terrified/);
  assert.match(E.buildEditInstruction(v.panel.redrawBase, v.panel), /Change ONLY: facial expressions: Maya terrified/);
  // a second edit before the redraw finishes still diffs against what the picture really shows
  const v2 = E.applyPanelEdit(v.panel, { fx: "sweat drops" });
  assert.equal(v2.panel.redrawBase.face, panel.face);
  // stage 2: editing a not-yet-drawn panel is free script editing, no redraw is requested
  const planned = { ...panel, image: null, status: "planned" };
  const s2 = E.applyPanelEdit(planned, { face: "Maya terrified, Bolt calm" });
  assert.equal(s2.redraw, false); assert.equal(s2.panel.status, "planned"); assert.match(s2.panel.scene, /terrified/);
  const none = E.applyPanelEdit(panel, { narration: panel.narration });
  assert.equal(none.redraw, false); assert.equal(none.kind, "none");
});

test("asset library: stores, LRU-evicts by count and bytes, skips oversize, plates and purge work", () => {
  const store = mkStore();
  const lib = new E.ComicAssetLibrary(store, { maxImages: 3, maxBytes: 1000, maxItemBytes: 400 });
  assert.equal(lib.putImage("h1", "x".repeat(300), { story: "s1" }), true);
  assert.equal(lib.putImage("big", "x".repeat(500)), false);
  lib.putImage("h2", "y".repeat(300), { story: "s1" });
  lib.getImage("h1"); // touch → h2 becomes oldest
  lib.putImage("h3", "z".repeat(300), { story: "s2" });
  lib.putImage("h4", "w".repeat(300), { story: "s2" }); // 1200 bytes > 1000 → evict oldest until fits
  assert.equal(lib.getImage("h2"), null);
  assert.ok(lib.stats().bytes <= 1000);
  assert.ok(lib.putPlate("s2", "L1", "plate-data"));
  assert.equal(lib.getPlate("s2", "L1"), "plate-data");
  lib.purgeStory("s2");
  assert.equal(lib.getImage("h3"), null);
  assert.equal(lib.getPlate("s2", "L1"), null);
});

test("progressive workflow: planned → approve queues only page 1 → lazy page queue", () => {
  const ctx = ctxOf();
  const p0 = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 0 }).page;
  const p1 = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 1 }).page;
  let comic = E.newComic([p0, p1]);
  assert.equal(comic.stage, "review");
  assert.ok(comic.pages.every((pg) => E.pageState(pg).idle));
  comic = E.approveComic(comic, { renderPages: [0] });
  assert.equal(comic.stage, "approved");
  assert.equal(E.pageState(comic.pages[0]).queued, 4);
  assert.ok(E.pageState(comic.pages[1]).idle);
  comic = { ...comic, pages: [comic.pages[0], E.queuePage(comic.pages[1])] };
  assert.equal(E.pageState(comic.pages[1]).queued, 4);
});

test("compilePanelPrompt uses only the characters in the frame and isPlateShot detects empty establishing shots", () => {
  const ctx = ctxOf();
  const page = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 0 }).page;
  const style = { head: "HEAD", keywords: "KW", imageStyle: "IMG", negative: "NEG" };
  const solo = { ...page.panels[1], charIds: ["C2"], who: ["Bolt"] };
  const p = E.compilePanelPrompt({ style, ctx, panel: solo, page, prevPanel: page.panels[0] });
  assert.match(p, /Bolt: small round blue robot/);
  assert.doesNotMatch(p, /red braids/);
  assert.ok(p.startsWith("HEAD") && p.endsWith("HEAD"));
  assert.equal(E.isPlateShot({ charIds: [], who: [], cam: "establishing", loc: "Beach", locId: "L1" }), true);
  assert.equal(E.plateKeyOf({ loc: "Old  Beach" }), E.plateKeyOf({ loc: "old beach" }));
  assert.equal(E.isPlateShot({ charIds: ["C1"], who: ["Maya"], cam: "establishing", loc: "Beach", locId: "L1" }), false);
});

test("stats count Anthropic prompt-cache usage", () => {
  const s = new E.ComicStats(mkStore());
  s.noteAnthropicUsage({ cache_read_input_tokens: 900, cache_creation_input_tokens: 100 });
  s.inc("textOnlyEdits"); s.inc("imageCacheHits", 2);
  assert.equal(s.d.promptCacheReadTokens, 900);
  assert.equal(s.avoidedCalls, 3);
});

test("looksLikeLimitCard: flags the flat yellow / peach 'free limit reached' cards, never a normal cartoon panel", () => {
  const W = 48, H = 36;
  const fill = (fn) => { const a = new Uint8ClampedArray(W * H * 4); for (let i = 0; i < W * H; i++) { const [r, g, b] = fn(i % W, Math.floor(i / W)); a.set([r, g, b, 255], i * 4); } return a; };
  // card: yellow background (252,213,107) with a dark text band and a light badge ≈ 25% of the area
  const yellow = fill((x, y) => (y > 14 && y < 24 && x > 4 && x < 40 ? [30, 25, 10] : y > 30 && x < 22 ? [245, 235, 215] : [252, 213, 107]));
  const peach = fill((x, y) => (y > 14 && y < 22 && x > 3 && x < 44 ? [20, 20, 10] : [254, 230, 190]));
  assert.equal(E.looksLikeLimitCard(yellow, W, H), true);
  assert.equal(E.looksLikeLimitCard(peach, W, H), true);
  // a cartoon panel: sky, ground, a figure, outlines — no single colour dominates
  const art = fill((x, y) => (y < 14 ? [140 + (x % 9) * 4, 190, 230] : y < 26 ? (x > 18 && x < 30 ? [220, 80, 60] : [90, 160, 90]) : [200 + (x % 5) * 6, 160, 110]));
  assert.equal(E.looksLikeLimitCard(art, W, H), false);
  // a mostly flat BLUE sky panel is not a warm card
  assert.equal(E.looksLikeLimitCard(fill(() => [120, 180, 235]), W, H), false);
  assert.equal(E.looksLikeLimitCard(null, W, H), false);
});


test("Style Bible + image batch: one anchor for every panel, full cast looks, place continuity, ONE fixed book seed", () => {
  const ctx = ctxOf();
  const page = E.normalizePage(JSON.parse(framesJson(4)), { plan, ctx, pageIndex: 0 }).page;
  const page2 = { ...page, setting: "Same beach, stormy", panels: page.panels.map((p) => ({ ...p, id: p.id + "b" })) };
  const comic = E.approveComic(E.newComic([page, page2]), { renderPages: [0, 1] });
  const style = { head: "HEAD", keywords: "KW", imageStyle: "IMG", negative: "NEG" };
  const batch = E.buildImageBatch({ pages: comic.pages, ctx, style, chapterKey: "c0", bookSeed: ctx.bookSeed });
  assert.equal(batch.length, 8);
  assert.equal(new Set(batch.map((b) => b.seed)).size, 1); // same seed everywhere
  assert.ok(batch.every((b) => b.prompt.startsWith("HEAD") && b.prompt.endsWith("HEAD") && b.prompt.includes("KW") && b.prompt.includes("NEG")));
  assert.ok(batch.every((b) => /Maya: 10yo girl, red braids/.test(b.prompt) && /Bolt: small round blue robot/.test(b.prompt)));
  // page 2 uses another setting, but the place keeps the look it had when first drawn
  assert.match(batch[4].prompt, /Background continuity \(Windy beach always looks like this\): A windy beach/);
  assert.equal(new Set(batch.map((b) => b.hash)).size, 8); // distinct prompts → distinct cache keys
  // frames without ids still get their characters (by name)
  const noIds = { ...page.panels[1], charIds: [], who: ["Bolt"] };
  assert.match(E.compilePanelPrompt({ style, ctx, panel: noIds, page, prevPanel: null }), /Bolt: small round blue robot/);
  // only queued panels are batched by default
  assert.equal(E.buildImageBatch({ pages: [page], ctx, style, chapterKey: "c0" }).length, 0);
});

test("ComicQueue: a lane's max can be a function (image concurrency follows the configured provider)", async () => {
  let max = 1; let running = 0; let peak = 0;
  const q = new E.ComicQueue({ maxConcurrent: 5, lanes: { image: { max: () => max, gapMs: 0 } } });
  const job = (k) => q.enqueue({ key: k, lane: "image", run: async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 15)); running--; return k; } });
  await Promise.all([job("a"), job("b"), job("c")]);
  assert.equal(peak, 1);
  max = 3; peak = 0;
  await Promise.all([job("d"), job("e"), job("f")]);
  assert.equal(peak, 3);
});
