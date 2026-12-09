// comicEngine.js — the "smart comic" pipeline of חדר קריאה.
// © 2026 Yonatan Eliyahu Lipshitz — AS-IS, personal use only.
//
// This module is deliberately FREE of app globals (no appStorage, no callClaude, no React):
// everything it needs from the app is injected, so it can be unit-tested in plain Node
// (see tests/comicEngine.test.mjs) and the 34k-line app.jsx only needs thin adapters.
//
// The five pillars (see the architecture directive):
//   1. Page-level JSON batching ........ buildPageUserPrompt / normalizePage / generateChapterPages
//   2. Throttled queue + fallback ....... ComicQueue + ProviderRouter
//   3. Persistent context & style cache . buildPersistentContext (stable system block → prompt caching)
//   4. 3-stage progressive workflow ..... plan → review (stage "review") → lazy render (stage "approved")
//   5. Local asset library + delta edits  ComicAssetLibrary + applyPanelEdit
//
// Comic data model (chapter.comic), version 2:
//   { v: 2, stage: "review" | "approved",
//     pages: [{ setting, sum, panels: [{
//        id, scene, narration, bubbles:[{who,kind,text}],
//        loc, locId, charIds:[], who:[names], act, face, cam, fx,
//        image, status: "planned"|"queued"|"done"|"failed", error, seed, promptHash, redrawFrom? }] }] }
// Legacy (v-less) comics keep working: their panels use status "loading" and the old renderer.

export const COMIC_ENGINE_VERSION = 2;

// ───────────────────────────── small utilities ─────────────────────────────

/** Fast, well-distributed 53-bit string hash (cyrb53) → base-36 string. Used for cache keys. */
export function hash53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function comicClean(t) {
  return String(t == null ? "" : t)
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`#]+/g, "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}
const HEBREW_RE = /[\u0590-\u05FF]/;

export class CancelledError extends Error {
  constructor(msg = "cancelled") { super(msg); this.name = "CancelledError"; this.cancelled = true; }
}
export class ScriptRejectedError extends Error {
  constructor(msg) { super(msg); this.name = "ScriptRejectedError"; }
}
export class AllProvidersFailedError extends Error {
  constructor(errors, { retryable = true, retryAfterMs = null } = {}) {
    const last = errors.length ? errors[errors.length - 1].error : null;
    super(`all providers failed${last && last.message ? `: ${last.message}` : ""}`);
    this.name = "AllProvidersFailedError";
    this.errors = errors;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.status = retryable ? 429 : (last && last.status) || 500;
    this.cause = last;
  }
}

// ───────────────── error classification (provider-agnostic) ─────────────────
// kind: "rate"      → provider is throttled, honour retryAfterMs, try ANOTHER provider now
//       "transient" → overloaded / network / timeout: short pause, other provider, retry later
//       "config"    → missing/invalid key, forbidden: skip this provider for a long while
//       "fatal"     → the request itself is wrong for this provider (400/404): skip it, don't retry same
//       "cancel"    → user cancelled
export function classifyError(e, retryHint) {
  if (!e) return { kind: "transient", retryAfterMs: null };
  if (e.cancelled || e.name === "AbortError" || e.name === "CancelledError") return { kind: "cancel", retryAfterMs: null };
  const hint = typeof retryHint === "function" ? retryHint(e) : e.retryAfterMs != null ? e.retryAfterMs : null;
  if (e.name === "AllProvidersFailedError") return { kind: e.retryable ? "rate" : "fatal", retryAfterMs: e.retryAfterMs != null ? e.retryAfterMs : hint };
  if (e.name === "MissingApiKeyError" || e.missingKey) return { kind: "config", retryAfterMs: null };
  const s = e.status;
  if (s === 429) return { kind: "rate", retryAfterMs: hint };
  if (s === 401 || s === 403) return { kind: "config", retryAfterMs: null };
  if (s === 408 || s === 409 || s === 425 || s === 500 || s === 502 || s === 503 || s === 504 || s === 529) return { kind: "transient", retryAfterMs: hint };
  if (e.isNetworkError || e.isTimeout) return { kind: "transient", retryAfterMs: hint };
  if (s === 400 || s === 404 || s === 413 || s === 422) return { kind: "fatal", retryAfterMs: null };
  return { kind: "transient", retryAfterMs: hint };
}

// ═════════════════════ PILLAR 2a — provider router (fallback) ═════════════════════
/**
 * Runs `call(providerId)` against an ordered list of providers. A provider that is rate-limited,
 * overloaded or broken is parked for a while and the SAME request moves on to the next one without
 * the caller noticing. When every provider is parked it waits (bounded) for the earliest to return.
 *
 * options:
 *   list()              → ordered provider ids that are configured (app decides order / cooldowns)
 *   waitMs(id, need)    → optional extra "not ready for N ms" signal from the app's own ledger (TPM etc.)
 *   noProviderError()   → error to throw when list() is empty (e.g. MissingApiKeyError)
 *   onSwitch / onWait / onSuccess  → UI + statistics hooks
 */
export class ProviderRouter {
  constructor(opts = {}) {
    this.list = opts.list || (() => []);
    this.waitMsFn = opts.waitMs || null;
    this.classify = opts.classify || ((e) => classifyError(e, opts.retryHint));
    this.sleep = opts.sleep || defaultSleep;
    this.now = opts.now || Date.now;
    this.maxWaitMs = opts.maxWaitMs != null ? opts.maxWaitMs : 90000;
    this.defaultRateBlockMs = opts.defaultRateBlockMs != null ? opts.defaultRateBlockMs : 20000;
    this.transientBlockMs = opts.transientBlockMs != null ? opts.transientBlockMs : 6000;
    this.configBlockMs = opts.configBlockMs != null ? opts.configBlockMs : 30 * 60 * 1000;
    this.fatalBlockMs = opts.fatalBlockMs != null ? opts.fatalBlockMs : 10 * 60 * 1000;
    this.maxBlockMs = opts.maxBlockMs != null ? opts.maxBlockMs : 120000;
    this.noProviderError = opts.noProviderError || (() => new Error("no providers configured"));
    this.onSwitch = opts.onSwitch || null;
    this.onWait = opts.onWait || null;
    this.onSuccess = opts.onSuccess || null;
    this.blockedUntil = Object.create(null);
    this.lastProvider = null;
  }

  _readyAt(id, need) {
    let t = this.blockedUntil[id] || 0;
    if (this.waitMsFn) t = Math.max(t, this.now() + Math.max(0, this.waitMsFn(id, need) || 0));
    return t;
  }
  isReady(id, need = 0) { return this._readyAt(id, need) <= this.now(); }
  block(id, ms) { this.blockedUntil[id] = Math.max(this.blockedUntil[id] || 0, this.now() + ms); }
  snapshot() {
    const t = this.now();
    const out = {};
    for (const id of Object.keys(this.blockedUntil)) if (this.blockedUntil[id] > t) out[id] = this.blockedUntil[id] - t;
    return out;
  }

  async run(call, { need = 0, signal = null } = {}) {
    const errors = [];
    const started = this.now();
    let lastId = null;
    for (;;) {
      if (signal && signal.aborted) throw new CancelledError();
      const ids = this.list();
      if (!ids || !ids.length) throw this.noProviderError();
      const t = this.now();
      const ready = ids.filter((id) => this._readyAt(id, need) <= t);
      if (!ready.length) {
        const soonest = Math.min(...ids.map((id) => this._readyAt(id, need)));
        const wait = Math.max(0, soonest - t);
        const elapsed = t - started;
        if (elapsed + wait > this.maxWaitMs) {
          // Everything is parked for longer than we are willing to hold this one request: tell the
          // queue, which retries later with back-off (the user's workflow is never broken).
          const onlyHardFails = errors.length && errors.every((x) => x.kind === "config" || x.kind === "fatal");
          throw new AllProvidersFailedError(errors, { retryable: !onlyHardFails, retryAfterMs: wait });
        }
        if (this.onWait) this.onWait({ waitMs: wait, providers: ids });
        await this.sleep(Math.min(Math.max(wait, 200), 4000));
        continue;
      }
      let anyRetryable = false;
      for (const id of ready) {
        if (signal && signal.aborted) throw new CancelledError();
        if (lastId && lastId !== id && this.onSwitch) this.onSwitch({ from: lastId, to: id });
        lastId = id;
        try {
          const value = await call(id);
          this.lastProvider = id;
          if (this.onSuccess) this.onSuccess(id);
          return value;
        } catch (e) {
          const c = this.classify(e);
          if (c.kind === "cancel") throw e;
          errors.push({ id, error: e, kind: c.kind });
          if (c.kind === "rate") {
            this.block(id, Math.min(this.maxBlockMs, c.retryAfterMs != null ? c.retryAfterMs + 250 : this.defaultRateBlockMs));
            anyRetryable = true;
          } else if (c.kind === "transient") {
            this.block(id, Math.min(this.maxBlockMs, c.retryAfterMs != null ? c.retryAfterMs : this.transientBlockMs));
            anyRetryable = true;
          } else if (c.kind === "config") this.block(id, this.configBlockMs);
          else this.block(id, this.fatalBlockMs);
        }
      }
      // Whole pass failed. Hard failures everywhere (bad keys / bad request) → no point waiting.
      if (!anyRetryable && ids.every((id) => this._readyAt(id, need) > this.now())) {
        throw new AllProvidersFailedError(errors, { retryable: false });
      }
    }
  }
}

// ═════════════════════ PILLAR 2b — throttled task queue ═════════════════════
/**
 * Asynchronous queue with lanes ("text", "image"), a global concurrency cap (default 2), a minimum
 * gap between starts per lane, priorities, de-duplication by key, group cancellation and
 * exponential back-off (with jitter, honouring provider retry hints) for rate-limit errors.
 *
 * task: { key, lane, group, priority = 1 (higher runs first), label, maxAttempts, run({attempt, signal}), onRetry(info) }
 * enqueue() returns a promise for run()'s result; enqueueing a key that is already queued/running
 * returns the SAME promise (that is one of the savings: no duplicated work).
 */
export class ComicQueue {
  constructor(opts = {}) {
    this.maxConcurrent = opts.maxConcurrent != null ? opts.maxConcurrent : 2;
    this.lanes = { text: { max: 2, gapMs: 300 }, image: { max: 1, gapMs: 0 }, ...(opts.lanes || {}) };
    this.maxAttempts = opts.maxAttempts != null ? opts.maxAttempts : 4;
    this.baseDelayMs = opts.baseDelayMs != null ? opts.baseDelayMs : 1500;
    this.maxDelayMs = opts.maxDelayMs != null ? opts.maxDelayMs : 60000;
    this.jitter = opts.jitter != null ? opts.jitter : 0.25;
    this.classify = opts.classify || ((e) => classifyError(e, opts.retryHint));
    this.sleep = opts.sleep || defaultSleep;
    this.now = opts.now || Date.now;
    this.random = opts.random || Math.random;
    this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer || ((t) => clearTimeout(t));
    this.queued = [];
    this.running = new Map();
    this.byKey = new Map();
    this.lastStart = Object.create(null);
    this.paused = false;
    this.timer = null;
    this.seq = 0;
    this.listeners = new Set();
    this.emitScheduled = false;
    this.idleWaiters = [];
    this.stats = { done: 0, failed: 0, retried: 0, deduped: 0, cancelled: 0 };
    this.note = null; // last human-readable event (shown in the UI)
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit() {
    if (this.emitScheduled) return;
    this.emitScheduled = true;
    Promise.resolve().then(() => {
      this.emitScheduled = false;
      const snap = this.snapshot();
      this.listeners.forEach((fn) => { try { fn(snap); } catch (e) { /* a broken listener must never break the queue */ } });
      if (!this.queued.length && !this.running.size) {
        const w = this.idleWaiters; this.idleWaiters = []; w.forEach((r) => r());
      }
    });
  }
  setNote(n) { this.note = n; this._emit(); }

  snapshot() {
    const t = this.now();
    const nextAt = this.queued.reduce((m, x) => (x.notBefore > t ? Math.min(m, x.notBefore) : m), Infinity);
    return {
      running: [...this.running.values()].map((x) => ({ key: x.key, lane: x.lane, label: x.label, attempt: x.attempt })),
      queued: this.queued.length,
      queuedByLane: this.queued.reduce((o, x) => { o[x.lane] = (o[x.lane] || 0) + 1; return o; }, {}),
      nextRetryInMs: nextAt === Infinity ? null : nextAt - t,
      paused: this.paused,
      note: this.note,
      stats: { ...this.stats },
    };
  }
  isBusy() { return this.queued.length > 0 || this.running.size > 0; }
  hasKey(key) { return this.byKey.has(key); }
  drain() { return this.isBusy() ? new Promise((r) => this.idleWaiters.push(r)) : Promise.resolve(); }
  pause() { this.paused = true; this._emit(); }
  resume() { this.paused = false; this._pump(); this._emit(); }

  enqueue(task) {
    if (task.key && this.byKey.has(task.key)) {
      this.stats.deduped++;
      return this.byKey.get(task.key).promise;
    }
    const item = {
      key: task.key || `anon-${++this.seq}`,
      lane: task.lane || "text",
      group: task.group || null,
      priority: task.priority != null ? task.priority : 1,
      label: task.label || "",
      maxAttempts: task.maxAttempts || this.maxAttempts,
      run: task.run,
      onRetry: task.onRetry || null,
      attempt: 0,
      notBefore: 0,
      order: ++this.seq,
      controller: typeof AbortController !== "undefined" ? new AbortController() : { signal: { aborted: false }, abort() { this.signal.aborted = true; } },
    };
    item.promise = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
    this.byKey.set(item.key, item);
    this.queued.push(item);
    this._pump();
    this._emit();
    return item.promise;
  }

  cancelGroup(group) {
    let n = 0;
    for (const item of [...this.queued]) {
      if (item.group === group) { this.queued.splice(this.queued.indexOf(item), 1); this._finish(item, "reject", new CancelledError()); n++; }
    }
    for (const item of this.running.values()) {
      if (item.group === group) { item.cancelled = true; try { item.controller.abort(); } catch (e) { /* ignore */ } n++; }
    }
    this.stats.cancelled += n;
    this._emit();
    return n;
  }
  cancelKey(key) {
    const item = this.byKey.get(key);
    if (!item) return false;
    if (this.queued.includes(item)) { this.queued.splice(this.queued.indexOf(item), 1); this._finish(item, "reject", new CancelledError()); this.stats.cancelled++; }
    else { item.cancelled = true; try { item.controller.abort(); } catch (e) { /* ignore */ } }
    this._emit();
    return true;
  }

  _finish(item, how, val) {
    this.byKey.delete(item.key);
    if (how === "resolve") item.resolve(val); else item.reject(val);
  }

  _laneRunning(lane) { let n = 0; for (const x of this.running.values()) if (x.lane === lane) n++; return n; }

  _pump() {
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
    if (this.paused) return;
    for (;;) {
      if (this.running.size >= this.maxConcurrent) return;
      const t = this.now();
      let wake = Infinity;
      const eligible = [];
      for (const item of this.queued) {
        const lane = this.lanes[item.lane] || { max: 1, gapMs: 0 };
        const laneMax = typeof lane.max === "function" ? lane.max() : lane.max; // may change at run time (e.g. a paid image key was added)
        if (this._laneRunning(item.lane) >= laneMax) continue;
        const gapAt = (this.lastStart[item.lane] || 0) + (lane.gapMs || 0);
        const ready = Math.max(item.notBefore, gapAt);
        if (ready > t) { wake = Math.min(wake, ready); continue; }
        eligible.push(item);
      }
      if (!eligible.length) {
        if (wake !== Infinity) this.timer = this.setTimer(() => { this.timer = null; this._pump(); }, Math.max(5, wake - t));
        return;
      }
      eligible.sort((a, b) => b.priority - a.priority || a.order - b.order);
      this._start(eligible[0]);
    }
  }

  _start(item) {
    this.queued.splice(this.queued.indexOf(item), 1);
    item.attempt++;
    this.running.set(item.key, item);
    this.lastStart[item.lane] = this.now();
    this._emit();
    Promise.resolve()
      .then(() => item.run({ attempt: item.attempt, signal: item.controller.signal, queue: this }))
      .then((val) => {
        this.running.delete(item.key);
        if (item.cancelled) { this.stats.cancelled++; this._finish(item, "reject", new CancelledError()); }
        else { this.stats.done++; this._finish(item, "resolve", val); }
      })
      .catch((e) => {
        this.running.delete(item.key);
        if (item.cancelled) { this.stats.cancelled++; return this._finish(item, "reject", new CancelledError()); }
        const c = this.classify(e);
        const retryable = c.kind === "rate" || c.kind === "transient";
        if (retryable && item.attempt < item.maxAttempts) {
          const expo = Math.min(this.maxDelayMs, this.baseDelayMs * Math.pow(2, item.attempt - 1));
          const jit = 1 + (this.random() * 2 - 1) * this.jitter;
          const delay = Math.min(180000, Math.max(c.retryAfterMs != null ? c.retryAfterMs : 0, Math.round(expo * jit)));
          item.notBefore = this.now() + delay;
          this.stats.retried++;
          this.note = { kind: c.kind, label: item.label, delayMs: delay, attempt: item.attempt };
          if (item.onRetry) { try { item.onRetry({ attempt: item.attempt, delayMs: delay, kind: c.kind, error: e }); } catch (_) { /* ignore */ } }
          this.queued.push(item); // same order number → keeps its place among equals
        } else {
          this.stats.failed++;
          this._finish(item, "reject", e);
        }
      })
      .finally(() => { this._pump(); this._emit(); });
  }
}

// ═════════════════════ PILLAR 3 — persistent context & style cache ═════════════════════

/** Stable ids for the cast: C1, C2 … Existing ids never change; new characters are appended. */
export function buildCharacterSheet(bible, existing = []) {
  const out = existing.map((c) => ({ ...c }));
  const cast = bible && Array.isArray(bible.cast) ? bible.cast : [];
  for (const c of cast) {
    if (!c || !c.name) continue;
    const name = comicClean(c.name).slice(0, 40);
    const found = out.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (found) {
      const look = comicClean(c.look).slice(0, 220);
      if (look && look !== found.look) found.look = look;
      if (c.role && !found.role) found.role = comicClean(c.role).slice(0, 160);
    } else {
      out.push({ id: `C${out.length + 1}`, name, role: comicClean(c.role).slice(0, 160), look: comicClean(c.look).slice(0, 220), seed: parseInt(hash53(name), 36) % 1000000000 });
    }
  }
  return out;
}

/**
 * The persistent context: everything about the book that does NOT change from frame to frame.
 * `system` is byte-for-byte identical on every request of a book (as long as the cast does not
 * change) — which is exactly what provider-side prompt caching needs (Anthropic cache_control,
 * and the implicit prefix caching of OpenAI / Groq / Gemini). Per-request facts go in the user
 * prompt ("delta"), never here.
 */
export function buildPersistentContext({ storyId, storyTitle, level, info, plan, bible, styleNotes, previous }) {
  const cast = buildCharacterSheet(bible, previous && previous.cast ? previous.cast : []);
  const castText = cast.length
    ? cast.map((c) => `${c.id} ${c.name}${c.role ? ` — ${c.role}` : ""}${c.look ? ` [LOOK: ${c.look}]` : ""}`).join("\n")
    : "(no fixed cast yet — invent memorable characters and give each a short name)";
  const arc = bible && bible.arc ? `\nOVERALL ARC (each chapter is a different stage of it): ${comicClean(bible.arc).slice(0, 600)}` : "";
  const system = [
    "You are the scriptwriter of an ORIGINAL comic book for Hebrew-speaking ESL learners. Never use existing comic, cartoon, film or game characters; never copy a published work. All spoken and narrated text is plain English, no markup, no emojis.",
    `BOOK: "${comicClean(storyTitle)}".${arc}`,
    `LEVEL ${level} (CEFR ${info.band}) — applies to EVERY word in every bubble and caption. Grammar: ${info.tense} Vocabulary: ${info.vocab} Bubble lines: natural speech, at most about ${plan.maxBubble} words each (${info.sentence}).`,
    `ART STYLE GUIDE (fixed for the whole book; the artist applies it — you NEVER describe looks, colours or line style): ${styleNotes || "classic cartoon comic album, clean black ink outlines, flat colours."}`,
    `CAST SHEET (the artist already knows these looks; refer to characters ONLY by ID in "who" and "by", and by first name inside sentences):\n${castText}`,
    "FILM FIRST: think like a movie director cutting a page. A clear chain of cause and effect; every frame continues the previous one (next instant, a reaction, a close-up of what was just said, or an explicit cut) and has a purpose and a verb. Establishing shot when the place changes, a reaction after every surprise, close-ups at emotional moments, big action spread over several frames. Characters mostly DO things that move the plot (run, climb, grab, dodge, chase, build, search, hide); stillness only when it is the point. Expressions change from frame to frame; present characters keep position, clothes and props. DRAWN cartoon wording only (no cinematic / realistic / 3D words); no text inside pictures; whole characters inside the frame.",
    "STORY: a real story, not a lesson — goal or problem, jokes or tension, distinct voices, new events in every frame, no repeated lines. Tell it through lively dialogue and visible action; silent action frames are welcome.",
    `HARD RULES — your reply is used exactly as written and is NOT re-checked or sent back for fixing, so comply on the FIRST pass: (1) valid JSON only, in the shape below; (2) EXACTLY ${plan.panels} frames on every page; (3) English only in every bubble and caption — never Hebrew, never transliteration; (4) at most ${plan.maxBubblesPerPanel} bubbles per frame, each of at most about ${plan.maxBubble} words, and speech in most frames; (5) never repeat a line of dialogue anywhere in the book; (6) captions at most 16 words, never describe what the picture already shows; (7) never describe looks, colours or line style (the artist owns the cast sheet and the art style guide above).`,
    `REPLY WITH ONLY THIS JSON (no fences, no commentary):\n{"page":{"setting":"recurring place + its look, one line","sum":"one sentence, max 25 words: what happened on this page","frames":[{"loc":"a KNOWN PLACE id (L1…) or a NEW short place name","who":["C1"],"act":"ONE vivid 15-30 word sentence: what is drawn right now","face":"each visible character's expression, max 8 words","cam":"establishing|medium|close-up|reaction|over-shoulder|low|high|insert","fx":"drawn effect (speed lines, impact burst, sweat drops, dust, sparkles) or empty","nar":"optional caption up to 16 words, at most one frame in three, else empty","say":[{"by":"C1","k":"say|think|shout","t":"line"}]}]},"recap":"ONLY on the final page of the chapter: 3-4 sentence factual recap, else omit"}`,
  ].join("\n\n");
  return {
    v: COMIC_ENGINE_VERSION,
    storyId,
    cast,
    locations: previous && previous.locations ? previous.locations.map((l) => ({ ...l })) : [],
    plan,
    system,
    systemHash: hash53(system),
    bookSeed: parseInt(hash53(String(storyId || "book")), 36) % 1000000000,
  };
}

export function locationsText(ctx) {
  const locs = (ctx && ctx.locations) || [];
  return locs.length ? locs.map((l) => `${l.id} ${l.name}`).join("; ") : "none yet";
}

/** The small per-request "delta" prompt: only what changes between pages. */
export function buildPageUserPrompt({ ctx, storyTitle, subtopic, chapterIndex, totalChapters, chapterTitle, chapterSummary, prevEntry, nextEntry, prevExcerpt, storySoFar, pageIndex, pageCount, framesPerPage, prevPageSum, isLastChapter, retryNote }) {
  const lastPage = pageIndex + 1 === pageCount;
  const lines = [
    `Chapter ${chapterIndex + 1}/${totalChapters}: "${chapterTitle}"${chapterSummary ? ` — ${chapterSummary}` : ""}${subtopic && pageIndex === 0 && chapterIndex === 0 ? ` (subtopic: ${subtopic})` : ""}`,
  ];
  if (pageIndex === 0) {
    lines.push(prevEntry ? `Previous chapter: "${prevEntry.title}"${prevEntry.summary ? ` — ${prevEntry.summary}` : ""}` : "This is the opening chapter.");
    if (prevExcerpt) lines.push(`Previous chapter ended: "...${String(prevExcerpt).slice(-250)}"`);
    if (storySoFar) lines.push(`Story so far (ALREADY TOLD — never retell; move FORWARD):\n${String(storySoFar).slice(-1200)}`);
  } else {
    lines.push(`Previous page of this chapter: ${prevPageSum || "(continue directly)"}`);
  }
  if (lastPage) {
    lines.push(nextEntry ? `PRIVATE hint — open toward the next chapter "${nextEntry.title}"${nextEntry.summary ? ` (${nextEntry.summary})` : ""} in the last frame; never mention it.` : isLastChapter ? "FINAL page of the FINAL chapter — resolve the story satisfyingly." : "");
  }
  lines.push(`KNOWN PLACES: ${locationsText(ctx)}`);
  lines.push(`Write page ${pageIndex + 1} of ${pageCount} with EXACTLY ${framesPerPage} frames (left to right, top to bottom).${lastPage ? " Include the \"recap\" field." : ""}`);
  if (retryNote) lines.push(retryNote);
  return lines.filter(Boolean).join("\n");
}

export function planFor(level, info) {
  const pages = Math.max(1, Math.min(3, Math.round(info.wordsPerChapter / 300)));
  const pl = (info && info.pacingLevel) || level; // difficulty-equivalent level (see pacingLevel in the curriculum)
  const panels = pl <= 4 ? 4 : 6;
  const maxBubble = Math.max(8, Math.min(22, Math.round(6 + pl)));
  const maxBubblesPerPanel = pl >= 10 ? 3 : 2;
  return { pages, panels, maxBubble, maxBubblesPerPanel };
}

// ═════════════════════ PILLAR 1 — page JSON batching: validation ═════════════════════

function composeScene(f) {
  return [
    f.cam ? `${f.cam} shot.` : "",
    f.act,
    f.locName ? `Place: ${f.locName}.` : "",
    f.who && f.who.length ? `Characters: ${f.who.join(", ")}.` : "",
    f.face ? `Faces: ${f.face}.` : "",
    f.fx ? `Drawn effect: ${f.fx}.` : "",
  ].filter(Boolean).join(" ");
}
export { composeScene };

/**
 * Validates one page returned by the model and turns it into the panel objects the reader draws.
 * Returns { page, newLocations, recap } or { error }. Never rejects for a short/missing scene
 * (a rejection is a whole extra paid request) — it rebuilds the scene from what the frame says.
 */
export function normalizePage(parsed, { plan, ctx, pageIndex, isFinalPage }) {
  const raw = parsed && (parsed.page || (Array.isArray(parsed.frames) ? parsed : null));
  if (!raw || !Array.isArray(raw.frames || raw.panels)) return { error: "no page/frames in the JSON" };
  const frames = (raw.frames || raw.panels).slice(0, plan.panels);
  const minFrames = Math.max(2, Math.ceil(plan.panels * 0.66));
  if (frames.length < minFrames) return { error: `only ${frames.length} frames instead of ${plan.panels}` };

  const cast = ctx.cast || [];
  const byId = new Map(cast.map((c) => [String(c.id).toUpperCase(), c]));
  const byName = new Map(cast.map((c) => [c.name.toLowerCase(), c]));
  const byFirst = new Map(cast.map((c) => [c.name.toLowerCase().split(/\s+/)[0], c]));
  const resolve = (ref) => {
    const r = comicClean(ref);
    if (!r) return null;
    return byId.get(r.toUpperCase()) || byName.get(r.toLowerCase()) || byFirst.get(r.toLowerCase().split(/\s+/)[0]) || { id: null, name: r.slice(0, 40) };
  };

  const locs = ctx.locations.map((l) => ({ ...l }));
  const newLocations = [];
  const resolveLoc = (ref) => {
    const r = comicClean(ref);
    if (!r) return null;
    const byIdLoc = locs.find((l) => l.id.toUpperCase() === r.toUpperCase());
    if (byIdLoc) return byIdLoc;
    const byNameLoc = locs.find((l) => l.name.toLowerCase() === r.toLowerCase());
    if (byNameLoc) return byNameLoc;
    const loc = { id: `L${locs.length + 1}`, name: r.slice(0, 60) };
    locs.push(loc);
    newLocations.push(loc);
    return loc;
  };

  const panels = [];
  const warnings = [];
  let bubbleCount = 0;
  const seen = new Map();
  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i] || {};
    const whoRefs = (Array.isArray(fr.who) ? fr.who : fr.who ? [fr.who] : []).map(resolve).filter(Boolean);
    const loc = resolveLoc(fr.loc || fr.where);
    const act = comicClean(fr.act || fr.scene || fr.action).slice(0, 400);
    const face = comicClean(fr.face).slice(0, 120);
    const cam = comicClean(fr.cam).toLowerCase().slice(0, 20);
    const fx = comicClean(fr.fx).slice(0, 80);
    let narration = comicClean(fr.nar != null ? fr.nar : fr.narration);
    if (narration && HEBREW_RE.test(narration)) return { error: "a narration box is not English" };
    if (narration && narration.split(/\s+/).length > 34) narration = clipWords(narration, 34); // repair locally: a rejection is a whole extra paid request
    const bubbles = [];
    const rawSay = Array.isArray(fr.say) ? fr.say : Array.isArray(fr.bubbles) ? fr.bubbles : [];
    for (const rb of rawSay.slice(0, plan.maxBubblesPerPanel)) {
      let text = comicClean(rb && (rb.t != null ? rb.t : rb.text)).replace(/^["“”]+|["“”]+$/g, "");
      if (!text) continue;
      if (HEBREW_RE.test(text)) return { error: "a bubble contains non-English text" };
      if (text.split(/\s+/).length > plan.maxBubble * 2) { text = clipWords(text, plan.maxBubble * 2); warnings.push("a bubble was shortened"); }
      const key = text.toLowerCase();
      if ((seen.get(key) || 0) >= 2) { warnings.push("a repeated line was dropped"); continue; } // repair locally instead of re-asking
      seen.set(key, (seen.get(key) || 0) + 1);
      const speaker = resolve(rb.by != null ? rb.by : rb.who);
      const k = String(rb.k != null ? rb.k : rb.kind || "");
      const kind = /^(think|thought)$/i.test(k) ? "think" : /^(shout|yell|scream)$/i.test(k) ? "shout" : "say";
      bubbles.push({ who: speaker ? speaker.name : "", kind, text });
      bubbleCount++;
    }
    const who = whoRefs.map((w) => w.name);
    let scene = composeScene({ cam, act, locName: loc && loc.name, who, face, fx });
    if (act.length < 20) {
      const speakers = [...new Set(bubbles.map((b) => b.who).filter(Boolean))];
      scene = [`Comic panel continuing the story.`, loc ? `Place: ${loc.name}.` : "", speakers.length ? `Characters: ${speakers.join(", ")}, acting out the moment with clear expressions and movement.` : "", narration].filter(Boolean).join(" ");
      if (scene.length < 25) scene = "Comic panel continuing the story, characters in action in the same place with clear expressions.";
    }
    const charIds = whoRefs.map((w) => w.id).filter(Boolean);
    panels.push({
      id: `p${pageIndex}-${i}`,
      scene: scene.slice(0, 900),
      act, face, cam, fx,
      narration,
      bubbles,
      who,
      charIds,
      loc: loc ? loc.name : "",
      locId: loc ? loc.id : "",
      image: null,
      status: "planned",
      error: null,
    });
  }
  // A page with NO speech at all means the model broke the "say" format (the only case worth a retry); a quiet page is fine.
  if (bubbleCount === 0) return { error: "too few speech bubbles — the story must be told mostly through dialogue" };
  if (bubbleCount < panels.length * 0.6) warnings.push("few speech bubbles");
  const page = { setting: comicClean(raw.setting).slice(0, 220), sum: comicClean(raw.sum || raw.summary).slice(0, 220), panels };
  return { page, newLocations, recap: isFinalPage ? comicClean(parsed.recap || raw.recap) : "", warnings };
}

/** Cut a text to at most `max` words, preferably at a sentence end (used to repair, never to reject). */
function clipWords(text, max) {
  const words = String(text).split(/\s+/);
  if (words.length <= max) return String(text);
  const cut = words.slice(0, max).join(" ");
  const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (lastEnd > cut.length * 0.4) return cut.slice(0, lastEnd + 1);
  return cut.replace(/[,;:\-–—\s]+$/, "") + "…";
}

/** Plain text of a chapter's script (used for search, recaps, "story so far"). */
export function comicContentText(pages) {
  const lines = [];
  for (const pg of pages) for (const pn of pg.panels) {
    if (pn.narration) lines.push(pn.narration);
    for (const b of pn.bubbles) lines.push(b.who ? `${b.who}: ${b.text}` : b.text);
  }
  return lines.join("\n\n");
}

/**
 * The user prompt for WHOLE-CHAPTER batch mode: one request returns every page. Only the reply
 * shape differs from the page prompt, and it is stated here (not in the system prompt) so the
 * cached system block stays byte-identical for both modes.
 */
export function buildChapterUserPrompt(params) {
  const { ctx, plan, partialPages = [] } = params;
  const first = partialPages.length;
  const base = buildPageUserPrompt({ ...params, ctx, pageIndex: first, pageCount: plan.pages, framesPerPage: plan.panels, prevPageSum: first ? partialPages[first - 1].sum : "" });
  const left = plan.pages - first;
  const lines = base.split("\n").filter((l) => !/^Write page \d+ of \d+/.test(l));
  lines.push(`Write ALL ${left} remaining page${left === 1 ? "" : "s"} of this chapter in ONE reply (pages ${first + 1}-${plan.pages} of ${plan.pages}), each with EXACTLY ${plan.panels} frames (left to right, top to bottom), the pages continuing one another without repeating anything. Reply with ONLY this JSON instead of the single-page shape: {"pages":[{"setting":"…","sum":"…","frames":[…]}${left > 1 ? ",…" : ""}],"recap":"3-4 sentence factual recap of the whole chapter"}`);
  return lines.filter(Boolean).join("\n");
}

/**
 * STAGE 1 (planning). Writes every page of a chapter through the throttled queue (so a 429 only
 * delays, never breaks).
 *
 *   batchChapter: true  → ONE request for the whole chapter (default in the app and the server):
 *                         no sequential page-after-page round trips. If the model returns fewer pages
 *                         than asked, only the missing ones are requested again, page by page.
 *   batchChapter: false → the legacy "one request per page" flow.
 *
 * deps: { queue, callText(system,user,maxTokens,hooks), parseJson(raw), ctx, ... }
 * `partial` ({pages, locations}) lets a retry of the same chapter resume at the page that failed
 * instead of paying for the pages already written. There is NO pre-generation rule check: the rules
 * live in the permanent system prompt, and normalizePage repairs small slips locally (a re-ask is
 * only made for output that is unusable: not JSON, wrong language, no frames).
 */
export async function generateChapterPages(p) {
  const { queue, callText, parseJson, ctx, plan, group, partial, hooks = {} } = p;
  const fixAttempts = p.fixAttempts != null ? p.fixAttempts : 2;
  const pages = partial && partial.pages ? partial.pages.slice() : [];
  let locations = partial && partial.locations ? partial.locations.map((l) => ({ ...l })) : ctx.locations.map((l) => ({ ...l }));
  let recap = partial && partial.recap ? partial.recap : "";
  const working = { ...ctx, locations };
  const accept = (out) => {
    pages.push(out.page);
    if (out.newLocations.length) { locations = locations.concat(out.newLocations); working.locations = locations; }
    if (out.recap) recap = out.recap;
    if (p.onPage) p.onPage({ pages: pages.slice(), locations, recap });
  };

  // ---- whole chapter in one request ----
  if (p.batchChapter && plan.pages > 1 && pages.length < plan.pages) {
    const maxTokens = Math.min(7000, 600 + (plan.pages - pages.length) * (plan.panels * 190 + 120) + 200);
    try {
      await queue.enqueue({
        key: `script::${group}::chapter`,
        lane: "text",
        group,
        priority: 3,
        label: "script (whole chapter)",
        maxAttempts: hooks.patient ? 14 : 4,
        onRetry: hooks.onRetry,
        run: async () => {
          let retryNote = "";
          let lastErr = null;
          for (let a = 0; a < fixAttempts; a++) {
            const user = buildChapterUserPrompt({ ...p.promptParams, ctx: working, plan, partialPages: pages }) + (retryNote ? `\n${retryNote}` : "");
            const raw = await callText(ctx.system, user, maxTokens);
            let parsed;
            try { parsed = parseJson(raw); } catch (e) {
              lastErr = new ScriptRejectedError("המודל החזיר תסריט קומיקס שאינו JSON תקין — מנסים שוב.");
              retryNote = "PREVIOUS ATTEMPT WAS NOT VALID JSON — return exactly the JSON shape requested and nothing else.";
              continue;
            }
            const list = parsed && Array.isArray(parsed.pages) ? parsed.pages : parsed && parsed.page ? [parsed.page] : null;
            if (!list || !list.length) { lastErr = new ScriptRejectedError("תסריט הקומיקס לא כלל עמודים — מנסים שוב."); retryNote = "PREVIOUS ATTEMPT HAD NO \"pages\" ARRAY — follow the requested JSON shape."; continue; }
            // Normalise page by page, in order (new places found on page N are known on page N+1). Keep every good page;
            // a bad page ends the batch and is re-requested individually below (nothing good is ever paid for twice).
            const staged = [];
            let probe = { ...working, locations: working.locations.map((l) => ({ ...l })) };
            for (let i = 0; i < list.length && pages.length + staged.length < plan.pages; i++) {
              const idx = pages.length + staged.length;
              const out = normalizePage({ page: list[i], recap: parsed.recap }, { plan, ctx: probe, pageIndex: idx, isFinalPage: idx + 1 === plan.pages });
              if (out.error) { lastErr = new ScriptRejectedError(`תסריט הקומיקס לא עמד בדרישות (${out.error}) — מנסים שוב.`); break; }
              staged.push(out);
              probe = { ...probe, locations: probe.locations.concat(out.newLocations) };
            }
            if (staged.length) return staged;
            retryNote = `PREVIOUS ATTEMPT REJECTED: ${lastErr ? lastErr.message : "unusable"}. Follow the format exactly (${plan.panels} frames per page, English only).`;
          }
          throw lastErr || new ScriptRejectedError("יצירת תסריט הקומיקס נכשלה.");
        },
      }).then((staged) => { for (const out of staged) accept(out); });
    } catch (e) {
      if (e && (e.cancelled || e instanceof CancelledError)) throw e;
      // Batch unusable (e.g. a small model that cannot produce long JSON): fall through to the per-page flow below.
    }
  }

  // ---- per page (legacy flow, and the top-up for pages a batch left out) ----
  for (let pi = pages.length; pi < plan.pages; pi++) {
    const isFinalPage = pi + 1 === plan.pages;
    const maxTokens = Math.min(2600, 450 + plan.panels * 190 + (isFinalPage ? 160 : 0));
    const res = await queue.enqueue({
      key: `script::${group}::p${pi}`,
      lane: "text",
      group,
      priority: 3,
      label: `script p${pi + 1}`,
      maxAttempts: hooks.patient ? 14 : 4,
      onRetry: hooks.onRetry,
      run: async () => {
        let retryNote = "";
        let lastErr = null;
        for (let a = 0; a < Math.max(fixAttempts, 3); a++) {
          const user = buildPageUserPrompt({ ...p.promptParams, ctx: working, pageIndex: pi, pageCount: plan.pages, framesPerPage: plan.panels, prevPageSum: pages.length ? pages[pages.length - 1].sum : "", retryNote });
          const raw = await callText(ctx.system, user, maxTokens);
          let parsed;
          try { parsed = parseJson(raw); } catch (e) {
            lastErr = new ScriptRejectedError("המודל החזיר תסריט קומיקס שאינו JSON תקין — מנסים שוב.");
            retryNote = "PREVIOUS ATTEMPT WAS NOT VALID JSON — return exactly the JSON shape from the system prompt and nothing else.";
            continue;
          }
          const out = normalizePage(parsed, { plan, ctx: working, pageIndex: pi, isFinalPage });
          if (out.error) {
            lastErr = new ScriptRejectedError(`תסריט הקומיקס לא עמד בדרישות (${out.error}) — מנסים שוב.`);
            retryNote = `PREVIOUS ATTEMPT REJECTED: ${out.error}. Follow the page format exactly (${plan.panels} frames, bubbles of at most about ${plan.maxBubble} words, English only).`;
            continue;
          }
          return out;
        }
        throw lastErr || new ScriptRejectedError("יצירת דף הקומיקס נכשלה.");
      },
    });
    accept(res);
  }
  return { pages, locations, recap };
}

// ═════════════════════ rendering prompts (stage 3) ═════════════════════

/**
 * The STYLE BIBLE: everything that must look the same in every picture of a book, built ONCE per batch and
 * appended to every panel prompt — the art-style anchor, the look of every character (by id) and the look of
 * every recurring place (the page "setting" the first time the place was drawn).
 */
export function buildStyleBible({ style, ctx, pages = [] }) {
  const castLines = {};
  for (const c of (ctx && ctx.cast) || []) if (c && c.look) castLines[c.id] = `${c.name}: ${c.look}`;
  const places = {};
  for (const pg of pages || []) for (const pn of (pg && pg.panels) || []) {
    if (!pn.loc || !pg.setting) continue;
    const k = plateKeyOf(pn);
    if (!places[k]) places[k] = String(pg.setting).replace(/\s+/g, " ").trim();
  }
  return { head: style.head, anchor: [style.keywords, style.imageStyle + ".", style.negative].filter(Boolean).join(" "), castLines, places };
}

/**
 * Image prompt for ONE frame. The character sheet / style live in the Style Bible, so only the characters that
 * are actually in the frame are spelled out (by id; frames without ids fall back to their names), and the
 * style block is identical for every panel of the batch.
 */
export function compilePanelPrompt({ style, ctx, panel, page, prevPanel, bible }) {
  const sb = bible || buildStyleBible({ style, ctx, pages: page ? [page] : [] });
  const cast = (ctx && ctx.cast) || [];
  const ids = new Set(panel.charIds || []);
  if (!ids.size) for (const n of panel.who || []) { const c = cast.find((x) => x.name.toLowerCase() === String(n).toLowerCase()); if (c) ids.add(c.id); }
  const looks = [...ids].map((id) => sb.castLines[id]).filter(Boolean).slice(0, 4);
  const placeLook = panel.loc ? sb.places[plateKeyOf(panel)] : "";
  const setting = page && page.setting ? String(page.setting).replace(/\s+/g, " ").trim() : "";
  return [
    sb.head,
    prevPanel && prevPanel.scene ? `Directly continuing the previous panel (${String(prevPanel.scene).replace(/\s+/g, " ").slice(0, 110)}…) — same place, same characters, same clothes.` : "",
    `Scene: ${String(panel.scene || "").replace(/\s+/g, " ").trim()}`,
    looks.length ? `Characters (drawn identically every time): ${looks.join("; ")}.` : "",
    setting ? `Setting: ${setting}.` : "",
    placeLook && placeLook !== setting ? `Background continuity (${panel.loc} always looks like this): ${placeLook}.` : "",
    sb.anchor,
    sb.head,
  ].filter(Boolean).join(" ");
}

/**
 * ONE structured batch for a whole chapter: every panel's final prompt, seed and cache hash, computed together
 * from the same Style Bible (so the whole chapter is described once, consistently, and nothing is re-assembled
 * per panel). `only` limits it to panels in a given status (default: the ones waiting to be drawn).
 */
export function buildImageBatch({ pages, ctx, style, chapterKey, bookSeed, only = "queued" }) {
  const bible = buildStyleBible({ style, ctx, pages });
  const seedCtx = { bookSeed: bookSeed != null ? bookSeed : ctx.bookSeed || 0 };
  const out = [];
  let prev = null;
  pages.forEach((pg, pi) => pg.panels.forEach((pn, qi) => {
    if (!only || pn.status === only) {
      const seed = pn.seed != null ? pn.seed : panelSeed(seedCtx, chapterKey, pi, qi);
      const prompt = compilePanelPrompt({ style, ctx, panel: pn, page: pg, prevPanel: prev, bible });
      out.push({ pi, qi, id: pn.id, prompt, seed, hash: promptHashOf(prompt, seed), plate: isPlateShot(pn) });
    }
    prev = pn;
  }));
  return out;
}

/**
 * Seed: ONE fixed seed for the whole book (the same value for every panel). Different seeds per panel were a
 * source of visual drift (line weight, palette, composition habits change with the seed); a shared seed plus
 * the shared Style Bible keeps the whole book in one look. A redraw keeps the panel's own stored seed.
 */
export function panelSeed(ctx, chapterKey, pageIdx, panelIdx) {
  return (ctx.bookSeed || 0) % 1000000000;
}

export function promptHashOf(prompt, seed) { return hash53(`${prompt}|${seed}`); }

/** Plates are keyed by the place's NAME (not its L-id): ids restart per chapter when a chapter is written on the server. */
export function plateKeyOf(panel) { return hash53(String((panel && panel.loc) || "").toLowerCase().replace(/\s+/g, " ").trim()); }

/** An establishing/insert shot with nobody in it can reuse the cached "plate" of that location. */
export function isPlateShot(panel) {
  return !!panel && (!panel.charIds || panel.charIds.length === 0) && (!panel.who || panel.who.length === 0) && /establishing|insert/.test(panel.cam || "") && !!panel.loc;
}

// ═════════════════════ image sanity: "free limit reached" cards ═════════════════════
/**
 * The free image service answers an exhausted quota with a perfectly valid PICTURE (a big flat yellow/peach card
 * saying "Free limit reached — 1 free image every 45 seconds"). A browser happily decodes it, so "the image loaded"
 * proves nothing. This looks at a small RGBA thumbnail (w*h*4 bytes) and says whether it is such a card: one flat,
 * light, warm colour covering most of the picture. Cartoon panels are full of line-art and varied colour, so they
 * never come close to that.
 */
export function looksLikeLimitCard(rgba, w, h) {
  const n = Math.max(1, (w || 0) * (h || 0));
  if (!rgba || rgba.length < n * 4) return false;
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] < 200) continue;
    const key = ((rgba[o] >> 4) << 8) | ((rgba[o + 1] >> 4) << 4) | (rgba[o + 2] >> 4);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = 0, bestKey = 0;
  for (const [k, c] of counts) if (c > best) { best = c; bestKey = k; }
  const r = ((bestKey >> 8) & 15) * 16 + 8, g = ((bestKey >> 4) & 15) * 16 + 8, b = (bestKey & 15) * 16 + 8;
  const lightWarm = r >= 224 && g >= 176 && b >= 72 && r - b >= 40;
  return lightWarm && best / n >= 0.55;
}

// ═════════════════════ PILLAR 5a — local asset library ═════════════════════
/**
 * Small cache on top of any sync string store with getItem/setItem/removeItem (the app passes
 * `appStorage`, i.e. IndexedDB through localForage). Holds:
 *   comic-ctx::<story>      persistent context (cast sheet with ids, known places, system prompt hash)
 *   comic-img::<hash>       a rendered frame (data URL or URL), keyed by hash(prompt + seed)
 *   comic-plate::<story>::<loc>  the plate (background / establishing shot) of a location
 *   comic-idx               LRU index for the images above (bounded: count + bytes)
 */
export class ComicAssetLibrary {
  constructor(store, opts = {}) {
    this.store = store;
    this.maxImages = opts.maxImages || 90;
    this.maxBytes = opts.maxBytes || 28 * 1024 * 1024;
    this.maxItemBytes = opts.maxItemBytes || 700 * 1024;
    this.now = opts.now || Date.now;
    this.lastStamp = 0;
  }
  _stamp() { this.lastStamp = Math.max(this.now(), this.lastStamp + 1); return this.lastStamp; } // strictly increasing: LRU order never ties
  _json(key, fallback) { try { const v = this.store.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } }
  _put(key, obj) { try { this.store.setItem(key, JSON.stringify(obj)); return true; } catch (e) { return false; } }

  getContext(storyId) { return this._json(`comic-ctx::${storyId}`, null); }
  putContext(ctx) {
    // `system` is derived, so only the parts that carry state are stored (cast ids must stay stable).
    return this._put(`comic-ctx::${ctx.storyId}`, { v: ctx.v, storyId: ctx.storyId, cast: ctx.cast, locations: ctx.locations, bookSeed: ctx.bookSeed, systemHash: ctx.systemHash });
  }
  _index() { return this._json("comic-idx", []); }
  _writeIndex(ix) { this._put("comic-idx", ix); }

  getImage(h) {
    let v = null;
    try { v = this.store.getItem(`comic-img::${h}`); } catch (e) { return null; }
    if (!v) return null;
    const ix = this._index();
    const e = ix.find((x) => x.h === h);
    if (e) { e.t = this._stamp(); this._writeIndex(ix); }
    return v;
  }
  putImage(h, url, meta = {}) {
    if (!url || typeof url !== "string") return false;
    const bytes = url.length;
    if (bytes > this.maxItemBytes) return false; // too big to be worth keeping in memory-backed storage
    try { this.store.setItem(`comic-img::${h}`, url); } catch (e) { return false; }
    let ix = this._index().filter((x) => x.h !== h);
    ix.push({ h, bytes, t: this._stamp(), story: meta.story || "", plate: meta.plate || "" });
    this._evict(ix);
    return true;
  }
  _evict(ix) {
    ix.sort((a, b) => a.t - b.t);
    let total = ix.reduce((n, x) => n + x.bytes, 0);
    while (ix.length > this.maxImages || total > this.maxBytes) {
      const old = ix.shift();
      if (!old) break;
      total -= old.bytes;
      try { this.store.removeItem(`comic-img::${old.h}`); } catch (e) { /* ignore */ }
    }
    this._writeIndex(ix);
  }
  getPlate(storyId, locId) {
    const h = this._json(`comic-plate::${storyId}::${locId}`, null);
    return h ? this.getImage(h.h) : null;
  }
  putPlate(storyId, locId, url) {
    const h = hash53(`plate|${storyId}|${locId}`);
    if (!this.putImage(h, url, { story: storyId, plate: locId })) return false;
    return this._put(`comic-plate::${storyId}::${locId}`, { h });
  }
  purgeStory(storyId) {
    const ix = this._index();
    const keep = [];
    for (const x of ix) {
      if (x.story === storyId) { try { this.store.removeItem(`comic-img::${x.h}`); } catch (e) { /* ignore */ } } else keep.push(x);
    }
    this._writeIndex(keep);
    try { this.store.removeItem(`comic-ctx::${storyId}`); } catch (e) { /* ignore */ }
  }
  stats() {
    const ix = this._index();
    return { images: ix.length, bytes: ix.reduce((n, x) => n + x.bytes, 0) };
  }
}

// ═════════════════════ PILLAR 5b — delta frame editing ═════════════════════
const TEXT_FIELDS = ["narration", "bubbles"];
const VISUAL_FIELDS = ["act", "face", "cam", "fx", "loc", "locId", "who", "charIds"];

/**
 * Applies an edit to ONE panel and says what it costs:
 *   - dialogue / narration / bubble kind  → redraw:false  (the lettering is an HTML overlay, the picture is untouched: FREE)
 *   - action / expression / camera / fx / place / cast → redraw:true for THIS panel only, same seed,
 *     previous image kept on screen until the new one arrives; the page and the other panels are never touched.
 */
export function applyPanelEdit(panel, patch) {
  const next = { ...panel };
  let textChanged = false;
  let visualChanged = false;
  for (const k of Object.keys(patch || {})) {
    const nv = patch[k];
    if (JSON.stringify(nv) === JSON.stringify(panel[k])) continue;
    next[k] = nv;
    if (TEXT_FIELDS.includes(k)) textChanged = true;
    else if (VISUAL_FIELDS.includes(k)) visualChanged = true;
  }
  if (visualChanged) {
    next.scene = composeScene({ cam: next.cam, act: next.act, locName: next.loc, who: next.who, face: next.face, fx: next.fx });
    // Stage 2 (script review): nothing has been drawn or requested yet, so editing the brief costs nothing.
    if (panel.status === "planned" && !panel.image) return { panel: next, redraw: false, textChanged, kind: "script" };
    next.redrawFrom = panel.image || panel.redrawFrom || null; // kept so a failed redraw can fall back to the old picture
    next.redrawBase = panel.redrawBase || { act: panel.act, face: panel.face, cam: panel.cam, fx: panel.fx, scene: panel.scene }; // what the picture currently shows
    next.status = "queued";
    next.error = null;
    return { panel: next, redraw: true, textChanged, kind: "visual" };
  }
  return { panel: next, redraw: false, textChanged, kind: textChanged ? "text" : "none" };
}

/** Instruction for providers that can EDIT a given picture (Gemini image models): minimal change. */
export function buildEditInstruction(oldPanel, newPanel) {
  const changes = [];
  if (oldPanel.face !== newPanel.face && newPanel.face) changes.push(`facial expressions: ${newPanel.face}`);
  if (oldPanel.act !== newPanel.act && newPanel.act) changes.push(`the action: ${newPanel.act}`);
  if (oldPanel.cam !== newPanel.cam && newPanel.cam) changes.push(`camera: ${newPanel.cam} shot`);
  if (oldPanel.fx !== newPanel.fx && newPanel.fx) changes.push(`drawn effect: ${newPanel.fx}`);
  if (!changes.length) changes.push(newPanel.scene);
  return `Edit this comic panel. Keep the art style, line weight, colours, characters' designs, clothes, background and composition EXACTLY the same. Change ONLY: ${changes.join("; ")}. No text, letters, speech bubbles or borders.`;
}

// ═════════════════════ PILLAR 4 — progressive workflow helpers ═════════════════════

export function newComic(pages) { return { v: COMIC_ENGINE_VERSION, stage: "review", pages }; }
export function isV2(comic) { return !!comic && comic.v === COMIC_ENGINE_VERSION; }

/** Stage 2 → 3: the reader approved the script. Optionally queue the first page right away. */
export function approveComic(comic, { renderPages = [0] } = {}) {
  const pages = comic.pages.map((pg, pi) => (renderPages.includes(pi) ? queuePage(pg) : pg));
  return { ...comic, stage: "approved", pages };
}
export function queuePage(pg) {
  return { ...pg, panels: pg.panels.map((pn) => (pn.image || pn.status === "queued" ? pn : { ...pn, status: "queued", error: null })) };
}
export function pageState(pg) {
  const n = pg.panels.length;
  const done = pg.panels.filter((p) => p.status === "done" && p.image).length;
  const queued = pg.panels.filter((p) => p.status === "queued").length;
  const failed = pg.panels.filter((p) => p.status === "failed").length;
  return { n, done, queued, failed, complete: done === n, idle: done === 0 && queued === 0 && failed === 0 };
}

// ═════════════════════ statistics (what the pipeline saved) ═════════════════════
export class ComicStats {
  // Loaded lazily on first use: the app's storage is only hydrated after startup, not at import time.
  constructor(store) {
    this.store = store || null;
    this._d = { scriptRequests: 0, pagesWritten: 0, imageCacheHits: 0, plateReuse: 0, textOnlyEdits: 0, deltaRedraws: 0, providerSwitches: 0, promptCacheReadTokens: 0, promptCacheWriteTokens: 0 };
    this._loaded = false;
  }
  get d() {
    if (!this._loaded) {
      this._loaded = true;
      try { const v = this.store && this.store.getItem("comic-stats"); if (v) Object.assign(this._d, JSON.parse(v)); } catch (e) { /* ignore */ }
    }
    return this._d;
  }
  save() { try { if (this.store) this.store.setItem("comic-stats", JSON.stringify(this.d)); } catch (e) { /* ignore */ } }
  inc(k, n = 1) { this.d[k] = (this.d[k] || 0) + n; this.save(); }
  noteAnthropicUsage(u) {
    if (!u) return;
    if (u.cache_read_input_tokens) this.d.promptCacheReadTokens += u.cache_read_input_tokens;
    if (u.cache_creation_input_tokens) this.d.promptCacheWriteTokens += u.cache_creation_input_tokens;
    this.save();
  }
  /** Image / text calls that did NOT happen thanks to caching, plate reuse and text-only edits. */
  get avoidedCalls() { return this.d.imageCacheHits + this.d.plateReuse + this.d.textOnlyEdits; }
}
