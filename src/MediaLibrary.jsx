// The "סרטים וסרטונים" tab of the library: every video, film, YouTube link and audio file the reader added,
// with search (by name, or by a word that is said), filters and sorting. Everything here is private.
import React, { useMemo, useState } from "react";
import { CHUNK_SECONDS, formatTime, decodeTimes, timeOfChar } from "./videoEngine.js";
import { readPos, writePos } from "./VideoBook.jsx";

export const MEDIA_DEFAULTS = { sort: "added", type: "all", length: "all", status: "all" };

const TYPES = [["all", "הכל"], ["video", "🎬 וידאו"], ["audio", "🎧 קול"], ["youtube", "▶ YouTube"]];
const LENGTHS = [["all", "כל האורכים"], ["short", "עד 5 דקות"], ["mid", "5–20 דקות"], ["long", "מעל 20 דקות"]];
const STATUSES = [["all", "הכל"], ["new", "עוד לא התחלתי"], ["started", "באמצע"], ["done", "סיימתי"], ["liked", "♥ אהבתי"]];
const SORTS = [["added", "נוסף לאחרונה"], ["opened", "נפתח לאחרונה"], ["name", "שם"], ["length", "אורך"]];

const typeOf = (s) => (s.video.source === "youtube" ? "youtube" : s.video.kind === "audio" ? "audio" : "video");
const lengthOf = (s) => (s.video.duration <= 300 ? "short" : s.video.duration <= 1200 ? "mid" : "long");

// where the words that were searched for are said first: { chapter, char, time, text } or null
export function findSpoken(story, query) {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return null;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const re = new RegExp(`(^|[^a-z0-9'])(${escaped})`, "i"); // a word (or phrase) that starts this way
  for (let c = 0; c < (story.chapters || []).length; c++) {
    const content = story.chapters[c].content || "";
    const m = re.exec(content);
    if (!m) continue;
    const char = m.index + m[1].length;
    const times = story.chapters[c].video && story.chapters[c].video.times;
    const at = times ? timeOfChar(decodeTimes(times), char) : null;
    const from = Math.max(0, content.lastIndexOf(" ", Math.max(0, char - 30)));
    const text = content.slice(from, char + q.length + 40).replace(/\s+/g, " ").trim();
    return { chapter: c, char, time: at != null ? at : c * CHUNK_SECONDS, text };
  }
  return null;
}

const chip = (on, color) => ({ border: `1.5px solid ${on ? color : "var(--line-strong)"}`, background: on ? color : "transparent", color: on ? "var(--paper)" : "var(--ink)", borderRadius: 999, padding: "5px 11px", fontSize: 11, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" });
const iconButton = { border: "none", background: "transparent", cursor: "pointer", padding: "6px 9px", fontSize: 15, lineHeight: 1, color: "var(--ink)" };

function Chips({ options, value, onPick, color, label }) {
  return (
    <div role="group" aria-label={label} style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 8 }}>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} style={chip(value === key, color)} onClick={() => onPick(key)}>{text}</button>
      ))}
    </div>
  );
}

function Thumb({ story, color, width }) {
  const [failed, setFailed] = useState(false);
  const src = !failed && story.video.thumb;
  return (
    <div style={{ position: "relative", width, flexShrink: 0, alignSelf: "flex-start", aspectRatio: "16 / 9", borderRadius: 8, overflow: "hidden", background: color, display: "flex", alignItems: "center", justifyContent: "center" }}>
      {src ? <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <span aria-hidden="true" style={{ fontSize: 26 }}>{typeOf(story) === "audio" ? "🎧" : "🎬"}</span>}
      <span dir="ltr" style={{ position: "absolute", right: 4, bottom: 4, background: "rgba(0,0,0,0.72)", color: "#fff", borderRadius: 4, padding: "1px 5px", fontSize: 10.5, fontWeight: 700 }}>{formatTime(story.video.duration)}</span>
    </div>
  );
}

export function MediaLibrary({ stories, prefs, onPrefs, gridView, color, onOpen, onOpenAt, onAdd, onDelete, onToggleLiked, onShortcut, titleMatches, useShown, Icon }) {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const { sort, type, length, status } = { ...MEDIA_DEFAULTS, ...(prefs || {}) };

  const all = useMemo(() => stories.filter((s) => s && s.video), [stories]);
  const list = useMemo(() => {
    const rows = [];
    for (const s of all) {
      const pos = readPos(s.id);
      const started = pos > 2;
      if (type !== "all" && typeOf(s) !== type) continue;
      if (length !== "all" && lengthOf(s) !== length) continue;
      if (status === "liked" && !s.liked) continue;
      if (status === "done" && !s.read) continue;
      if (status === "started" && (s.read || !started)) continue;
      if (status === "new" && (s.read || started)) continue;
      let hit = null;
      if (query.trim() && !titleMatches(s.storyTitle, query)) {
        hit = findSpoken(s, query);
        if (!hit) continue;
      }
      rows.push({ story: s, pos, hit });
    }
    const by = {
      added: (a, b) => (b.story.createdAt || 0) - (a.story.createdAt || 0),
      opened: (a, b) => (b.story.lastOpenedAt || 0) - (a.story.lastOpenedAt || 0) || (b.story.createdAt || 0) - (a.story.createdAt || 0),
      name: (a, b) => String(a.story.storyTitle).localeCompare(String(b.story.storyTitle)),
      length: (a, b) => a.story.video.duration - b.story.video.duration,
    };
    return rows.sort(by[sort] || by.added);
  }, [all, sort, type, length, status, query]);

  const shown = useShown(list.length, `media|${sort}|${type}|${length}|${status}|${query}`);
  const run = () => setQuery(draft);

  const open = ({ story, hit }) => {
    if (!hit) return onOpen(story.id);
    writePos(story.id, hit.time); // the player starts where the word is said
    onOpenAt(story.id, hit.chapter, hit.char, query.trim());
  };

  const card = (row) => {
    const { story, pos, hit } = row;
    const done = Math.min(100, Math.round((pos / Math.max(1, story.video.duration)) * 100));
    const transcribing = story.video.status !== "done";
    const about = [typeOf(story) === "youtube" ? "YouTube" : typeOf(story) === "audio" ? "קול" : "וידאו", new Date(story.createdAt || Date.now()).toLocaleDateString("he"), transcribing ? "התמלול עוד לא הושלם" : null, story.read ? "✓ סיימתי" : null].filter(Boolean).join(" · ");
    return (
      <div key={story.id} data-media-card className="lib-row" onClick={() => open(row)} style={{ background: "var(--paper-raised)", border: "1px solid var(--line)", borderRadius: 12, padding: 10, cursor: "pointer", display: "flex", flexDirection: gridView ? "column" : "row", gap: 10, minWidth: 0 }}>
        <Thumb story={story} color={color} width={gridView ? "100%" : 112} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div dir="auto" style={{ fontFamily: "'Lora', serif", fontWeight: 600, fontSize: 14, lineHeight: 1.3, overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", wordBreak: "break-word" }}>{story.storyTitle}</div>
          <div style={{ fontSize: 11.5, color: "#8a9089", marginTop: 3 }}>{about}</div>
          {hit && (
            <div dir="ltr" style={{ fontSize: 12, color: "#3E7C74", marginTop: 4, textAlign: "left" }}>
              <b>{formatTime(hit.time)}</b> …{hit.text}…
            </div>
          )}
          {done > 0 && (
            <div style={{ height: 3, background: "var(--line)", borderRadius: 3, marginTop: 6, direction: "ltr" }}>
              <div style={{ width: `${done}%`, height: "100%", background: color, borderRadius: 3 }} />
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 2, marginTop: 2 }} onClick={(e) => e.stopPropagation()}>
            <button type="button" style={iconButton} title={story.liked ? "ביטול אהבתי" : "אהבתי"} aria-label={story.liked ? "ביטול אהבתי" : "אהבתי"} onClick={() => onToggleLiked(story.id)}><Icon name="Heart" size={15} color={story.liked ? "#B4474F" : "#6b6b63"} /></button>
            <button type="button" style={iconButton} title="קיצור דרך למסך הבית" aria-label="קיצור דרך למסך הבית" onClick={() => onShortcut(story.id)}><Icon name="HomePlus" size={15} color="#6b6b63" /></button>
            <button type="button" style={iconButton} title="מחיקה" aria-label="מחיקה" onClick={() => onDelete(story.id)}><Icon name="Trash2" size={15} color="#6b6b63" /></button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div>
      <button type="button" onClick={onAdd} style={{ width: "100%", padding: "11px 0", borderRadius: 999, border: "none", background: "var(--ink)", color: "var(--paper)", fontWeight: 700, fontSize: 14, cursor: "pointer", marginBottom: 12, fontFamily: "inherit" }}>+ הוספת סרט, סרטון או קול</button>
      <div style={{ position: "relative", marginBottom: 12 }}>
        <input
          type="text"
          inputMode="search"
          enterKeyHint="search"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); if (!e.target.value) setQuery(""); }}
          onKeyDown={(e) => { if (e.key === "Enter") run(); }}
          placeholder="חיפוש לפי שם או מילה שנאמרה…"
          autoComplete="off"
          spellCheck={false}
          style={{ width: "100%", boxSizing: "border-box", border: "1.5px solid var(--line-strong)", background: "var(--paper-raised)", color: "var(--ink)", borderRadius: 999, padding: "11px 44px", fontSize: 15 }}
        />
        <button type="button" aria-label="חפש" title="חפש" onClick={run} style={{ ...iconButton, position: "absolute", top: "50%", insetInlineEnd: 8, transform: "translateY(-50%)" }}><Icon name="Search" size={16} color="#3E7C74" /></button>
        {draft && (
          <button type="button" aria-label="נקה חיפוש" onClick={() => { setDraft(""); setQuery(""); }} style={{ ...iconButton, position: "absolute", top: "50%", insetInlineStart: 6, transform: "translateY(-50%)", color: "#8a9089" }}>✕</button>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
        <span style={{ fontSize: 11.5, color: "#8a9089", fontWeight: 600 }}>מיון לפי:</span>
        <select value={sort} onChange={(e) => onPrefs({ sort: e.target.value })} style={{ border: "1.5px solid var(--line-strong)", background: "var(--paper-raised)", color: "var(--ink)", borderRadius: 999, padding: "4px 10px", fontSize: 11.5, fontWeight: 600, cursor: "pointer" }}>
          {SORTS.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
      </div>
      <Chips label="סוג" options={TYPES} value={type} color={color} onPick={(v) => onPrefs({ type: v })} />
      <Chips label="אורך" options={LENGTHS} value={length} color={color} onPick={(v) => onPrefs({ length: v })} />
      <Chips label="מצב" options={STATUSES} value={status} color={color} onPick={(v) => onPrefs({ status: v })} />
      {list.length > 0 && <div style={{ fontSize: 12.5, color: "#8a9089", fontWeight: 600, margin: "6px 0 8px" }}>{list.length === 1 ? "פריט אחד" : `${list.length.toLocaleString("he")} פריטים`}</div>}
      {list.length === 0 && (
        <div style={{ color: "#8a9089", fontSize: 14, padding: "30px 0", textAlign: "center" }}>
          {all.length === 0 ? "עדיין אין כאן סרטים. הוסיפו קובץ או קישור." : query.trim() ? "לא נמצא שם או משפט כזה." : "אין פריטים התואמים את הסינון שנבחר."}
        </div>
      )}
      <div style={gridView ? { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 } : { display: "flex", flexDirection: "column", gap: 8 }}>
        {list.slice(0, shown).map(card)}
      </div>
    </div>
  );
}
