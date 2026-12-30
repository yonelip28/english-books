// A home-screen shortcut to one book. A web app cannot pin an icon by itself. On Android the app hands the
// book to a tiny helper app (android-shortcut-helper/), installed once, which asks Android to pin it: one tap
// here, then Android's own "Add". Without the helper there is still the manual way: the book's own address
// ("?open=<id>") is opened in Chrome, given the book's name and picture, and added from Chrome's menu.
import React, { useEffect, useRef, useState } from "react";

const PARAM = "open";
export const HELPER_ID = "com.yonelip28.englishbooks.shortcuts";
export const HELPER_APK = "/shortcut-helper.apk";
const setUrl = (url) => { try { window.history.replaceState(window.history.state, "", url); } catch (e) { /* ignore */ } };

// What the address asks for (read once at start-up); the address is then left clean.
export function readOpenRequest() {
  try {
    const params = new URLSearchParams(window.location.search);
    const id = params.get(PARAM);
    if (!id) return null;
    const making = params.get("shortcut") === "1";
    const helperMissing = params.get("helper") === "missing";
    setUrl(making ? `${window.location.pathname}?${PARAM}=${encodeURIComponent(id)}` : window.location.pathname);
    return { id, making, helperMissing };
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
  if (/Android/i.test(navigator.userAgent)) return "android";
  return "desktop";
}

const isStandalone = () => !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);

export const chromeIntent = (id) =>
  `intent://${window.location.host}/?${PARAM}=${encodeURIComponent(id)}&shortcut=1#Intent;scheme=https;package=com.android.chrome;end`;

// true / false, or null when the browser cannot tell.
export async function helperInstalled() {
  try {
    if (!navigator.getInstalledRelatedApps) return null;
    const apps = await navigator.getInstalledRelatedApps();
    return apps.some((a) => a.id === HELPER_ID);
  } catch (e) { return null; }
}

// The book's cover (or the video's picture), made small enough to travel inside the link. Null when there is
// none, or the browser may not read it (another site's picture): the helper then draws the first letter.
export function shortcutPicture(story, timeout = 1500) {
  const src = story.frontCoverImage || (story.video && story.video.thumb);
  if (!src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (value) => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => resolve(null), timeout);
    const image = new Image();
    if (!/^(data|blob):/.test(src)) image.crossOrigin = "anonymous";
    image.onload = () => {
      try {
        const scale = Math.min(1, 192 / Math.max(image.width, image.height));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(image.width * scale));
        c.height = Math.max(1, Math.round(image.height * scale));
        c.getContext("2d").drawImage(image, 0, 0, c.width, c.height);
        done(c.toDataURL("image/jpeg", 0.85).split(",")[1] || null);
      } catch (e) { done(null); }
    };
    image.onerror = () => done(null);
    image.src = src;
  });
}

// The link that hands the book to the helper. Without the helper, Chrome goes to the fallback address instead.
export function pinIntent(story, color, picture) {
  const enc = encodeURIComponent;
  const title = Array.from(String(story.storyTitle || "Book")).slice(0, 60).join("");
  const query = `id=${enc(story.id)}&title=${enc(title)}${/^#[0-9a-f]{6}$/i.test(color || "") ? `&color=${enc(color)}` : ""}`;
  const fallback = `${window.location.origin}/?${PARAM}=${enc(story.id)}&helper=missing`;
  return `intent://pin?${query}#Intent;scheme=englishbooks-shortcut;package=${HELPER_ID};${picture ? `S.icon=${enc(picture)};` : ""}S.browser_fallback_url=${enc(fallback)};end`;
}

const step = (n, children) => (
  <div style={{ display: "flex", gap: 10, alignItems: "flex-start", marginBottom: 10, fontSize: 14.5, lineHeight: 1.6 }}>
    <span style={{ flexShrink: 0, width: 24, height: 24, borderRadius: "50%", background: "#3E7C74", color: "#fff", fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>{n}</span>
    <span>{children}</span>
  </div>
);
const button = (primary) => ({ width: "100%", padding: "11px 0", borderRadius: 10, fontFamily: "'Assistant', sans-serif", fontWeight: 700, fontSize: 14, cursor: "pointer", border: primary ? "none" : "1.5px solid var(--line-strong)", background: primary ? "var(--ink)" : "transparent", color: primary ? "var(--paper)" : "var(--ink)", marginTop: 8 });

const note = { fontSize: 14, lineHeight: 1.7, marginBottom: 6 };
const small = { fontSize: 12.5, color: "#8a938c", lineHeight: 1.6, marginTop: 8 };

// start: "manual" (opened in Chrome to add from the menu), "install" (came back without the helper), or
// nothing - the normal case, where the shortcut is requested right away.
export function ShortcutDialog({ story, color, start, onClose, useBackLayer }) {
  useBackLayer(onClose);
  const where = shortcutEnvironment();
  const android = where === "android";
  const inApp = isStandalone();
  const [phase, setPhase] = useState(android ? start || "checking" : "manual");
  const [installed, setInstalled] = useState(null);
  const [copied, setCopied] = useState(false);
  const picture = useRef(null);
  const link = `${window.location.origin}/?${PARAM}=${encodeURIComponent(story.id)}&shortcut=1`;
  const manualHere = where === "desktop" || (android && !inApp); // the open page itself is what gets added

  const launch = () => { setPhase("launched"); window.location.href = pinIntent(story, color, picture.current); };

  useEffect(() => {
    if (!android) return undefined;
    let alive = true;
    Promise.all([helperInstalled(), shortcutPicture(story)]).then(([has, image]) => {
      if (!alive) return;
      picture.current = image;
      setInstalled(has);
      setPhase((now) => {
        if (now !== "checking") return now;
        if (has === false) return "install";
        window.location.href = pinIntent(story, color, image);
        return "launched";
      });
    });
    return () => { alive = false; };
  }, [story.id]);

  // Back from installing the helper: notice it.
  useEffect(() => {
    if (!android) return undefined;
    const look = () => { if (document.visibilityState === "visible") helperInstalled().then(setInstalled); };
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);

  useEffect(() => {
    if (phase !== "manual" || !manualHere) return undefined;
    setUrl(`${window.location.pathname}?${PARAM}=${encodeURIComponent(story.id)}`);
    applyShortcutPage(story, { color });
    return () => { restorePage(); setUrl(window.location.pathname); };
  }, [story.id, phase]);

  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied(true); } catch (e) { setCopied(false); }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(35,52,46,0.45)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 320 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} dir="rtl" role="dialog" aria-label="קיצור דרך למסך הבית" style={{ background: "var(--paper)", borderRadius: "18px 18px 0 0", padding: "20px 22px calc(22px + env(safe-area-inset-bottom, 0px))", width: "100%", maxWidth: 460, maxHeight: "85vh", overflowY: "auto" }}>
        <div style={{ fontFamily: "'Frank Ruhl Libre', serif", fontSize: 19, fontWeight: 700, marginBottom: 4 }}>קיצור דרך למסך הבית</div>
        <div dir="ltr" style={{ fontSize: 14, color: "#5c665f", marginBottom: 14, textAlign: "right" }}>{story.storyTitle}</div>

        {phase === "checking" && <div style={note}>מכין את הקיצור…</div>}

        {phase === "launched" && (
          <>
            <div style={note}>בחלון שנפתח לחצו <b>"הוספה"</b> — והקיצור יופיע במסך הבית.</div>
            <button type="button" style={button(false)} onClick={launch}>לא נפתח חלון? ניסיון נוסף</button>
            {installed !== true && <button type="button" style={button(false)} onClick={() => setPhase("install")}>התקנת אפליקציית העזר (פעם אחת)</button>}
            <div style={small}>לא רואים את הקיצור? בחלק מהטלפונים (למשל Xiaomi) צריך לאשר לאפליקציית העזר "קיצורי דרך במסך הבית" בהגדרות.</div>
          </>
        )}

        {phase === "install" && (
          <>
            <div style={note}>כדי שקיצורים ייווצרו בלחיצה אחת, מתקינים <b>פעם אחת</b> אפליקציית עזר זעירה.</div>
            {step(1, <>הורידו את הקובץ.</>)}
            {step(2, <>פתחו אותו ואשרו <b>"התקנה"</b> (אם אנדרואיד שואל, אשרו התקנה ממקור זה).</>)}
            {step(3, <>חזרו לכאן ולחצו <b>"צרו את הקיצור"</b>.</>)}
            {installed !== true && <a href={HELPER_APK} download="shortcut-helper.apk" style={{ ...button(true), display: "block", textAlign: "center", textDecoration: "none", boxSizing: "border-box" }}>הורדת אפליקציית העזר</a>}
            <button type="button" style={button(installed === true)} onClick={launch}>{installed === true ? "הותקנה ✓ צרו את הקיצור" : "התקנתי — צרו את הקיצור"}</button>
            <button type="button" style={{ ...button(false), border: "none", fontWeight: 600, textDecoration: "underline" }} onClick={() => setPhase("manual")}>בלי להתקין: הוספה ידנית דרך Chrome</button>
          </>
        )}

        {phase === "manual" && manualHere && (
          <>
            {step(1, <>לחצו על <b>⋮</b> (שלוש הנקודות של Chrome).</>)}
            {where === "desktop"
              ? step(2, <>בחרו <b>"העברה, שמירה ושיתוף"</b> ואז <b>"יצירת קיצור דרך"</b>.</>)
              : step(2, <>בחרו <b>"הוספה למסך הבית"</b>.</>)}
            {where === "android" && step(3, <>אם מוצעות שתי אפשרויות, בחרו <b>"יצירת קיצור דרך"</b> ואשרו.</>)}
            <div style={small}>הקיצור ייפתח ישר בספר הזה, במקום שבו הפסקתם.</div>
          </>
        )}
        {phase === "manual" && android && inApp && (
          <>
            <div style={note}>את הקיצור יוצרים מתוך Chrome. הכפתור יפתח שם את הספר, עם הוראות קצרות.</div>
            <button type="button" style={button(true)} onClick={() => { window.location.href = chromeIntent(story.id); }}>פתיחה ב-Chrome ליצירת הקיצור</button>
            <button type="button" style={button(false)} onClick={copy}>{copied ? "הקישור הועתק ✓" : "לא נפתח? העתקת הקישור והדבקה ב-Chrome"}</button>
          </>
        )}
        {(where === "ios" || where === "native") && (
          <div style={note}>במכשיר הזה אי אפשר ליצור קיצור לספר בודד. הספר זמין תמיד בספרייה ובכפתור "הטקסט האחרון" במסך הבית.</div>
        )}
        <button type="button" style={button(false)} onClick={onClose}>סגירה</button>
      </div>
    </div>
  );
}
