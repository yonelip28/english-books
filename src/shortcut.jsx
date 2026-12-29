// A home-screen shortcut to one book. A web app cannot pin an icon by itself: Chrome does it from its own
// menu, for the page that is open. So the app opens the book's own address ("?open=<id>") in Chrome, gives
// that page the book's name and picture, and tells the reader the two taps. The same Chrome profile holds
// the installed app's data, so the shortcut finds the book (and the reading position) there.
import React, { useEffect, useState } from "react";

const PARAM = "open";
const setUrl = (url) => { try { window.history.replaceState(window.history.state, "", url); } catch (e) { /* ignore */ } };

// What the address asks for (read once at start-up); the address is then left clean.
export function readOpenRequest() {
  try {
    const params = new URLSearchParams(window.location.search);
    const id = params.get(PARAM);
    if (!id) return null;
    const making = params.get("shortcut") === "1";
    setUrl(making ? `${window.location.pathname}?${PARAM}=${encodeURIComponent(id)}` : window.location.pathname);
    return { id, making };
  } catch (e) { return null; }
}

function iconFor(story, color, image) {
  const size = 512;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  g.fillStyle = color || "#23342E";
  g.fillRect(0, 0, size, size);
  if (image) {
    const scale = Math.max(size / image.width, size / image.height);
    g.drawImage(image, (size - image.width * scale) / 2, (size - image.height * scale) / 2, image.width * scale, image.height * scale);
  } else {
    g.fillStyle = "rgba(255,255,255,0.16)";
    g.fillRect(40, 0, 16, size);
    g.fillStyle = "#fff";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = "700 62px Georgia, serif";
    const lines = [];
    String(story.storyTitle || "Book").split(/\s+/).forEach((w) => {
      const last = lines[lines.length - 1];
      if (last && g.measureText(`${last} ${w}`).width < 380) lines[lines.length - 1] = `${last} ${w}`;
      else lines.push(w);
    });
    lines.slice(0, 4).forEach((l, i, all) => g.fillText(l, 266, size / 2 + (i - (all.length - 1) / 2) * 76, 400));
  }
  return c.toDataURL("image/png");
}

let original = null;
// Gives the open page the book's name and picture, which is what Chrome puts on the shortcut.
export function applyShortcutPage(story, category) {
  if (!original) {
    original = {
      title: document.title,
      links: [...document.querySelectorAll('link[rel="manifest"], link[rel="icon"], link[rel="apple-touch-icon"]')],
    };
  }
  original.links.forEach((l) => l.remove()); // without the manifest Chrome offers a shortcut to THIS page
  document.title = story.storyTitle || original.title;
  const put = (href) => {
    document.querySelectorAll("link[data-shortcut]").forEach((l) => l.remove());
    ["icon", "apple-touch-icon"].forEach((rel) => {
      const l = document.createElement("link");
      l.rel = rel;
      l.href = href;
      l.setAttribute("data-shortcut", "");
      document.head.appendChild(l);
    });
  };
  const color = category && category.color;
  put(iconFor(story, color));
  if (story.frontCoverImage) {
    const image = new Image();
    image.onload = () => { try { if (original) put(iconFor(story, color, image)); } catch (e) { /* keep the drawn icon */ } };
    image.src = story.frontCoverImage;
  }
}

function restorePage() {
  if (!original) return;
  document.querySelectorAll("link[data-shortcut]").forEach((l) => l.remove());
  original.links.forEach((l) => document.head.appendChild(l));
  document.title = original.title;
  original = null;
}

export function shortcutEnvironment() {
  if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) return "native";
  if (/iPad|iPhone|iPod/.test(navigator.userAgent)) return "ios";
  if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return "app";
  return "browser";
}

export const chromeIntent = (id) =>
  `intent://${window.location.host}/?${PARAM}=${encodeURIComponent(id)}&shortcut=1#Intent;scheme=https;package=com.android.chrome;end`;

const step = (n, children) => (
  <div style={{ display: "flex", gap: 10, alignItems: "flex-start", marginBottom: 10, fontSize: 14.5, lineHeight: 1.6 }}>
    <span style={{ flexShrink: 0, width: 24, height: 24, borderRadius: "50%", background: "#3E7C74", color: "#fff", fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>{n}</span>
    <span>{children}</span>
  </div>
);
const button = (primary) => ({ width: "100%", padding: "11px 0", borderRadius: 10, fontFamily: "'Assistant', sans-serif", fontWeight: 700, fontSize: 14, cursor: "pointer", border: primary ? "none" : "1.5px solid var(--line-strong)", background: primary ? "var(--ink)" : "transparent", color: primary ? "var(--paper)" : "var(--ink)", marginTop: 8 });

export function ShortcutDialog({ story, color, onClose, useBackLayer }) {
  useBackLayer(onClose);
  const where = shortcutEnvironment();
  const [copied, setCopied] = useState(false);
  const link = `${window.location.origin}/?${PARAM}=${encodeURIComponent(story.id)}&shortcut=1`;

  useEffect(() => {
    if (where !== "browser") return undefined;
    setUrl(`${window.location.pathname}?${PARAM}=${encodeURIComponent(story.id)}`);
    applyShortcutPage(story, { color });
    return () => { restorePage(); setUrl(window.location.pathname); };
  }, [story.id]);

  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied(true); } catch (e) { setCopied(false); }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(35,52,46,0.45)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 320 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} dir="rtl" style={{ background: "var(--paper)", borderRadius: "18px 18px 0 0", padding: "20px 22px calc(22px + env(safe-area-inset-bottom, 0px))", width: "100%", maxWidth: 460, maxHeight: "85vh", overflowY: "auto" }}>
        <div style={{ fontFamily: "'Frank Ruhl Libre', serif", fontSize: 19, fontWeight: 700, marginBottom: 4 }}>קיצור דרך למסך הבית</div>
        <div dir="ltr" style={{ fontSize: 14, color: "#5c665f", marginBottom: 14, textAlign: "right" }}>{story.storyTitle}</div>
        {where === "browser" && (
          <>
            {step(1, <>לחצו על <b>⋮</b> (שלוש הנקודות של Chrome).</>)}
            {step(2, <>בחרו <b>"הוספה למסך הבית"</b>.</>)}
            {step(3, <>אם מוצעות שתי אפשרויות, בחרו <b>"יצירת קיצור דרך"</b> ואשרו.</>)}
            <div style={{ fontSize: 12.5, color: "#8a938c", lineHeight: 1.6 }}>הקיצור ייפתח ישר בספר הזה, במקום שבו הפסקתם.</div>
          </>
        )}
        {where === "app" && (
          <>
            <div style={{ fontSize: 14, lineHeight: 1.7, marginBottom: 6 }}>את הקיצור יוצרים מתוך Chrome. הכפתור יפתח שם את הספר, עם הוראות קצרות.</div>
            <button type="button" style={button(true)} onClick={() => { window.location.href = chromeIntent(story.id); }}>פתיחה ב-Chrome ליצירת הקיצור</button>
            <button type="button" style={button(false)} onClick={copy}>{copied ? "הקישור הועתק ✓" : "לא נפתח? העתקת הקישור והדבקה ב-Chrome"}</button>
          </>
        )}
        {(where === "ios" || where === "native") && (
          <div style={{ fontSize: 14, lineHeight: 1.7 }}>במכשיר הזה אי אפשר ליצור קיצור לספר בודד. הספר זמין תמיד בספרייה ובכפתור "הטקסט האחרון" במסך הבית.</div>
        )}
        <button type="button" style={button(false)} onClick={onClose}>סגירה</button>
      </div>
    </div>
  );
}
