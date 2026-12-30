// Video and audio books — the screen parts: adding one (file / link / YouTube) and the player that sits above
// the transcript and tells the reader which word is being spoken. The engine is in videoEngine.js.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CHUNK_SECONDS, youtubeId, mediaDuration, mediaKind, decodeTimes, wordIndexAt, sentenceStart, timeOfChar, formatTime } from "./videoEngine.js";
import { saveVideo, getVideoFile, deleteVideo } from "./videoStore.js";

const newId = () => `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const extOf = (name) => (String(name || "").match(/\.(mp4|m4v|mov|webm|mkv|ogv|mp3|m4a|aac|ogg|oga|opus|wav|flac|weba)$/i) || [""])[0].toLowerCase();
const TYPES = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".ogv": "video/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav", ".flac": "audio/flac", ".weba": "audio/webm" };
export const MEDIA_ACCEPT = "video/*,audio/*,.mkv,.mov,.mp4,.m4v,.webm,.mp3,.m4a,.aac,.ogg,.oga,.opus,.wav,.flac,.weba";
const titleFromName = (name) => {
  let s = String(name || "").split("/").pop();
  try { s = decodeURIComponent(s); } catch (e) { /* keep */ }
  return s.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[_.]+/g, " ").trim() || "Video";
};
const megabytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB");

/* ---------------------------------------------------------------- YouTube --------------------------- */

let youtubeApi = null;
function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (youtubeApi) return youtubeApi;
  youtubeApi = new Promise((resolve, reject) => {
    const fail = () => { youtubeApi = null; reject(new Error("לא הצלחנו לטעון את הנגן של YouTube. בדקו את החיבור לאינטרנט.")); };
    const timer = setTimeout(fail, 20000);
    const before = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { clearTimeout(timer); if (before) before(); resolve(window.YT); };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.onerror = () => { clearTimeout(timer); s.remove(); fail(); };
    document.head.appendChild(s);
  });
  return youtubeApi;
}

async function youtubeInfo(id) {
  const YT = await loadYouTubeApi();
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;left:-9999px;top:0;width:320px;height:180px";
  const el = document.createElement("div");
  box.appendChild(el);
  document.body.appendChild(box);
  let player = null;
  try {
    return await new Promise((resolve, reject) => {
      const giveUp = setTimeout(() => reject(new Error("לא הצלחנו לקבל את פרטי הסרטון מ-YouTube.")), 20000);
      const finish = (fn, x) => { clearTimeout(giveUp); fn(x); };
      player = new YT.Player(el, {
        videoId: id,
        events: {
          onReady: () => {
            let tries = 0;
            const look = () => {
              const duration = player.getDuration();
              const data = (player.getVideoData && player.getVideoData()) || {};
              if (duration > 0) return finish(resolve, { duration, title: data.title || "" });
              if (++tries > 60) return finish(reject, new Error("זה שידור חי או סרטון שאי אפשר לקרוא את אורכו."));
              setTimeout(look, 200);
            };
            look();
          },
          onError: () => finish(reject, new Error("YouTube לא מאפשר להציג את הסרטון הזה (פרטי, נמחק או חסום להטמעה).")),
        },
      });
    });
  } finally {
    try { player && player.destroy(); } catch (e) { /* ignore */ }
    box.remove();
  }
}

/* ---------------------------------------------------------------- adding a video -------------------- */

// A small picture of the video for the library (and the home-screen shortcut). Null when it cannot be made.
function makeThumb(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (x) => { clearTimeout(timer); v.removeAttribute("src"); URL.revokeObjectURL(url); resolve(x); };
    const timer = setTimeout(() => done(null), 6000);
    const draw = () => {
      try {
        if (!v.videoWidth) return done(null);
        const c = document.createElement("canvas");
        c.width = 320;
        c.height = 180;
        const g = c.getContext("2d");
        g.fillStyle = "#000";
        g.fillRect(0, 0, 320, 180);
        const k = Math.min(320 / v.videoWidth, 180 / v.videoHeight);
        g.drawImage(v, (320 - v.videoWidth * k) / 2, (180 - v.videoHeight * k) / 2, v.videoWidth * k, v.videoHeight * k);
        done(c.toDataURL("image/jpeg", 0.7));
      } catch (e) { done(null); }
    };
    v.muted = true;
    v.preload = "auto";
    v.onerror = () => done(null);
    v.onloadeddata = () => { v.onseeked = draw; v.currentTime = Math.min(3, (v.duration || 0) / 4) || 0.1; };
    v.src = url;
  });
}

// what the app needs to know about a file that is already saved on the device
async function inspect(id, mime) {
  const stored = await getVideoFile(id, mime);
  const duration = await mediaDuration(stored);
  const kind = await mediaKind(stored, mime);
  return { duration, kind, thumb: kind === "video" ? await makeThumb(stored) : null };
}

async function download(url, backendUrl, signal) {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) throw new Error(String(res.status));
    return res;
  } catch (e) {
    if (e.name === "AbortError") throw e;
    // the video's server does not let the browser read it: pass it through our own server
    let res;
    try { res = await fetch(`${backendUrl}/api/media-proxy?url=${encodeURIComponent(url)}`, { signal }); }
    catch (x) { if (x.name === "AbortError") throw x; throw new Error("לא הצלחנו להגיע לקישור. בדקו את החיבור ואת הקישור."); }
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      throw new Error((j && j.error) || `הקישור לא נפתח (${res.status}).`);
    }
    return res;
  }
}

async function saveFromLink(link, id, backendUrl, onProgress, signal) {
  const res = await download(link, backendUrl, signal);
  const type = (res.headers.get("content-type") || "").split(";")[0];
  const path = new URL(link).pathname;
  if (!/^(video|audio)\//.test(type) && !extOf(path)) {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error("הקישור מוביל לדף אינטרנט ולא לקובץ וידאו או קול. הדביקו קישור ישיר לקובץ (MP4 / WebM / MP3) או קישור של YouTube.");
  }
  const total = Number(res.headers.get("content-length")) || 0;
  const mime = /^(video|audio)\//.test(type) ? type : TYPES[extOf(path)] || "video/mp4";
  await saveVideo(id, res.body, { type: mime, signal, onProgress: (n) => onProgress(total ? `מורידים למכשיר… ${Math.min(99, Math.round((n / total) * 100))}%` : `מורידים למכשיר… ${megabytes(n)}`) });
  return { mime, fileName: titleFromName(path) };
}

// Brings the video onto the device (or, for YouTube, only reads its details) -> what the book needs.
export async function prepareVideo({ file, link }, { backendUrl, onProgress, signal }) {
  if (file) {
    const id = newId() + extOf(file.name);
    const mime = file.type || TYPES[extOf(file.name)] || "video/mp4";
    await saveVideo(id, file, { type: mime, signal, onProgress: (n) => onProgress(`שומרים במכשיר… ${Math.min(100, Math.round((n / file.size) * 100))}%`) });
    try {
      onProgress("בודקים את הקובץ…");
      return { source: "file", mediaId: id, mime, fileName: file.name, title: titleFromName(file.name), ...(await inspect(id, mime)) };
    } catch (e) { await deleteVideo(id); throw e; }
  }
  const text = String(link || "").trim();
  const yt = youtubeId(text);
  if (yt) {
    onProgress("קוראים את פרטי הסרטון מ-YouTube…");
    const info = await youtubeInfo(yt);
    return { source: "youtube", kind: "video", thumb: `https://i.ytimg.com/vi/${yt}/mqdefault.jpg`, mediaId: null, youtubeId: yt, url: `https://www.youtube.com/watch?v=${yt}`, title: info.title || "YouTube", duration: info.duration };
  }
  let u;
  try { u = new URL(text); } catch (e) { throw new Error("זה לא נראה כמו קישור. הדביקו קישור שמתחיל ב-https://"); }
  if (u.protocol !== "https:") throw new Error("אפשר להוסיף רק קישור מאובטח (https://).");
  const id = newId() + (extOf(u.pathname) || ".mp4");
  onProgress("מתחברים לקישור…");
  const got = await saveFromLink(u.href, id, backendUrl, onProgress, signal);
  try {
    onProgress("בודקים את הקובץ…");
    return { source: "url", mediaId: id, url: u.href, mime: got.mime, fileName: got.fileName, title: got.fileName, ...(await inspect(id, got.mime)) };
  } catch (e) { await deleteVideo(id); throw e; }
}

const card = { background: "var(--paper-raised)", border: "1px solid var(--line)", borderRadius: 10 };
const bigButton = (primary, off) => ({ width: "100%", padding: "11px 0", borderRadius: 10, fontFamily: "'Assistant', sans-serif", fontWeight: 700, fontSize: 14, cursor: off ? "default" : "pointer", opacity: off ? 0.45 : 1, border: primary ? "none" : "1.5px solid var(--line-strong)", background: primary ? "var(--ink)" : "transparent", color: primary ? "var(--paper)" : "var(--ink)" });
const spinner = <span style={{ width: 16, height: 16, flexShrink: 0, borderRadius: "50%", border: "2.5px solid #3E7C7440", borderTopColor: "#3E7C74", animation: "spin 0.8s linear infinite", display: "inline-block" }} />;

export function VideoImportModal({ onClose, onImport, keys, onOpenSettings, useBackLayer }) {
  const [tab, setTab] = useState("file");
  const [file, setFile] = useState(null);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const cancel = () => { if (abortRef.current) abortRef.current.abort(); onClose(); };
  useBackLayer(cancel);
  const k = keys();
  const isYouTube = tab === "link" && !!youtubeId(link);
  const missing = isYouTube
    ? (!k.gemini ? "לתמלול סרטון YouTube צריך מפתח Google (Gemini)." : null)
    : (!k.groq && !k.gemini ? "לתמלול צריך מפתח Groq (מומלץ, מדויק ביותר) או Google." : null);
  const ready = (tab === "file" ? !!file : !!link.trim()) && !missing && !busy;

  async function go() {
    if (!ready) return;
    setBusy(true);
    setErr(null);
    abortRef.current = new AbortController();
    try {
      await onImport(tab === "file" ? { file } : { link }, { onProgress: setProgress, signal: abortRef.current.signal });
    } catch (e) {
      if (e && e.name === "AbortError") return;
      setErr((e && e.message) || "שגיאה לא ידועה");
      setBusy(false);
    }
  }

  const tabButton = (key, text) => (
    <button type="button" onClick={() => !busy && setTab(key)} style={{ ...bigButton(tab === key, busy), opacity: 1, flex: 1 }}>{text}</button>
  );

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(35,52,46,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 90, padding: 20 }} onClick={() => !busy && onClose()}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "var(--paper)", borderRadius: 16, padding: 22, maxWidth: 440, width: "100%", boxShadow: "0 20px 50px rgba(0,0,0,0.25)", maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ fontFamily: "'Frank Ruhl Libre', serif", fontSize: 19, fontWeight: 700, marginBottom: 8 }}>הוספת סרט, סרטון או קול</div>
        <div style={{ fontSize: 13.5, color: "#5c665f", marginBottom: 14, lineHeight: 1.6 }}>
          הקובץ ייפתח כמו ספר: למעלה הנגן, ומתחתיו התמלול באנגלית שמסומן תוך כדי הדיבור. לחיצה על מילה מתרגמת אותה.
        </div>
        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          {tabButton("file", "קובץ מהמכשיר")}
          {tabButton("link", "קישור")}
        </div>
        {tab === "file" ? (
          <>
            <input ref={inputRef} type="file" accept={MEDIA_ACCEPT} style={{ display: "none" }} onChange={(e) => setFile((e.target.files && e.target.files[0]) || null)} />
            <div onClick={() => !busy && inputRef.current && inputRef.current.click()} style={{ ...card, border: "1.5px dashed var(--line-strong)", padding: "18px 14px", textAlign: "center", cursor: busy ? "default" : "pointer", marginBottom: 12 }}>
              <div style={{ fontSize: 14, wordBreak: "break-word" }}>{file ? `${file.name} (${megabytes(file.size)})` : "לחצו לבחירת סרטון או קובץ קול"}</div>
            </div>
          </>
        ) : (
          <>
            <input type="url" dir="ltr" value={link} disabled={busy} onChange={(e) => setLink(e.target.value)} placeholder="https://…" style={{ ...card, width: "100%", boxSizing: "border-box", padding: "12px", fontSize: 14, marginBottom: 6, color: "var(--ink)" }} />
            <div style={{ fontSize: 12, color: "#8a938c", marginBottom: 12, lineHeight: 1.5 }}>קישור ישיר לקובץ וידאו או קול (יורד ונשמר במכשיר), או קישור של YouTube (צריך להיות סרטון ציבורי; הוא מתנגן מ-YouTube ודורש אינטרנט).</div>
          </>
        )}
        {missing && (
          <div style={{ ...card, padding: "10px 12px", marginBottom: 12, fontSize: 12.5, color: "#8B3A3A", lineHeight: 1.6 }}>
            {missing}{" "}
            <button type="button" onClick={onOpenSettings} style={{ background: "none", border: "none", padding: 0, color: "#2f6a62", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", fontSize: "inherit", textDecoration: "underline" }}>לחיבור מפתח בהגדרות</button>
          </div>
        )}
        {busy && <div style={{ fontSize: 13, color: "#5c665f", marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>{spinner}{progress || "מתחילים…"}</div>}
        {err && <div style={{ fontSize: 12.5, color: "#8B3A3A", marginBottom: 12, lineHeight: 1.5 }}>{err}</div>}
        <div style={{ ...card, padding: "10px 12px", marginBottom: 14, fontSize: 12, color: "#5c665f", lineHeight: 1.6 }}>
          🔒 תמיד פרטי: הקובץ נשמר רק במכשיר הזה ולא עולה לשום מאגר. לתמלול נשלח רק הקול אל ספק ה-AI, עם המפתח שלכם.
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <button type="button" onClick={go} disabled={!ready} style={bigButton(true, !ready)}>{busy ? "מוסיפים…" : "הוסיפו ותמללו"}</button>
          <button type="button" onClick={cancel} style={bigButton(false)}>ביטול</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- the player ------------------------ */

const POS_KEY = (storyId) => `rr-video-pos-${storyId}`;
export const readPos = (storyId) => { try { return Number(localStorage.getItem(POS_KEY(storyId))) || 0; } catch (e) { return 0; } };
export const writePos = (storyId, t) => { try { localStorage.setItem(POS_KEY(storyId), String(Math.floor(t))); } catch (e) { /* ignore */ } };
const RATES = [0.5, 0.75, 1, 1.25];

/**
 * The frame above the transcript. Reports the character offset (in this chapter's text) of the word being
 * spoken, moves to the next chapter when the video does, and lets the reader control it:
 * controlRef.current = { isPlaying(), pause(), pickWord(charOffset) }.
 */
export function VideoPlayer({ story, chapter, chapterIndex, color, background, controlRef, onWord, onChapter, status, onRetry, backendUrl }) {
  const video = story.video;
  const isYouTube = video.source === "youtube";
  const isAudio = video.kind === "audio";
  const Media = isAudio ? "audio" : "video";
  const [src, setSrc] = useState(null);
  const [missing, setMissing] = useState(false);
  const [again, setAgain] = useState(""); // progress text while the file is brought back
  const [rate, setRate] = useState(1);
  const [reload, setReload] = useState(0);
  const elRef = useRef(null);
  const ytBoxRef = useRef(null);
  const media = useRef(null); // { time(), seek(t), paused(), play(), pause(), rate(r) }
  const seekUntil = useRef(0);
  const lastWord = useRef(null);
  const picked = useRef(null);
  const savedAt = useRef(0);

  const decoded = useMemo(() => decodeTimes(chapter.video && chapter.video.times), [chapter.video && chapter.video.times]);
  const start = chapterIndex * CHUNK_SECONDS;
  const chapterOf = (t) => Math.max(0, Math.min(story.totalChapters - 1, Math.floor(t / CHUNK_SECONDS)));

  const live = useRef({});
  live.current = { decoded, chapterIndex, onWord, onChapter, content: chapter.content };

  const seek = (t) => {
    if (!media.current) return;
    seekUntil.current = Date.now() + 1500; // YouTube reports the old time for a moment after a jump
    media.current.seek(Math.max(0, t));
    lastWord.current = null;
  };

  const tick = () => {
    const m = media.current;
    if (!m) return;
    const t = m.time();
    const cur = live.current;
    const at = chapterOf(t);
    if (at !== cur.chapterIndex) {
      if (Date.now() < seekUntil.current) return;
      cur.onWord(null);
      lastWord.current = null;
      cur.onChapter(at);
      return;
    }
    seekUntil.current = 0;
    // keep the place, also if the app is closed while the video plays or after a jump while paused
    if (t > 0 && Math.abs(t - savedAt.current) >= 2) { savedAt.current = t; writePos(story.id, t); }
    const i = wordIndexAt(cur.decoded, t);
    const char = i < 0 ? null : cur.decoded.chars[i];
    if (char !== lastWord.current) {
      lastWord.current = char;
      cur.onWord(char);
    }
  };

  // The highlight follows the video closely while it plays.
  const loop = useRef(0);
  const run = () => { clearInterval(loop.current); loop.current = setInterval(tick, 70); };
  const stop = () => { clearInterval(loop.current); tick(); if (media.current) writePos(story.id, media.current.time()); };
  useEffect(() => () => { clearInterval(loop.current); if (media.current) writePos(story.id, media.current.time()); live.current.onWord(null); }, []);

  // Choosing another chapter by hand moves the video there.
  const ready = () => {
    const saved = readPos(story.id);
    const want = chapterOf(saved) === live.current.chapterIndex ? saved : live.current.chapterIndex * CHUNK_SECONDS;
    if (want > 0) seek(want);
  };
  // (layout effect: before the next playback tick could mistake the old position for a chapter change)
  useLayoutEffect(() => {
    lastWord.current = null;
    picked.current = null;
    if (media.current && chapterOf(media.current.time()) !== chapterIndex) seek(start);
  }, [chapterIndex]);
  useEffect(() => { lastWord.current = null; tick(); }, [decoded]);

  useEffect(() => {
    if (controlRef) {
      controlRef.current = {
        isPlaying: () => !!media.current && !media.current.paused(),
        pause: () => media.current && media.current.pause(),
        // a word tapped while paused = "play from here" (tap it again to cancel)
        pickWord: (char) => { picked.current = picked.current === char ? null : char; },
      };
    }
    return () => { if (controlRef) controlRef.current = null; };
  }, [controlRef]);

  const playFromPick = () => {
    if (picked.current == null) return;
    const t = timeOfChar(live.current.decoded, picked.current);
    picked.current = null;
    if (t != null) seek(t);
  };

  // ---- a file on the device
  useEffect(() => {
    if (isYouTube) return undefined;
    let url = null;
    let gone = false;
    getVideoFile(video.mediaId, video.mime).then((file) => {
      if (gone) return;
      if (!file) { setMissing(true); return; }
      url = URL.createObjectURL(file);
      setMissing(false);
      setSrc(url);
    });
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [video.mediaId, reload]);

  const attachElement = (el) => {
    elRef.current = el;
    media.current = el
      ? { time: () => el.currentTime, seek: (t) => { el.currentTime = t; }, paused: () => el.paused, play: () => el.play().catch(() => {}), pause: () => el.pause(), rate: (r) => { el.playbackRate = r; } }
      : media.current && media.current.youtube ? media.current : null;
  };
  const elementRef = useRef(null);
  if (!elementRef.current) elementRef.current = attachElement;

  // ---- YouTube
  useEffect(() => {
    if (!isYouTube) return undefined;
    let player = null;
    let gone = false;
    const host = document.createElement("div");
    loadYouTubeApi().then((YT) => {
      if (gone || !ytBoxRef.current) return;
      ytBoxRef.current.appendChild(host);
      player = new YT.Player(host, {
        videoId: video.youtubeId,
        width: "100%",
        height: "100%",
        playerVars: { playsinline: 1, rel: 0, hl: "en" },
        events: {
          onReady: () => {
            media.current = {
              youtube: true,
              time: () => player.getCurrentTime() || 0,
              seek: (t) => player.seekTo(t, true),
              paused: () => player.getPlayerState() !== 1,
              play: () => player.playVideo(),
              pause: () => player.pauseVideo(),
              rate: (r) => player.setPlaybackRate(r),
            };
            ready();
          },
          onStateChange: (e) => {
            if (e.data === 1) { playFromPick(); run(); } else if (e.data === 2 || e.data === 0) stop();
          },
        },
      });
    }).catch(() => setMissing(true));
    return () => {
      gone = true;
      clearInterval(loop.current);
      try { if (media.current) writePos(story.id, media.current.time()); player && player.destroy(); } catch (e) { /* ignore */ }
      media.current = null;
      host.remove();
    };
  }, [video.youtubeId, reload]);

  async function bringBack(file) {
    setAgain("שומרים במכשיר…");
    try {
      if (file) await saveVideo(video.mediaId, file, { type: video.mime });
      else await saveFromLink(video.url, video.mediaId, backendUrl, setAgain);
      setAgain("");
      setMissing(false);
      setReload((n) => n + 1);
    } catch (e) { setAgain((e && e.message) || "לא הצלחנו להביא את הסרטון."); }
  }

  const replaySentence = () => {
    const m = media.current;
    if (!m) return;
    const cur = live.current;
    let i = wordIndexAt(cur.decoded, m.time());
    if (i < 0) i = cur.decoded.starts.findIndex((s) => s > m.time()) - 1;
    if (i < 0) { seek(m.time() - 5); m.play(); return; }
    let k = sentenceStart(cur.decoded, cur.content, i);
    // pressed right at the start of a sentence: go back to the one before
    if (m.time() - cur.decoded.starts[k] < 1.2 && k > 0) k = sentenceStart(cur.decoded, cur.content, k - 1);
    seek(cur.decoded.starts[k]);
    m.play();
  };

  const pill = (on) => ({ flex: "1 1 0", minWidth: 0, padding: "6px 2px", borderRadius: 999, border: `1.5px solid ${on ? color : "var(--line-strong)"}`, background: on ? color : "var(--paper-raised)", color: on ? "#fff" : "var(--ink)", fontFamily: "'Assistant', sans-serif", fontWeight: 700, fontSize: 12, cursor: "pointer" });

  return (
    <div data-video-frame style={{ position: "sticky", top: 0, zIndex: 25, background, margin: "-10px -14px 16px", padding: "10px 14px 8px", borderBottom: "1px solid var(--line)" }}>
      <div style={{ position: "relative", width: "100%", ...(isAudio ? { minHeight: 118, display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 8, padding: 10, boxSizing: "border-box", background: color } : { aspectRatio: "16 / 9", maxHeight: "42vh", background: "#000" }), borderRadius: 10, overflow: "hidden" }}>
        {isAudio && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, color: "#fff", fontWeight: 700, fontSize: 13.5, minWidth: 0 }}>
            <span style={{ fontSize: 26 }} aria-hidden="true">🎧</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "ltr" }}>{story.storyTitle}</span>
          </div>
        )}
        {isYouTube ? (
          <div ref={ytBoxRef} style={{ position: "absolute", inset: 0 }} />
        ) : (
          src && (
            <Media
              ref={elementRef.current}
              src={src}
              controls
              playsInline
              preload="metadata"
              style={isAudio ? { width: "100%", display: "block", height: 44 } : { width: "100%", height: "100%", objectFit: "contain", display: "block" }}
              onLoadedMetadata={(e) => { e.currentTarget.playbackRate = rate; ready(); }}
              onPlay={() => { playFromPick(); run(); }}
              onPause={stop}
              onEnded={stop}
              onSeeked={tick}
              onTimeUpdate={() => { if (elRef.current && elRef.current.paused) tick(); }}
            />
          )
        )}
        {missing && (
          <div dir="rtl" style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", gap: 10, alignItems: "center", justifyContent: "center", padding: 16, textAlign: "center", color: "#fff", fontSize: 13, fontFamily: "'Assistant', sans-serif" }}>
            {isYouTube ? (
              <>
                <div>לא הצלחנו לטעון את YouTube. צריך חיבור לאינטרנט.</div>
                <button type="button" style={{ ...pill(true), flex: "none", padding: "8px 18px" }} onClick={() => { setMissing(false); setReload((n) => n + 1); }}>ניסיון נוסף</button>
              </>
            ) : (
              <>
                <div>{again || "הקובץ לא נמצא במכשיר הזה."}</div>
                {video.source === "url" ? (
                  <button type="button" style={{ ...pill(true), flex: "none", padding: "8px 18px" }} onClick={() => bringBack(null)}>הורדה מחדש</button>
                ) : (
                  <label style={{ ...pill(true), flex: "none", padding: "8px 18px" }}>
                    בחרו את הקובץ שוב
                    <input type="file" accept={MEDIA_ACCEPT} style={{ display: "none" }} onChange={(e) => e.target.files && e.target.files[0] && bringBack(e.target.files[0])} />
                  </label>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <div dir="rtl" style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 8 }}>
        <button type="button" style={{ ...pill(false), flex: "1.6 1 0" }} onClick={replaySentence} disabled={!decoded.starts.length}>↺ חזרה על המשפט</button>
        {RATES.map((r) => (
          <button key={r} type="button" dir="ltr" style={pill(rate === r)} onClick={() => { setRate(r); if (media.current) media.current.rate(r); }}>{r}×</button>
        ))}
      </div>
      <div dir="rtl" style={{ fontSize: 11.5, color: "#8a938c", marginTop: 5, fontFamily: "'Assistant', sans-serif", textAlign: "center" }}>
        {formatTime(start)}–{formatTime(Math.min(video.duration, start + CHUNK_SECONDS))} מתוך {formatTime(video.duration)}
      </div>
      {chapter.video && chapter.video.times === undefined && (
        <div dir="rtl" role="status" style={{ ...card, padding: "10px 12px", marginTop: 8, fontSize: 13, display: "flex", gap: 10, alignItems: "center", fontFamily: "'Assistant', sans-serif" }}>
          {status && status.error ? (
            <>
              <span style={{ flex: 1, color: "#8B3A3A" }}>{status.error}</span>
              <button type="button" style={{ ...pill(true), flex: "none", padding: "7px 14px" }} onClick={onRetry}>ניסיון נוסף</button>
            </>
          ) : (
            <>
              {spinner}
              <span style={{ flex: 1 }}>
                {status && status.waiting
                  ? `המכסה החינמית של התמלול נגמרה לרגע. ממשיכים אוטומטית בעוד כ-${status.waiting > 90 ? Math.ceil(status.waiting / 60) + " דקות" : status.waiting + " שניות"}.`
                  : status
                  ? `מתמללים… קטע ${status.index + 1} מתוך ${status.total}. אפשר כבר ${isAudio ? "להאזין" : "לצפות"}.`
                  : "ממתינים לתמלול…"}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
