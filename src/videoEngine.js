// Video books: a video (file, direct link or YouTube) is read like any other book — the transcript is the
// text, and every word carries the moment it is spoken. This module holds the whole engine; no UI here.
//
// Privacy: a video is kept only on this device (see videoStore.js). Nothing here ever uploads it anywhere
// public. For transcription only the SOUND is sent to the reader's own AI provider (Groq or Gemini).

export const CHUNK_SECONDS = 600; // one chapter = 10 minutes of video = one transcription request
const OVERLAP = 2; // seconds heard twice around a cut, so a word on the border is never lost

export const GROQ_STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const GROQ_STT_MODELS = ["whisper-large-v3", "whisper-large-v3-turbo"]; // most accurate first
const GEMINI_URL = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

/* ---------------------------------------------------------------- pure helpers ---------------------- */

export function chunkPlan(duration) {
  const total = Math.max(1, Number(duration) || 0);
  const n = Math.max(1, Math.ceil((total - 1) / CHUNK_SECONDS)); // a 1-second tail never gets its own chapter
  return Array.from({ length: n }, (_, i) => ({
    index: i,
    start: i * CHUNK_SECONDS,
    end: i === n - 1 ? total : (i + 1) * CHUNK_SECONDS,
  }));
}

export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const two = (x) => String(x).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

export function youtubeId(url) {
  let u;
  try { u = new URL(String(url).trim()); } catch (e) { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1];
  else if (host === "youtube.com" || host === "music.youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?]+)/);
      id = m && m[1];
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

const bare = (w) => String(w || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Splits a stretch of speech [start, end] between its words, longer words getting more time.
function spread(tokens, start, end) {
  const total = tokens.reduce((a, t) => a + t.length + 1, 0) || 1;
  const span = Math.max(0, end - start);
  let at = 0;
  return tokens.map((w) => {
    const s = start + (span * at) / total;
    at += w.length + 1;
    return { w, s, e: start + (span * at) / total };
  });
}

// Whisper gives punctuated SEGMENT text and, separately, bare WORDS with exact times. Join them: the reader
// sees the punctuated text, each word keeps its real time. Words the two disagree on are interpolated.
export function wordsFromWhisper(json) {
  const times = (json && json.words) || [];
  const segments = ((json && json.segments) || []).filter((sg) => {
    const text = (sg.text || "").trim();
    if (!text) return false;
    // silence / music that the model "heard" words in
    if (sg.no_speech_prob > 0.6 && sg.avg_logprob < -0.8) return false;
    if (sg.compression_ratio > 3) return false;
    return true;
  });
  if (!segments.length) {
    if (json && json.segments && json.segments.length) return [];
    return times.map((t) => ({ w: String(t.word).trim(), s: t.start, e: t.end })).filter((t) => t.w);
  }
  const out = [];
  let wi = 0;
  for (const sg of segments) {
    const tokens = sg.text.trim().split(/\s+/);
    while (wi < times.length && (times[wi].start + times[wi].end) / 2 < sg.start - 0.5) wi++;
    const found = tokens.map((tok) => {
      const key = bare(tok);
      if (!key) return null;
      for (let k = wi; k < Math.min(times.length, wi + 6); k++) {
        const other = bare(times[k].word);
        if (other && (other === key || key.startsWith(other) || other.startsWith(key))) {
          wi = k + 1;
          return { s: times[k].start, e: times[k].end };
        }
      }
      return null;
    });
    // fill the gaps between the words that were matched
    let i = 0;
    let prevEnd = sg.start;
    while (i < tokens.length) {
      if (found[i]) {
        out.push({ w: tokens[i], s: found[i].s, e: found[i].e });
        prevEnd = found[i].e;
        i++;
        continue;
      }
      let j = i;
      while (j < tokens.length && !found[j]) j++;
      const nextStart = j < tokens.length ? found[j].s : sg.end;
      out.push(...spread(tokens.slice(i, j), prevEnd, Math.max(prevEnd, nextStart)));
      prevEnd = Math.max(prevEnd, nextStart);
      i = j;
    }
  }
  return out;
}

export function parseClock(v) {
  if (typeof v === "number") return v;
  const parts = String(v || "").trim().split(":").map(Number);
  if (!parts.length || parts.some((x) => !Number.isFinite(x))) return NaN;
  return parts.reduce((a, x) => a * 60 + x, 0);
}

// Gemini gives sentences with start/end times; words are placed inside each sentence.
export function wordsFromSentences(list, start, end) {
  let rows = (Array.isArray(list) ? list : [])
    .map((r) => ({ s: parseClock(r && (r.s ?? r.start)), e: parseClock(r && (r.e ?? r.end)), t: String((r && (r.t ?? r.text)) || "").trim() }))
    .filter((r) => r.t && Number.isFinite(r.s));
  // some answers count from the start of the clip instead of the start of the video
  if (start > 0 && rows.length && rows.every((r) => r.s < start - 5)) rows = rows.map((r) => ({ ...r, s: r.s + start, e: r.e + start }));
  const out = [];
  rows.forEach((r, i) => {
    const next = rows[i + 1];
    const guess = r.s + Math.max(0.6, r.t.split(/\s+/).length * 0.4);
    let e = Number.isFinite(r.e) && r.e > r.s ? r.e : next && next.s > r.s ? next.s : guess;
    if (next && next.s > r.s) e = Math.min(e, next.s);
    out.push(...spread(r.t.split(/\s+/), r.s, Math.min(e, end + OVERLAP)));
  });
  return out;
}

// Keeps only the words that belong to this chunk (the overlap is heard by both neighbours).
export function wordsInRange(words, from, to, isLast) {
  return words.filter((x) => {
    const mid = (x.s + x.e) / 2;
    return mid >= from && (isLast || mid < to);
  });
}

// The chapter text + the time of every tappable word. `times` is a compact string:
// "charGap.startGap.length" per word (base 36, times in 1/100 s), so a whole movie stays small.
export function buildChapterText(words) {
  let content = "";
  let sentenceWords = 0;
  let prevChar = 0;
  let prevStart = 0;
  const parts = [];
  words.forEach((x, i) => {
    if (i) {
      const before = words[i - 1];
      const endsSentence = /[.!?]["'”’)]*$/.test(before.w);
      const paragraph = endsSentence && (x.s - before.e > 1.5 || sentenceWords >= 55);
      content += paragraph ? "\n\n" : " ";
      if (paragraph) sentenceWords = 0;
    }
    const at = content.length;
    content += x.w;
    sentenceWords++;
    // every run of letters is one tappable token in the reader; share the word's time between them
    const runs = [...x.w.matchAll(/[A-Za-z]+(?:'[A-Za-z]+)?/g)];
    const letters = runs.reduce((a, r) => a + r[0].length, 0) || 1;
    let used = 0;
    for (const r of runs) {
      const s = x.s + ((x.e - x.s) * used) / letters;
      used += r[0].length;
      const e = x.s + ((x.e - x.s) * used) / letters;
      const startCs = Math.max(prevStart, Math.round(s * 100));
      const lenCs = Math.max(1, Math.round(e * 100) - startCs);
      const charAt = at + r.index;
      parts.push(`${(charAt - prevChar).toString(36)}.${(startCs - prevStart).toString(36)}.${lenCs.toString(36)}`);
      prevChar = charAt;
      prevStart = startCs;
    }
  });
  return { content, times: parts.join(",") };
}

export function decodeTimes(str) {
  const parts = str ? String(str).split(",") : [];
  const chars = new Array(parts.length);
  const starts = new Array(parts.length);
  const ends = new Array(parts.length);
  let c = 0;
  let t = 0;
  parts.forEach((p, i) => {
    const [dc, dt, len] = p.split(".").map((x) => parseInt(x, 36));
    c += dc;
    t += dt;
    chars[i] = c;
    starts[i] = t / 100;
    ends[i] = (t + len) / 100;
  });
  return { chars, starts, ends };
}

// The word being spoken at time t (-1 before the first word and in a long silence).
export function wordIndexAt(decoded, t) {
  const { starts, ends } = decoded;
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= t + 0.03) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (found >= 0 && t > ends[found] + 1.6) return -1;
  return found;
}

// Where the word that starts at character `charAt` is spoken (the nearest earlier word otherwise).
export function timeOfChar(decoded, charAt) {
  const { chars, starts } = decoded;
  let found = -1;
  for (let i = 0; i < chars.length && chars[i] <= charAt; i++) found = i;
  return found < 0 ? null : starts[found];
}

// First word of the sentence that contains word `i`.
export function sentenceStart(decoded, content, i) {
  let k = Math.max(0, i);
  while (k > 0 && !/[.!?\n]/.test(content.slice(decoded.chars[k - 1], decoded.chars[k]))) k--;
  return k;
}

/* ---------------------------------------------------------------- media ----------------------------- */

let mediaLib = null;
const loadMediaLib = () => mediaLib || (mediaLib = import("mediabunny"));

export async function mediaDuration(file) {
  try {
    const { Input, BlobSource, ALL_FORMATS } = await loadMediaLib();
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const d = await input.computeDuration();
    if (d > 0) return d;
  } catch (e) { /* fall back to the <video> element */ }
  return await new Promise((resolve, reject) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (fn, x) => { URL.revokeObjectURL(url); fn(x); };
    v.preload = "metadata";
    v.onloadedmetadata = () => (v.duration > 0 && isFinite(v.duration) ? done(resolve, v.duration) : done(reject, new Error("לא הצלחנו לקרוא את אורך הקובץ.")));
    v.onerror = () => done(reject, new Error("הדפדפן לא מצליח לפתוח את הקובץ הזה. נסו MP3, M4A, MP4 או WebM."));
    v.src = url;
  });
}

// Is there a picture, or only sound (a recording, a song, a voice message)?
export async function mediaKind(file, type) {
  try {
    const { Input, BlobSource, ALL_FORMATS } = await loadMediaLib();
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    if (await input.getPrimaryVideoTrack()) return "video";
    if (await input.getPrimaryAudioTrack()) return "audio";
  } catch (e) { /* unknown container: go by the file type */ }
  return /^audio\//.test(type || file.type || "") ? "audio" : "video";
}

// The sound of [start, end] as a small mono Ogg/Opus file (about 2.5 MB for 10 minutes), reading the video
// piece by piece, so a movie of any size never has to fit in memory.
export async function extractAudio(file, start, end) {
  try {
    const lib = await loadMediaLib();
    const input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
    const output = new lib.Output({ format: new lib.OggOutputFormat(), target: new lib.BufferTarget() });
    const conversion = await lib.Conversion.init({
      input,
      output,
      tracks: "primary",
      video: { discard: true },
      audio: { codec: "opus", numberOfChannels: 1, sampleRate: 48000, bitrate: 32000, forceTranscode: true },
      trim: { start, end },
      showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.length) {
      const track = await input.getPrimaryAudioTrack();
      if (!track) throw Object.assign(new Error("בקובץ הזה אין פס קול, ולכן אין מה לתמלל."), { fatal: true });
      throw new Error("הדפדפן לא יכול לפענח את פס הקול של הקובץ.");
    }
    await conversion.execute();
    const blob = new Blob([output.target.buffer], { type: "audio/ogg" });
    if (!blob.size) throw new Error("לא חולץ קול מהקטע.");
    return blob;
  } catch (e) {
    if (e.fatal) throw e;
    // A small file can be sent as it is: the transcription service reads the sound out of it by itself.
    if (start === 0 && file.size <= 24 * 1024 * 1024) return file;
    throw Object.assign(new Error("לא הצלחנו לחלץ את הקול מהקובץ (" + (e.message || e) + "). נסו קובץ MP3, M4A או MP4."), { fatal: true });
  }
}

/* ---------------------------------------------------------------- transcription --------------------- */

async function failure(res, who) {
  let detail = "";
  try { const j = await res.json(); detail = (j && j.error && (j.error.message || j.error)) || ""; } catch (e) { /* ignore */ }
  const err = new Error(`${who}: ${res.status} ${String(detail).slice(0, 200)}`);
  err.status = res.status;
  if (res.status === 429) {
    const after = Number(res.headers.get("retry-after"));
    const m = String(detail).match(/try again in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
    const fromText = m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
    err.retryAfter = Math.max(5, Math.ceil(after || fromText || 60));
  }
  if (res.status === 401 || res.status === 403) err.badKey = true;
  return err;
}

export async function transcribeGroq(audio, { key, model = GROQ_STT_MODELS[0], signal, fetchImpl = fetch, name = "audio.ogg" }) {
  const form = new FormData();
  form.append("file", audio, audio.name || name);
  form.append("model", model);
  form.append("language", "en");
  form.append("temperature", "0");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  form.append("timestamp_granularities[]", "segment");
  const res = await fetchImpl(GROQ_STT_URL, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal });
  if (!res.ok) throw await failure(res, "Groq");
  return await res.json();
}

const GEMINI_TASK = (start, end) =>
  `Transcribe the English speech word for word, exactly as spoken, from ${formatTime(start)} to ${formatTime(end)}. ` +
  `Return ONLY a JSON array, one item per spoken sentence or short phrase (at most 12 words), in order: ` +
  `[{"s":"M:SS.s","e":"M:SS.s","t":"the words"}]. s and e are the moments the item starts and ends in the video. ` +
  `Do not summarise, translate, correct or add anything. No speaker names, no sound descriptions. If nothing is said, return [].`;

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function transcribeGemini({ audio, youtubeUrl, start, end, clipStart = 0, key, model, signal, fetchImpl = fetch }) {
  const media = youtubeUrl
    ? { file_data: { file_uri: youtubeUrl }, video_metadata: { start_offset: `${Math.floor(start)}s`, end_offset: `${Math.ceil(end)}s`, fps: 0.1 } }
    : { inline_data: { mime_type: audio.type || "audio/ogg", data: await blobToBase64(audio) } };
  // an audio clip is timed from its own start; a YouTube video from the start of the video
  const task = youtubeUrl ? GEMINI_TASK(start, end) : GEMINI_TASK(0, end - clipStart);
  const res = await fetchImpl(GEMINI_URL(model), {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ parts: [media, { text: task }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 32768, ...(youtubeUrl ? { mediaResolution: "MEDIA_RESOLUTION_LOW" } : {}) },
    }),
    signal,
  });
  if (!res.ok) throw await failure(res, "Gemini");
  const json = await res.json();
  const cand = json && json.candidates && json.candidates[0];
  const text = ((cand && cand.content && cand.content.parts) || []).map((p) => p.text || "").join("");
  if (cand && cand.finishReason === "MAX_TOKENS") throw new Error("Gemini: התשובה נקטעה");
  let list;
  try { list = JSON.parse(text.replace(/^```(?:json)?|```$/g, "").trim()); } catch (e) { throw new Error("Gemini: תשובה לא קריאה"); }
  if (youtubeUrl) return wordsFromSentences(list, start, end);
  return wordsFromSentences(list, 0, end - clipStart).map((w) => ({ w: w.w, s: w.s + clipStart, e: w.e + clipStart }));
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(done, ms);
    function done() { if (signal) signal.removeEventListener("abort", stop); resolve(); }
    function stop() { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")); }
    if (signal) signal.addEventListener("abort", stop, { once: true });
  });

/**
 * Transcribes every chunk that is not done yet, one after the other, and hands each chapter over the moment
 * it is ready (so reading can start after the first). Quota limits are waited out; it can be stopped and
 * started again at any time without paying twice for a finished chunk.
 *
 *  source:   { file } or { youtubeUrl }
 *  keys():   { groq, gemini, geminiModel } — read again before every request, so a key added later is used
 */
export async function transcribeVideo({ source, duration, done = [], keys, onChapter, onStatus, signal, fetchImpl, extract = extractAudio, wait = sleep }) {
  const plan = chunkPlan(duration);
  let failures = 0;
  const limitedUntil = {}; // model -> time it can be used again (kept for the whole video)
  const badProviders = new Set();
  for (const chunk of plan) {
    if (done[chunk.index]) continue;
    const isLast = chunk.index === plan.length - 1;
    const from = Math.max(0, chunk.start - OVERLAP);
    const to = Math.min(duration, chunk.end + OVERLAP);
    let audio = null;
    for (;;) {
      if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
      const k = keys();
      const youtube = !!source.youtubeUrl;
      const engines = [];
      if (!youtube && k.groq) GROQ_STT_MODELS.forEach((m) => engines.push({ id: m, provider: "groq" }));
      if (k.gemini) engines.push({ id: k.geminiModel, provider: "google" });
      if (!engines.length) {
        throw Object.assign(new Error(youtube ? "לתמלול סרטון YouTube צריך מפתח Google (Gemini) בהגדרות." : "לתמלול צריך מפתח Groq או Google בהגדרות."), { fatal: true });
      }
      const usable = engines.filter((e) => !badProviders.has(e.provider));
      if (!usable.length) {
        const who = engines[0].provider === "groq" ? "Groq" : "Google";
        throw Object.assign(new Error(`המפתח של ${who} לא התקבל. בדקו אותו בהגדרות.`), { fatal: true });
      }
      const now = Date.now();
      const engine = usable.find((e) => !(limitedUntil[e.id] > now));
      if (!engine) {
        const seconds = Math.ceil((Math.min(...usable.map((e) => limitedUntil[e.id])) - now) / 1000);
        onStatus && onStatus({ index: chunk.index, total: plan.length, waiting: seconds });
        await wait(Math.min(seconds, 60) * 1000, signal);
        continue;
      }
      onStatus && onStatus({ index: chunk.index, total: plan.length });
      try {
        let words;
        if (youtube) {
          words = await transcribeGemini({ youtubeUrl: source.youtubeUrl, start: chunk.start, end: chunk.end, key: k.gemini, model: engine.id, signal, fetchImpl });
        } else {
          audio = audio || (await extract(source.file, from, to));
          if (engine.provider === "groq") {
            const json = await transcribeGroq(audio, { key: k.groq, model: engine.id, signal, fetchImpl });
            words = wordsFromWhisper(json).map((w) => ({ w: w.w, s: w.s + from, e: w.e + from }));
          } else {
            words = await transcribeGemini({ audio, start: from, end: to, clipStart: from, key: k.gemini, model: engine.id, signal, fetchImpl });
          }
          words = wordsInRange(words, chunk.start, chunk.end, isLast);
        }
        await onChapter(chunk, { ...buildChapterText(words), engine: engine.id });
        done[chunk.index] = true;
        failures = 0;
        break;
      } catch (e) {
        if (e.name === "AbortError" || e.fatal) throw e;
        if (e.retryAfter) { limitedUntil[engine.id] = Date.now() + e.retryAfter * 1000; continue; }
        if (e.badKey) { badProviders.add(engine.provider); continue; }
        failures++;
        if (failures >= 5) throw e;
        if (e.status === 400 || e.status === 404 || e.status === 413) limitedUntil[engine.id] = Date.now() + 10 * 60 * 1000;
        else await wait(Math.min(30, 3 * failures) * 1000, signal);
      }
    }
  }
}
