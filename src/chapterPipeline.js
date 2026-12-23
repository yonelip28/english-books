// chapterPipeline.js — the token-saving half of chapter writing.
// © 2026 Yonatan Eliyahu Lipshitz — AS-IS, personal use only.
//
// Pure module: no app globals, no network. Everything it needs is injected, so it is unit-tested in plain Node
// (tests/chapterPipeline.test.mjs) and used by BOTH the app (src/app.jsx) and the server (generation/engine.js,
// through the generated CommonJS copy generation/chapterPipeline.js — see TOKEN-SAVING.md).
//
// The principle: text that was already paid for is never thrown away because of a local flaw.
//   - the editor still reads EVERY chapter against the same strict rules, but instead of a bare "rejected" (which used to
//     cost a complete rewrite) it returns the corrected paragraphs only;
//   - after a correction only the corrected paragraphs (and their neighbours) are read again;
//   - a complete rewrite is kept for text that is wrong as a whole.

// ---- requests ---------------------------------------------------------------------------------------------------------

// How long to wait for an answer. A fixed 90 s cut off long chapters on slower models: the tokens were already spent, the
// text was lost, and the same request was sent (and paid for) again.
export function requestTimeoutMs(maxTokens) {
  return Math.round(Math.min(300000, Math.max(90000, 30000 + (Number(maxTokens) || 0) * 30)));
}

export function isTooLargeError(e) {
  if (!e) return false;
  return e.status === 413 || !!e.tooLarge || /\b413\b|request too large|הבקשה גדולה מדי/i.test(`${e.message || ""} ${e.detail || ""}`);
}

// ---- reading imperfect JSON -------------------------------------------------------------------------------------------

const ESCAPES = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f" };

// Reads a JSON string that starts right after its opening quote. Two kinds of damage are survived:
//   - a string cut off by the output limit: everything readable is returned (closed: false);
//   - dialogue whose quotes were not escaped ("content":"He said "Go!" and ran"): a quote only ends the string when real
//     JSON structure follows it. Ending at the first bare quote used to throw away the rest of a finished chapter.
function readJsonString(text, start) {
  let out = "";
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) break;
      if (next in ESCAPES) {
        out += ESCAPES[next];
        i += 2;
        continue;
      }
      if (next === "u") {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (ch === '"' && /^\s*(?:,\s*(?:"[A-Za-z_]\w*"\s*:|\{)|[}\]]|$)|^[ \t\r]*\n\s*"[A-Za-z_]\w*"\s*:/.test(text.slice(i + 1, i + 120))) {
      return { value: out, end: i + 1, closed: true };
    }
    out += ch;
    i++;
  }
  return { value: out, end: text.length, closed: false };
}

export function extractJsonStringField(text, fieldName) {
  const src = String(text || "");
  const m = new RegExp(`"${fieldName}"\\s*:\\s*"`).exec(src);
  if (!m) return null;
  const r = readJsonString(src, m.index + m[0].length);
  return r.closed || r.value.trim() ? r.value : null;
}

// A finished array of plain strings (the scene plan), out of JSON that is cut off or damaged further on.
export function extractJsonStringArray(text, fieldName) {
  const src = String(text || "");
  const m = new RegExp(`"${fieldName}"\\s*:\\s*\\[`).exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + m[0].length);
  for (let end = rest.indexOf("]"); end !== -1; end = rest.indexOf("]", end + 1)) {
    try {
      const arr = JSON.parse("[" + rest.slice(0, end) + "]");
      const list = arr.filter((x) => typeof x === "string" && x.trim());
      return list.length ? list : null;
    } catch (e) {
      /* a "]" inside one of the strings: look for the next one */
    }
  }
  return null;
}

// A book plan out of damaged JSON. null when its essential parts did not survive.
export function salvagePlan(raw, { needsBible = true } = {}) {
  const text = String(raw || "");
  const get = (f) => extractJsonStringField(text, f) || undefined;
  const storyTitle = get("storyTitle");
  if (!storyTitle || storyTitle.length > 200) return null;
  const cast = [];
  const at = text.indexOf('"cast"');
  if (at !== -1) {
    const region = text.slice(at, text.indexOf('"arc"', at) === -1 ? undefined : text.indexOf('"arc"', at));
    for (const o of region.match(/\{[^{}]*\}/g) || []) {
      try {
        const c = JSON.parse(o);
        if (c && c.name) cast.push(c);
      } catch (e) {
        /* one damaged character: keep the others */
      }
    }
  }
  const arc = get("arc");
  if (needsBible && (!arc || cast.length < 2)) return null;
  return {
    storyTitle, arc, cast,
    subtopic: get("subtopic"), sourceAuthor: get("sourceAuthor"), sourceWork: get("sourceWork"),
    tagline: get("tagline"), chapterTitle: get("chapterTitle"),
  };
}

// ---- paragraphs -------------------------------------------------------------------------------------------------------

const wordCount = (t) => (String(t || "").match(/\S+/g) || []).length;

export function splitBlocks(text) {
  const t = String(text || "").replace(/\r\n?/g, "\n").trim();
  const blocks = t.split(/\n[ \t]*\n+/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length >= 2 || !/\n/.test(t)) return { blocks, glue: "\n\n" };
  return { blocks: t.split("\n").map((b) => b.trim()).filter(Boolean), glue: "\n" };
}

// Replaces paragraphs by number (1-based). A correction is ignored when it is unusable (accept() says so) or when it would
// push the text under minWords. Returns the numbers that were really replaced.
export function applyFixes(text, fixes, { minWords = 0, accept = () => true } = {}) {
  const { blocks, glue } = splitBlocks(text);
  let total = wordCount(text);
  const out = blocks.slice();
  const applied = [];
  for (const f of fixes || []) {
    const i = Number(f && f.p) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= blocks.length || applied.includes(i + 1)) continue;
    const next = String(f.text == null ? "" : f.text).replace(/^\s*\[P\d+\]\s*/, "").trim();
    if (!next || next === blocks[i]) continue; // an empty correction never deletes a paragraph
    if (!accept(next)) continue;
    const diff = wordCount(next) - wordCount(blocks[i]);
    if (diff < 0 && total + diff < minWords) continue;
    total += diff;
    out[i] = next;
    applied.push(i + 1);
  }
  return { text: out.filter(Boolean).join(glue), applied };
}

// The share of the text that is made of repeated 6-word phrases (0..1). A looping model scores far above a text that
// merely repeats itself here and there: the first is written again, the second is corrected.
export function loopShare(text) {
  const w = String(text || "").toLowerCase().match(/[a-z0-9']+/g) || [];
  if (w.length < 60) return 0;
  const seen = new Map();
  for (let i = 0; i + 6 <= w.length; i++) {
    const g = w.slice(i, i + 6).join(" ");
    seen.set(g, (seen.get(g) || 0) + 1);
  }
  let rep = 0;
  for (const c of seen.values()) if (c > 1) rep += c;
  return rep / (w.length - 5);
}

// ---- the editor -------------------------------------------------------------------------------------------------------

export function editorOutputRule({ needRecap = false } = {}) {
  const recap = needRecap ? ',"recap":"3-4 sentence factual recap of what ACTUALLY happens in the text: the key events in order, the named characters involved, any new characters, any unresolved threads"' : "";
  return (
    "\n\nHOW TO ANSWER (this replaces any other output instruction): the text is given as numbered paragraphs [P1], [P2]... You do not only judge it, you CORRECT it. Output ONLY strict JSON, one of:\n" +
    `{"ok":true${recap}} — no concrete problem at all.\n` +
    `{"ok":false,"reason":"short specific reason","fixes":[{"p":3,"text":"the full corrected paragraph 3"}]${recap}} — one entry for EVERY paragraph that has a problem, and for no other paragraph.\n` +
    '{"ok":false,"rewrite":true,"reason":"short specific reason"} — ONLY when the text is wrong as a whole (not the requested kind of writing, or most of its paragraphs are unusable).\n' +
    "RULES FOR A CORRECTED PARAGRAPH: finished text in plain English, without the [P] label and without comments; the same voice, facts, names and tense as the text around it; strictly inside the grammar, vocabulary and sentence limits given for the level; about as long as the paragraph it replaces, or longer. " +
    "If a paragraph repeats another one, replace it with a NEW paragraph that moves the text forward at that point and connects to both neighbours. If the text stops abruptly, return its last paragraph completed with a real ending. If a required closing section is missing, return the last paragraph followed by that section. " +
    'If a fact is false or doubtful, replace it with one that is certain, or with an honest hedge. A corrected paragraph may contain several paragraphs, separated by \\n\\n. Escape every double quote inside a string as \\".'
  );
}

export function parseEditorReply(raw) {
  let t = String(raw || "").trim().replace(/^```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  const start = t.indexOf("{");
  if (start === -1) return null;
  t = t.slice(start);
  const end = t.lastIndexOf("}");
  try {
    const j = JSON.parse(end === -1 ? t : t.slice(0, end + 1));
    if (j && typeof j.ok === "boolean") return { ...j, fixes: Array.isArray(j.fixes) ? j.fixes : [] };
  } catch (e) {
    /* cut off or badly escaped: read what is there */
  }
  const ok = /"ok"\s*:\s*(true|false)/i.exec(t);
  if (!ok) return null;
  const fixes = [];
  const re = /"p"\s*:\s*"?(\d+)"?\s*,\s*"text"\s*:\s*"/g;
  let m;
  while ((m = re.exec(t))) {
    const r = readJsonString(t, m.index + m[0].length);
    if (!r.closed) break; // a half-written correction is not used
    fixes.push({ p: Number(m[1]), text: r.value });
    re.lastIndex = r.end;
  }
  return {
    ok: ok[1].toLowerCase() === "true",
    rewrite: /"rewrite"\s*:\s*true/i.test(t),
    reason: extractJsonStringField(t, "reason") || "",
    recap: extractJsonStringField(t, "recap") || undefined,
    fixes,
  };
}

const digest = (b) => (wordCount(b) <= 14 ? b : b.split(/\s+/).slice(0, 12).join(" ") + " …");

// scope = Set of 0-based paragraph numbers shown in full (null = all); the others appear by their opening words only.
export function editorText(blocks, scope) {
  return blocks.map((b, i) => (!scope || scope.has(i) ? `[P${i + 1}] ${b}` : `(P${i + 1}, not for correction, opens: ${digest(b).replace(/\n/g, " ")})`)).join("\n\n");
}

export function editorBudget(shownWords, flagged) {
  const tokens = shownWords * 1.4;
  return Math.round(flagged ? Math.min(6000, 700 + tokens * 0.9) : Math.min(3000, 700 + tokens * 0.45));
}

// Reads the chapter with the editor and corrects it in place.
//   ask(userText, maxTokens)  -> raw answer (throws on a provider failure)
//   localProblem(text, read)  -> "" or what the free local checks found (always wins over the editor's "ok")
//   tidy(text)                -> the local formatting / de-duplication that runs after every correction
//   accept(paragraph)         -> false for an unusable corrected paragraph
// Resolves to { ok, content, recap, reason, rewrite, reads }. Rejects only when the editor could not be reached or read.
export async function reviewAndCorrect({ content, ask, localProblem = () => "", tidy = (t) => t, accept, minWords = 0, needRecap = false, maxReads = 3, isFatal = () => false, pause = () => Promise.resolve() }) {
  let text = content;
  let recap;
  let reason = "";
  let scope = null;
  let reads = 0;
  let doubt = ""; // a complaint that came without any usable correction: asked about once more before anything else is done

  const read = async (blocks, shown, local, depth, asked) => {
    const words = blocks.reduce((n, b, i) => (!shown || shown.has(i) ? n + wordCount(b) : n), 0);
    const user =
      (local ? `AUTOMATIC CHECKS ALREADY FOUND A REAL PROBLEM (it must be corrected, "ok":true is not possible): ${local}\n\n` : "") +
      (!local && asked ? `A FIRST READING REPORTED: ${asked}\nLook again. If it is a real, concrete problem, return the corrected paragraphs; if it is not, answer "ok":true.\n\n` : "") +
      (shown ? 'Only the paragraphs marked [P…] are to be checked now; the lines in parentheses just show what the rest of the text already tells.\n\n' : "") +
      `Text:\n"""\n${editorText(blocks, shown)}\n"""\n\nReturn ONLY the JSON.`;
    let err = null;
    for (let i = 0; i < 3; i++) {
      if (i > 0) await pause(i);
      try {
        const v = parseEditorReply(await ask(user, editorBudget(words, !!(local || asked))));
        if (v) return v;
        err = new Error("unreadable editor answer");
      } catch (e) {
        if (isFatal(e)) throw e;
        err = e;
        if (isTooLargeError(e)) break; // the very same request can never fit
      }
    }
    // The chapter is bigger than this provider accepts in one request: read it in halves.
    const list = blocks.map((_, i) => i).filter((i) => !shown || shown.has(i));
    if (isTooLargeError(err) && depth < 3 && list.length >= 2) {
      const mid = Math.ceil(list.length / 2);
      const a = await read(blocks, new Set(list.slice(0, mid)), local, depth + 1, asked);
      const b = await read(blocks, new Set(list.slice(mid)), local, depth + 1, asked);
      return {
        ok: a.ok && b.ok, rewrite: !!(a.rewrite && b.rewrite), fixes: [...a.fixes, ...b.fixes],
        reason: [a.reason, b.reason].filter(Boolean).join("; "), recap: [a.recap, b.recap].filter(Boolean).join(" ") || undefined,
      };
    }
    throw err;
  };

  while (reads < maxReads) {
    const { blocks } = splitBlocks(text);
    const local = localProblem(text, reads);
    if (local) scope = null; // a problem of the whole text needs the whole text
    const v = await read(blocks, scope, local, 0, doubt);
    reads++;
    if (needRecap && !recap && typeof v.recap === "string" && v.recap.trim()) recap = v.recap.trim();
    if (v.ok && !local) return { ok: true, content: text, recap, reason: "", rewrite: false, reads };
    reason = v.reason || local || "it does not meet the required standard";
    if (v.rewrite) return { ok: false, content: text, recap, reason, rewrite: true, reads };
    const usable = scope ? v.fixes.filter((f) => scope.has(Number(f && f.p) - 1)) : v.fixes;
    const done = applyFixes(text, usable, { minWords, accept });
    if (!done.applied.length) {
      if (doubt) return { ok: false, content: text, recap, reason, rewrite: false, reads };
      doubt = reason;
      scope = null;
      continue;
    }
    doubt = "";
    const before = new Set(blocks);
    // Paragraphs the editor complained about whose correction could not be used are still faulty: they stay under review.
    const pending = new Set(usable.map((f) => Number(f && f.p)).filter((n) => !done.applied.includes(n)).map((n) => blocks[n - 1]));
    text = tidy(done.text);
    // Next time only what changed is read again, together with its neighbours.
    scope = new Set();
    const now = splitBlocks(text).blocks;
    now.forEach((b, i) => {
      if (!before.has(b) || pending.has(b)) [i - 1, i, i + 1].forEach((k) => k >= 0 && k < now.length && scope.add(k));
    });
    if (!scope.size) scope = null;
  }
  return { ok: false, content: text, recap, reason: localProblem(text, reads) || reason, rewrite: false, reads };
}

// Reasons that are never waved through, however many corrections were tried.
export function isSeriousReason(reason) {
  return /hebrew|non-english|foreign|invent|fabricat|fiction|made[- ]up|false|incorrect|inaccura|wrong|contradict|placeholder|instruction|leak|html|json|garbled|nonsense|misspel|ungrammatical|grammar|abrupt|unfinished|cut off|mid-sentence|middle of a sentence|refus|too short|empty|repeat|repetit|duplicat|recur|level|cefr|not (?:a |an )?(?:real|genuine|actual)|story|scene/i.test(String(reason || ""));
}

// ---- unfinished work --------------------------------------------------------------------------------------------------

// Keeps what was already paid for (a plan, a chapter draft) for the next try in the same session. Bounded.
export class WorkStore {
  constructor(max = 6) {
    this.max = max;
    this.map = new Map();
  }
  put(key, value) {
    this.map.delete(key);
    if (value == null) return;
    this.map.set(key, value);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  take(key) {
    const v = this.map.get(key);
    this.map.delete(key);
    return v || null;
  }
  /** The same object for every try of this piece; the writer fills in its .draft. */
  open(key) {
    if (!this.map.has(key)) this.put(key, {});
    return this.map.get(key);
  }
  drop(key) {
    this.map.delete(key);
  }
}
export function draftKey({ level, chapterIndex, storyTitle }) {
  return `${level}|${chapterIndex}|${String(storyTitle || "").trim().toLowerCase()}`;
}
