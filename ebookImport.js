// ebookImport.js — reads an e-book file (EPUB, MOBI, AZW, AZW3 / KF8, KFX, TXT) into plain data:
//   { format, title, author, language, cover: { bytes, mime } | null, chapters: [{ title, content }] }
// `content` is the chapter's text, paragraphs separated by a blank line (the same shape the web-article import produces).
// A chapter that holds pictures also has `images: [{ offset, bytes, mime }]`: `offset` is the character position inside
// `content` where the picture sits (the same convention as chapter.pdfImages), `bytes` are the picture's ORIGINAL bytes —
// nothing is re-encoded here.
//
// Pure module, no DOM: the only thing it needs from the page is `pako` (globalThis.pako.inflateRaw / .inflate) to open
// zip entries. Checked against synthetic EPUB / MOBI / AZW3 / KFX files (no real KFX sample was available).
//
//   EPUB          full support (zip + OPF + NCX / nav table of contents).
//   MOBI/AZW/AZW3 PalmDOC-compressed books (no DRM). A hybrid .azw3 is read through its MOBI part.
//   TXT           plain text (UTF-8 / UTF-16 / Windows-1252): paragraphs by blank lines, chapters by CHAPTER / PART headings,
//                 Project Gutenberg license header and footer removed, title and author taken from its header.
//   KFX           best effort: the text (and the pictures) are picked out of the container without Amazon's full format knowledge.
//   DRM           protected files (most books bought from a store) are detected and refused with a clear message.

const T8 = new TextDecoder("utf-8");

export class EbookError extends Error {}

function drmError() {
  return new EbookError("הקובץ מוגן בהגנת העתקה (DRM) ולכן אי אפשר לקרוא אותו. אפשר להעלות רק קבצים ללא DRM (למשל ספרים חופשיים או כאלה שהסרתם מהם את ההגנה בעצמכם).");
}

// ---------------------------------------------------------------------------------------------------------------------
// bytes helpers
// ---------------------------------------------------------------------------------------------------------------------
function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function ascii(b, o, n) { let s = ""; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; }

function inflateRaw(data) {
  const p = globalThis.pako;
  if (!p || !p.inflateRaw) throw new EbookError("רכיב הפענוח של קבצי ZIP לא נטען. רעננו את הדף ונסו שוב.");
  return p.inflateRaw(data);
}

// ---------------------------------------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------------------------------------
export function readZip(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  }
  if (e < 0) throw new EbookError("הקובץ לא נראה כמו ספר אלקטרוני תקין (ארכיב ZIP פגום).");
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const map = new Map();
  for (let k = 0; k < n; k++) {
    if (p + 46 > b.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true);
    const el = dv.getUint16(p + 30, true);
    const cl = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = T8.decode(b.subarray(p + 46, p + 46 + nl));
    map.set(name, { method, csize, lho });
    p += 46 + nl + el + cl;
  }
  const lower = new Map();
  map.forEach((v, k) => lower.set(k.toLowerCase(), k));
  const find = (name) => (map.has(name) ? name : lower.get(String(name).toLowerCase()) || null);
  return {
    names: [...map.keys()],
    has: (name) => !!find(name),
    get(name) {
      const real = find(name);
      if (!real) return null;
      const en = map.get(real);
      const lnl = dv.getUint16(en.lho + 26, true);
      const lel = dv.getUint16(en.lho + 28, true);
      const s = en.lho + 30 + lnl + lel;
      const data = b.subarray(s, s + en.csize);
      if (en.method === 0) return data;
      if (en.method === 8) return inflateRaw(data);
      throw new EbookError("הקובץ משתמש בשיטת דחיסה שלא נתמכת.");
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// text helpers
// ---------------------------------------------------------------------------------------------------------------------
const ENT = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·", deg: "°", times: "×", laquo: "«", raquo: "»",
  eacute: "é", egrave: "è", ecirc: "ê", euml: "ë", aacute: "á", agrave: "à", acirc: "â", auml: "ä", aring: "å", atilde: "ã",
  iacute: "í", igrave: "ì", icirc: "î", iuml: "ï", oacute: "ó", ograve: "ò", ocirc: "ô", ouml: "ö", otilde: "õ", oslash: "ø",
  uacute: "ú", ugrave: "ù", ucirc: "û", uuml: "ü", ccedil: "ç", ntilde: "ñ", szlig: "ß", yacute: "ý", aelig: "æ", oelig: "œ",
  Eacute: "É", Egrave: "È", Agrave: "À", Aacute: "Á", Ccedil: "Ç", Ntilde: "Ñ", Ouml: "Ö", Uuml: "Ü", Auml: "Ä", AElig: "Æ",
  frac12: "½", frac14: "¼", frac34: "¾", sect: "§", para: "¶", dagger: "†", euro: "€", pound: "£", cent: "¢", shy: "",
  zwnj: "", zwj: "", thinsp: " ", ensp: " ", emsp: " ",
};
export function decodeEntities(s) {
  if (s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, g) => {
    if (g[0] === "#") {
      const code = g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      if (!code || code > 0x10ffff) return "";
      try { return String.fromCodePoint(code); } catch (e) { return ""; }
    }
    return Object.prototype.hasOwnProperty.call(ENT, g) ? ENT[g] : m;
  });
}
function stripTags(s) { return decodeEntities(String(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim(); }
function wordCount(s) { return String(s).split(/\s+/).filter(Boolean).length; }
function attrsOf(str) {
  const o = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>\/][^\s"'>]*))/g;
  let m;
  while ((m = re.exec(str))) o[m[1].toLowerCase()] = decodeEntities(m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]);
  return o;
}
function dirOf(path) { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i + 1); }
function resolvePath(baseFile, href) {
  let h = String(href || "").split("#")[0].split("?")[0];
  try { h = decodeURIComponent(h); } catch (e) { /* keep */ }
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return "";
  const parts = (h.startsWith("/") ? h.slice(1) : dirOf(baseFile) + h).split("/");
  const out = [];
  for (const p of parts) {
    if (p === "." || p === "") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}
const MIN_IMAGE_BYTES = 100; // anything smaller is a 1x1 spacer, not a picture
function mimeFromName(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ""));
  const e = m ? m[1].toLowerCase() : "";
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif" })[e] || "";
}
function dataUriImage(uri) {
  const m = /^data:(image\/[a-z0-9.+-]+)(;base64)?,([\s\S]*)$/i.exec(String(uri || ""));
  if (!m) return null;
  try {
    let bytes;
    if (m[2]) {
      const bin = atob(m[3].replace(/\s+/g, ""));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
    return bytes.length ? { bytes, mime: sniffImageMime(bytes) || m[1].toLowerCase() } : null;
  } catch (e) { return null; }
}
function sniffImageMime(b) {
  if (!b || b.length < 4) return "";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return "image/webp";
  return "";
}

// ---------------------------------------------------------------------------------------------------------------------
// HTML -> blocks  [{ t: text, h: heading level (0 = body text) }]
// ---------------------------------------------------------------------------------------------------------------------
const BLOCK_TAGS = new Set([
  "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "tr", "section", "article", "pre", "hr", "table", "ul", "ol",
  "dd", "dt", "dl", "figure", "figcaption", "body", "header", "footer", "aside", "center", "caption", "address", "html", "nav", "main",
]);
// `resolveImg(attrs)` (optional) turns an <img>'s attributes into { bytes, mime } or null; a resolved picture becomes a block
// { t: "", h: 0, img: { bytes, mime } } at its place in the reading order.
export function htmlToBlocks(html, resolveImg) {
  let src = String(html || "");
  src = src
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<head[\s>][\s\S]*?<\/head>/gi, " ")
    // a picture wrapped in an <svg> (typical for an EPUB cover or a full-page plate) -> a plain <img>
    .replace(/<svg[\s>][\s\S]*?<\/svg>/gi, (m) => {
      const im = /<image\b([^>]*)>/i.exec(m);
      const a = im ? attrsOf(im[1]) : null;
      const h = a ? a["xlink:href"] || a.href : "";
      return h ? `<img src="${h.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">` : " ";
    })
    .replace(/<(script|style|noscript)[\s>][\s\S]*?<\/\1>/gi, " ")
    .replace(/<![^>]*>|<\?[^>]*\?>/g, " ");
  const blocks = [];
  let buf = "";
  let hl = 0;
  let sup = 0;
  let pre = 0;
  const pending = []; // pictures met in the middle of a paragraph: they go right after it
  const flush = () => {
    let t = buf;
    buf = "";
    if (!pre) t = t.replace(/[ \t\r\n\f ]+/g, " ");
    t = t.replace(/ ?\u0001 ?/g, "\n").replace(/^[\s ]+|[\s ]+$/g, "");
    if (t) blocks.push({ t, h: hl });
    while (pending.length) blocks.push(pending.shift());
  };
  const re = /<(\/?)([a-zA-Z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+|<)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[4] !== undefined) {
      const text = decodeEntities(m[4]);
      if (sup && /^\s*[[(]?\d{1,3}[\])]?\s*$/.test(text)) continue; // footnote markers glued to words
      buf += text;
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase().replace(/^.*:/, "");
    if (tag === "br") { buf += "\u0001"; continue; }
    if (tag === "img") {
      if (!closing && resolveImg) {
        let r = null;
        try { r = resolveImg(attrsOf(m[3] || "")); } catch (e) { r = null; }
        if (r && r.bytes && r.bytes.length >= MIN_IMAGE_BYTES) {
          const blk = { t: "", h: 0, img: r };
          if (buf.replace(/[\s\u0001•]/g, "")) pending.push(blk);
          else blocks.push(blk);
        }
      }
      continue;
    }
    if (tag === "sup" || tag === "sub") { sup += closing ? -1 : 1; if (sup < 0) sup = 0; continue; }
    if (tag === "pre") { flush(); pre += closing ? -1 : 1; if (pre < 0) pre = 0; continue; }
    if (!BLOCK_TAGS.has(tag)) continue;
    flush();
    const lv = /^h([1-6])$/.test(tag) ? Number(tag[1]) : 0;
    if (lv) hl = closing ? 0 : lv;
    if (tag === "li" && !closing) buf = "• ";
  }
  flush();
  return blocks.filter((b) => b.img || b.t !== "•");
}

const CH_RE = /^(chapter|part|book|prologue|epilogue|introduction|preface|foreword|afterword|act|canto|section|stave)\b[^\n]{0,60}$/i;
const NUMBER_ONLY_RE = /^(chapter|part|book)?\s*([0-9]{1,4}|[ivxlcdm]{1,8}|[a-z]+(-[a-z]+)?)\.?$/i;
const FRONT_BACK_RE = /^(cover|title ?page|half ?title|copyright|contents|table of contents|toc|also by|other books|about the author|acknowledg|dedication|colophon|imprint|praise for|books by|newsletter|about the publisher|permissions|credits|a note on)/i;

function promoteHeadings(blocks) {
  return blocks.map((b) => {
    if (!b.h && b.t.length <= 70 && !/[.!?]["”’']?$/.test(b.t) && CH_RE.test(b.t)) return { t: b.t, h: 2 };
    return b;
  });
}
function blocksWords(blocks) { let n = 0; for (const b of blocks) n += wordCount(b.t); return n; }

// docs: [{ blocks, tocTitle }]  ->  [{ title, content }]
export function buildChapters(docs) {
  // 1) one document that holds several chapters (typical for MOBI): cut it at its top-level headings
  const units = [];
  for (const d of docs) {
    const blocks = promoteHeadings(d.blocks);
    let minLevel = 9;
    blocks.forEach((b) => { if (b.h && b.h <= 3 && b.h < minLevel) minLevel = b.h; });
    const cuts = [];
    blocks.forEach((b, i) => { if (b.h === minLevel) cuts.push(i); });
    if (cuts.length >= 2 && blocksWords(blocks) > 1200) {
      if (cuts[0] > 0) units.push({ blocks: blocks.slice(0, cuts[0]), tocTitle: d.tocTitle || "" });
      cuts.forEach((c, k) => units.push({ blocks: blocks.slice(c, k + 1 < cuts.length ? cuts[k + 1] : blocks.length), tocTitle: "" }));
    } else units.push({ blocks, tocTitle: d.tocTitle || "" });
  }
  // 2) group units into chapters
  const chapters = [];
  let cur = null;
  for (const u of units) {
    if (!u.blocks.length) continue;
    let li = 0;
    while (li < u.blocks.length && u.blocks[li].img) li++; // an opening picture does not hide the heading after it
    const first = u.blocks[li] || u.blocks[0];
    const headingTitle = !first.img && first.h ? first.t : "";
    const title = u.tocTitle || headingTitle;
    const words = blocksWords(u.blocks);
    if (title) {
      cur = { title, blocks: u.blocks.slice(), fromHeading: !!headingTitle };
      chapters.push(cur);
    } else if (cur && blocksWords(cur.blocks) < 7000) {
      cur.blocks.push(...u.blocks);
    } else if (words >= 30) {
      cur = { title: "", blocks: u.blocks.slice(), fromHeading: false };
      chapters.push(cur);
    }
  }
  // 3) tidy each chapter: heading out of the body, "CHAPTER 1" + title heading merged, front / back matter dropped
  const tidy = [];
  for (const c of chapters) {
    let blocks = c.blocks;
    let title = c.title;
    const lead = [];
    while (blocks.length && blocks[0].img) lead.push(blocks[0]), (blocks = blocks.slice(1));
    if (blocks[0] && blocks[0].h) {
      const first = blocks[0];
      if (blocks[1] && blocks[1].h && NUMBER_ONLY_RE.test(first.t) && blocks[1].t.length <= 90) {
        title = `${first.t} — ${blocks[1].t}`.replace(/\s+/g, " ");
        blocks = blocks.slice(2);
      } else {
        if (!c.fromHeading && first.t.toLowerCase() !== title.toLowerCase() && first.t.length > 90) { /* keep the long first block */ }
        else blocks = blocks.slice(1);
        if (c.fromHeading) title = first.t;
      }
    }
    if (lead.length) blocks = lead.concat(blocks);
    const words = blocksWords(blocks);
    if (FRONT_BACK_RE.test(title.trim()) && words < 500) continue;
    if (!blocks.length) continue;
    tidy.push({ title: title.replace(/\s+/g, " ").trim(), blocks, words });
  }
  // 4) a title-only stub (a "Part One" page) rides along with the chapter that follows it
  const merged = [];
  for (let i = 0; i < tidy.length; i++) {
    const c = tidy[i];
    if (c.words < 40 && i + 1 < tidy.length) {
      if (!merged.length && !CH_RE.test(c.title)) continue; // a title page / cover page before the first chapter
      const nx = tidy[i + 1];
      const stubText = c.blocks.filter((b) => !b.img).map((b) => b.t).join(" ");
      const stubImgs = c.blocks.filter((b) => b.img);
      const head = c.title ? `${c.title}${stubText ? " — " + stubText : ""}` : stubText;
      nx.blocks = [...(head ? [{ t: head, h: 0 }] : []), ...stubImgs, ...nx.blocks];
      nx.words = blocksWords(nx.blocks);
      continue;
    }
    // trailing pictures with no text of their own (plates at the end of the book) stay with the chapter before them
    if (c.words === 0 && merged.length && c.blocks.every((b) => b.img)) { merged[merged.length - 1].blocks.push(...c.blocks); continue; }
    merged.push(c);
  }
  // 5) very long chapters are cut at paragraph boundaries
  const out = [];
  for (const c of merged) {
    if (c.words <= 9000) { out.push(c); continue; }
    const target = Math.ceil(c.words / Math.ceil(c.words / 4500));
    let part = [];
    let pw = 0;
    let k = 1;
    const base = c.title || "";
    const push = () => {
      if (!part.length) return;
      out.push({ title: `${base ? base + " · " : ""}חלק ${k++}`, blocks: part, words: pw });
      part = [];
      pw = 0;
    };
    for (const b of c.blocks) {
      part.push(b);
      pw += wordCount(b.t);
      if (pw >= target) push();
    }
    push();
  }
  return out.map((c, i) => {
    let content = "";
    const images = [];
    for (const b of c.blocks) {
      if (b.img) { images.push({ offset: content.length, bytes: b.img.bytes, mime: b.img.mime }); continue; }
      content += (content ? "\n\n" : "") + b.t;
    }
    const ch = { title: c.title || `פרק ${i + 1}`, content };
    if (images.length) ch.images = images;
    return ch;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------------------------------------------------
function parseEpub(zip) {
  const dec = (name) => { const b = zip.get(name); return b ? T8.decode(b) : ""; };
  // protected content?
  const encXml = dec("META-INF/encryption.xml");
  if (encXml) {
    const algs = [...encXml.matchAll(/Algorithm\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
    if (algs.some((a) => !/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/i.test(a))) throw drmError();
  }
  if (zip.has("META-INF/rights.xml")) throw drmError();
  const container = dec("META-INF/container.xml");
  const rm = /<rootfile\b[^>]*full-path\s*=\s*["']([^"']+)["']/i.exec(container);
  const opfPath = rm ? decodeEntities(rm[1]) : zip.names.find((n) => /\.opf$/i.test(n));
  if (!opfPath || !zip.has(opfPath)) throw new EbookError("לא נמצא תיאור הספר (קובץ OPF) בתוך ה-EPUB.");
  const opf = dec(opfPath);
  const manifest = {};
  const byPath = {};
  for (const m of opf.matchAll(/<item\b([^>]*?)\/?>/gi)) {
    const a = attrsOf(m[1]);
    if (!a.id) continue;
    const path = resolvePath(opfPath, a.href);
    manifest[a.id] = { path, type: (a["media-type"] || "").toLowerCase(), props: a.properties || "" };
    byPath[path] = manifest[a.id];
  }
  const spine = [];
  for (const m of opf.matchAll(/<itemref\b([^>]*?)\/?>/gi)) {
    const a = attrsOf(m[1]);
    const it = manifest[a.idref];
    if (it && it.path) spine.push(it.path);
  }
  const meta = (tag) => {
    const m = new RegExp(`<(?:dc:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:dc:)?${tag}>`, "i").exec(opf);
    return m ? stripTags(m[1]) : "";
  };
  const title = meta("title");
  const author = [...opf.matchAll(/<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi)].map((m) => stripTags(m[1])).filter(Boolean).slice(0, 3).join(", ");
  const language = meta("language");
  // cover
  let cover = null;
  try {
    let cid = "";
    const cm = /<meta\b[^>]*name\s*=\s*["']cover["'][^>]*>/i.exec(opf);
    if (cm) cid = (attrsOf(cm[0]).content || "");
    let item = manifest[cid];
    if (!item || !/^image\//.test(item.type)) item = Object.values(manifest).find((x) => /cover-image/.test(x.props));
    if (!item || !/^image\//.test(item.type)) item = Object.values(manifest).find((x) => /^image\//.test(x.type) && /cover/i.test(x.path));
    if (item) {
      const bytes = zip.get(item.path);
      const mime = sniffImageMime(bytes) || item.type;
      if (bytes && mime) cover = { bytes, mime };
    }
  } catch (e) { cover = null; }
  // table of contents -> titles per file
  const tocTitles = {};
  const addToc = (tocPath, href, label) => {
    const p = resolvePath(tocPath, href);
    const t = (label || "").replace(/\s+/g, " ").trim();
    if (p && t && !tocTitles[p]) tocTitles[p] = t;
  };
  try {
    const ncxItem = Object.values(manifest).find((x) => /dtbncx|x-dtbncx/.test(x.type)) || Object.values(manifest).find((x) => /\.ncx$/i.test(x.path));
    if (ncxItem && zip.has(ncxItem.path)) {
      const ncx = dec(ncxItem.path);
      for (const m of ncx.matchAll(/<navLabel[^>]*>\s*<text[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*["']([^"']+)["']/gi)) addToc(ncxItem.path, m[2], stripTags(m[1]));
    }
    const navItem = Object.values(manifest).find((x) => /\bnav\b/.test(x.props));
    if (navItem && zip.has(navItem.path)) {
      const nav = dec(navItem.path);
      const nm = /<nav\b[^>]*(?:epub:)?type\s*=\s*["'][^"']*toc[^"']*["'][\s\S]*?<\/nav>/i.exec(nav);
      if (nm) for (const m of nm[0].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) addToc(navItem.path, attrsOf(m[1]).href, stripTags(m[2]));
    }
  } catch (e) { /* headings are used instead */ }
  // pictures: looked up in the zip by the path the page points at (each one is opened once)
  const imgCache = new Map();
  const loadImg = (path) => {
    if (imgCache.has(path)) return imgCache.get(path);
    let r = null;
    try {
      const bytes = zip.get(path);
      if (bytes && bytes.length) {
        const it = byPath[path];
        const mime = sniffImageMime(bytes) || (it && /^image\//.test(it.type) ? it.type : "") || mimeFromName(path);
        if (mime) r = { bytes, mime };
      }
    } catch (e) { r = null; }
    imgCache.set(path, r);
    return r;
  };
  const resolverFor = (docPath) => (a) => {
    const s = a.src || a["xlink:href"] || a.href || "";
    if (!s) return null;
    if (/^data:image\//i.test(s)) return dataUriImage(s);
    const p = resolvePath(docPath, s);
    return p ? loadImg(p) : null;
  };
  const docs = [];
  for (const path of spine) {
    const it = byPath[path];
    if (!it || !/x?html|xml/.test(it.type)) continue;
    const bytes = zip.get(path);
    if (!bytes) continue;
    docs.push({ blocks: htmlToBlocks(T8.decode(bytes), resolverFor(path)), tocTitle: tocTitles[path] || "" });
  }
  return { title, author, language, cover, docs };
}

// ---------------------------------------------------------------------------------------------------------------------
// MOBI / AZW / AZW3
// ---------------------------------------------------------------------------------------------------------------------
function palmDocDecompress(inp) {
  const out = [];
  let i = 0;
  const n = inp.length;
  while (i < n) {
    const c = inp[i++];
    if (c === 0 || (c >= 9 && c <= 0x7f)) out.push(c);
    else if (c >= 1 && c <= 8) { for (let k = 0; k < c && i < n; k++) out.push(inp[i++]); }
    else if (c >= 0xc0) { out.push(0x20, c ^ 0x80); }
    else {
      if (i >= n) break;
      const pair = (c << 8) | inp[i++];
      const dist = (pair >> 3) & 0x7ff;
      const len = (pair & 7) + 3;
      if (!dist || dist > out.length) continue;
      for (let k = 0; k < len; k++) out.push(out[out.length - dist]);
    }
  }
  return Uint8Array.from(out);
}
function trailingSize(rec, flags) {
  const entry = (size) => {
    let bitpos = 0;
    let result = 0;
    if (size <= 0) return 0;
    for (;;) {
      const v = rec[size - 1];
      result |= (v & 0x7f) << bitpos;
      bitpos += 7;
      size -= 1;
      if ((v & 0x80) !== 0 || bitpos >= 28 || size === 0) return result;
    }
  };
  let num = 0;
  let test = flags >> 1;
  while (test) {
    if (test & 1) num += entry(rec.length - num);
    test >>= 1;
  }
  if (flags & 1) num += (rec[rec.length - num - 1] & 3) + 1;
  return num;
}

function parseMobi(b) {
  const numRec = u16(b, 76);
  const offs = [];
  for (let i = 0; i < numRec; i++) offs.push(u32(b, 78 + i * 8));
  offs.push(b.length);
  const rec = (i) => b.subarray(offs[i], offs[i + 1]);
  const r0 = rec(0);
  const comp = u16(r0, 0);
  const textRecords = u16(r0, 8);
  const encryption = u16(r0, 12);
  if (encryption) throw drmError();
  if (ascii(r0, 16, 4) !== "MOBI") throw new EbookError("קובץ ה-MOBI/AZW לא תקין (חסרה כותרת MOBI).");
  const hlen = u32(r0, 20);
  const encoding = u32(r0, 28);
  const version = u32(r0, 36);
  const nameOff = u32(r0, 84);
  const nameLen = u32(r0, 88);
  const firstImage = hlen >= 112 ? u32(r0, 108) : 0xffffffff;
  const exthFlags = hlen >= 132 ? u32(r0, 128) : 0;
  const extraFlags = hlen >= 0xe4 && version >= 5 ? u16(r0, 0xf2) : 0;
  if (comp === 17480) throw new EbookError("הקובץ דחוס בשיטת HUFF/CDIC ישנה שלא נתמכת. המירו אותו ל-EPUB (למשל עם Calibre) ונסו שוב.");
  if (comp !== 1 && comp !== 2) throw new EbookError("שיטת הדחיסה של הקובץ לא נתמכת.");
  const parts = [];
  for (let i = 1; i <= textRecords && i < numRec; i++) {
    let r = rec(i);
    if (extraFlags) r = r.subarray(0, Math.max(0, r.length - trailingSize(r, extraFlags)));
    parts.push(comp === 2 ? palmDocDecompress(r) : r);
  }
  let total = 0;
  parts.forEach((p) => (total += p.length));
  const all = new Uint8Array(total);
  let o = 0;
  parts.forEach((p) => { all.set(p, o); o += p.length; });
  let html;
  try { html = new TextDecoder(encoding === 65001 ? "utf-8" : "windows-1252").decode(all); } catch (e) { html = T8.decode(all); }
  // EXTH: author, title, cover
  let author = "";
  let exthTitle = "";
  let language = "";
  let coverOffset = -1;
  if (exthFlags & 0x40) {
    const ex = 16 + hlen;
    if (ascii(r0, ex, 4) === "EXTH") {
      const count = u32(r0, ex + 8);
      let p = ex + 12;
      for (let k = 0; k < count && p + 8 <= r0.length; k++) {
        const type = u32(r0, p);
        const len = u32(r0, p + 4);
        if (len < 8) break;
        const data = r0.subarray(p + 8, p + len);
        if (type === 100 && !author) author = T8.decode(data).trim();
        else if (type === 503) exthTitle = T8.decode(data).trim();
        else if (type === 201 && data.length >= 4) coverOffset = u32(data, 0);
        else if (type === 524) language = T8.decode(data).trim();
        p += len;
      }
    }
  }
  let title = exthTitle;
  if (!title && nameOff && nameLen && nameOff + nameLen <= r0.length) title = T8.decode(r0.subarray(nameOff, nameOff + nameLen)).trim();
  let cover = null;
  if (coverOffset >= 0 && firstImage !== 0xffffffff && firstImage + coverOffset < numRec) {
    const bytes = rec(firstImage + coverOffset);
    const mime = sniffImageMime(bytes);
    if (mime) cover = { bytes: bytes.slice(), mime };
  }
  // documents: pagebreaks (MOBI) and separate <html> skeletons (KF8)
  // pictures: MOBI points at them with recindex (1-based, counted from the first image record); KF8 with kindle:embed:<base32>
  const imgCache = new Map();
  const getImg = (n) => {
    if (firstImage === 0xffffffff || !(n >= 0)) return null;
    const idx = firstImage + n;
    if (idx >= numRec) return null;
    if (imgCache.has(idx)) return imgCache.get(idx);
    const bytes = rec(idx);
    const mime = sniffImageMime(bytes);
    const r = mime ? { bytes, mime } : null;
    imgCache.set(idx, r);
    return r;
  };
  const mobiResolver = (a) => {
    const pick = a.hirecindex || a.recindex || a.lorecindex; // the high-resolution record first when the book has one
    let n = NaN;
    if (pick && /^\d+$/.test(pick)) n = parseInt(pick, 10) - 1;
    else {
      const m = /kindle:embed:([0-9a-v]+)/i.exec(a.src || "");
      if (m) n = parseInt(m[1], 32) - 1;
    }
    return Number.isNaN(n) ? null : getImg(n);
  };
  const pieces = html.split(/<mbp:pagebreak\b[^>]*>|(?=<html[\s>])/i);
  const docs = pieces.map((p) => ({ blocks: htmlToBlocks(p, mobiResolver), tocTitle: "" })).filter((d) => d.blocks.length);
  return { title, author, language, cover, docs };
}

// ---------------------------------------------------------------------------------------------------------------------
// KFX (best effort): the text strings are picked out of the Ion data inside the container's entities
// ---------------------------------------------------------------------------------------------------------------------
function ionVarUInt(b, p) {
  let v = 0;
  for (let i = 0; i < 6; i++) {
    const c = b[p.i++];
    v = v * 128 + (c & 0x7f);
    if (c & 0x80) return v;
  }
  throw new Error("bad varuint");
}
function ionValue(b, p, end, out, depth) {
  if (depth > 40) throw new Error("too deep");
  const td = b[p.i++];
  const t = td >> 4;
  let L = td & 15;
  if (t === 1) return; // bool: the value lives in L
  if (L === 15) return; // null
  let len = L;
  if (L === 14) len = ionVarUInt(b, p);
  if (t === 13 && L === 1) len = ionVarUInt(b, p);
  const bodyEnd = p.i + len;
  if (bodyEnd > end) throw new Error("overrun");
  if (t === 8) { out.push(T8.decode(b.subarray(p.i, bodyEnd))); }
  else if (t === 11 || t === 12) { while (p.i < bodyEnd) ionValue(b, p, bodyEnd, out, depth + 1); }
  else if (t === 13) { while (p.i < bodyEnd) { ionVarUInt(b, p); ionValue(b, p, bodyEnd, out, depth + 1); } }
  else if (t === 14) { const al = ionVarUInt(b, p); p.i += al; if (p.i < bodyEnd) ionValue(b, p, bodyEnd, out, depth + 1); }
  p.i = bodyEnd;
}
function ionStrings(b, start, end) {
  const out = [];
  const p = { i: start };
  if (!(b[p.i] === 0xe0 && b[p.i + 1] === 1 && b[p.i + 2] === 0 && b[p.i + 3] === 0xea)) return out;
  p.i += 4;
  try {
    while (p.i < end) ionValue(b, p, end, out, 0);
  } catch (e) { /* what was read so far is kept */ }
  return out;
}
function parseKfx(b) {
  if (b[0] === 0xea && ascii(b, 1, 6) === "DRMION") throw drmError();
  const starts = [];
  for (let i = 0; i + 10 < b.length; i++) {
    if (b[i] === 0x45 && b[i + 1] === 0x4e && b[i + 2] === 0x54 && b[i + 3] === 0x59) starts.push(i);
  }
  if (!starts.length) throw new EbookError("לא נמצא תוכן בקובץ ה-KFX. ייתכן שהוא מוגן (DRM). המירו אותו ל-EPUB (למשל עם Calibre) ונסו שוב.");
  const strings = [];
  const seenImg = new Set();
  const findImage = (s, end) => {
    // a raw-media entity: the picture's own bytes follow the entity header
    for (let i = s + 4; i < Math.min(end - 8, s + 4096); i++) {
      let mime = "";
      if (b[i] === 0xff && b[i + 1] === 0xd8 && b[i + 2] === 0xff) mime = "image/jpeg";
      else if (b[i] === 0x89 && b[i + 1] === 0x50 && b[i + 2] === 0x4e && b[i + 3] === 0x47 && b[i + 4] === 0x0d) mime = "image/png";
      else if (b[i] === 0x47 && b[i + 1] === 0x49 && b[i + 2] === 0x46 && b[i + 3] === 0x38) mime = "image/gif";
      if (mime) return { bytes: b.subarray(i, end), mime };
    }
    return null;
  };
  starts.forEach((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1] : b.length;
    const im = findImage(s, end);
    if (im && im.bytes.length >= MIN_IMAGE_BYTES) {
      const key = `${im.bytes.length}:${im.bytes[16]}:${im.bytes[im.bytes.length >> 1]}:${im.bytes[im.bytes.length - 1]}`;
      if (!seenImg.has(key)) { seenImg.add(key); strings.push({ img: im }); }
      return;
    }
    let bvm = -1;
    for (let i = s + 10; i < Math.min(end - 4, s + 4096); i++) {
      if (b[i] === 0xe0 && b[i + 1] === 1 && b[i + 2] === 0 && b[i + 3] === 0xea) { bvm = i; break; }
    }
    if (bvm < 0) return;
    let got = ionStrings(b, bvm, end);
    if (!got.length) {
      try {
        const inflated = globalThis.pako && globalThis.pako.inflate ? globalThis.pako.inflate(b.subarray(bvm, end)) : null;
        if (inflated) got = ionStrings(inflated, 0, inflated.length);
      } catch (e) { /* not compressed */ }
    }
    got.forEach((x) => strings.push(x));
  });
  const blocks = [];
  let prev = "";
  for (const s0 of strings) {
    if (typeof s0 !== "string") { blocks.push({ t: "", h: 0, img: s0.img }); continue; }
    const s = s0.replace(/\s+/g, " ").trim();
    if (!s || s === prev) continue;
    const letters = (s.match(/[A-Za-zÀ-ɏ]/g) || []).length;
    const prose = s.length >= 25 && /\s/.test(s) && letters / s.length > 0.6 && !/^https?:|^[\w.-]+\/[\w./-]+$/.test(s);
    const heading = s.length <= 70 && CH_RE.test(s);
    if (!prose && !heading) continue;
    prev = s;
    blocks.push({ t: s, h: 0 });
  }
  if (!blocks.some((x) => !x.img)) throw new EbookError("לא הצלחנו לחלץ טקסט מקובץ ה-KFX. רוב קבצי ה-KFX מוגנים (DRM) או שנעשה בהם שימוש בפורמט פנימי שלא נתמך. המירו ל-EPUB (למשל עם Calibre) ונסו שוב.");
  return { title: "", author: "", language: "", cover: null, docs: [{ blocks, tocTitle: "" }] };
}

// ---------------------------------------------------------------------------------------------------------------------
// TXT (plain text book, e.g. a Project Gutenberg download)
// ---------------------------------------------------------------------------------------------------------------------
function decodeTextBytes(b) {
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return T8.decode(b.subarray(3));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(b); } catch (e) { /* not UTF-8: old Windows text file */ }
  try { return new TextDecoder("windows-1252").decode(b); } catch (e) { return T8.decode(b); }
}

const GUT_START_RE = /^\*{3}\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*$/im;
const GUT_END_RE = /^\*{3}\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*$/im;
const TXT_NUM_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth";
// "CHAPTER IV." / "Part 2: The Road" / "BOOK THE FIRST" / a lone "Prologue" — a keyword plus a number, never ordinary prose
const TXT_HEADING_RE = new RegExp("^(?:(?:chapter|part|book|act|canto|stave|section)\\s+(?:[0-9]{1,4}|[ivxlcdm]{1,8}|the\\s+(?:" + TXT_NUM_WORDS + ")|(?:" + TXT_NUM_WORDS + ")(?:[- ](?:" + TXT_NUM_WORDS + "))?)\\b[\\s.:\\-–—]*.{0,60}|(?:prologue|epilogue|introduction|preface|foreword|afterword|contents|dedication)[.:]?)$", "i");
const ROMAN_ONLY_RE = /^[ivxlcdm]{2,8}\.?$/i; // "XIV." alone on a line (a lone "I" or "V" is far more often a word)

export function textToBlocks(raw) {
  let text = String(raw || "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/\u0000/g, "");
  let title = "";
  let author = "";
  let language = "";
  // Project Gutenberg: take the title / author from the header and drop the license header and footer
  const gs = GUT_START_RE.exec(text);
  if (gs) {
    const head = text.slice(0, gs.index);
    const t = /^Title:\s*(.+)$/im.exec(head);
    const a = /^Author:\s*(.+)$/im.exec(head);
    const l = /^Language:\s*(.+)$/im.exec(head);
    if (t) title = t[1].trim();
    if (a) author = a[1].trim();
    if (l) language = l[1].trim().slice(0, 12);
    text = text.slice(gs.index + gs[0].length);
    const ge = GUT_END_RE.exec(text);
    if (ge) text = text.slice(0, ge.index);
  }
  // paragraphs are separated by blank lines; the single line breaks inside a paragraph are the file's hard wrapping
  const paras = text.split(/\n[ \t]*\n+/).map((x) => x.replace(/^\s+|\s+$/g, "")).filter(Boolean);
  const blocks = [];
  for (const para of paras) {
    const lines = para.split("\n").map((x) => x.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (lines.every((x) => /^[*\-_=~•.\s#]{3,}$/.test(x))) continue; // a "* * *" / "-----" separator line
    // a short heading line (CHAPTER I.) alone, or directly followed by its own title line
    const first = lines[0];
    const sentenceEnd = (x) => /[.!?]["”’']?$/.test(x) && !/^(chapter|part|book|act|canto|stave|section)\b[^.!?]*\.$/i.test(x) && !ROMAN_ONLY_RE.test(x);
    if (lines.length <= 3 && first.length <= 70 && (TXT_HEADING_RE.test(first) || ROMAN_ONLY_RE.test(first))) {
      const rest = lines.slice(1).join(" ").replace(/\s+/g, " ");
      if (!rest) { blocks.push({ t: first, h: 2 }); continue; }
      if (rest.length <= 90 && !sentenceEnd(rest)) { blocks.push({ t: `${first.replace(/[.:]$/, "")} — ${rest}`, h: 2 }); continue; }
      // heading line glued to real text: keep them apart
      blocks.push({ t: first, h: 2 });
      blocks.push({ t: rest, h: 0 });
      continue;
    }
    // an ALL-CAPS short block is a heading too
    const joined = lines.join(" ").replace(/\s+/g, " ");
    if (lines.length <= 2 && joined.length <= 60 && /[A-Z]{3}/.test(joined) && joined === joined.toUpperCase() && !/[.!?]$/.test(joined) && /^[A-Z0-9 ,.'’:;\-–—&]+$/.test(joined)) { blocks.push({ t: joined, h: 2 }); continue; }
    // verse / letters keep their line breaks when most lines are short; ordinary hard-wrapped prose is re-joined
    const avg = lines.reduce((n, x) => n + x.length, 0) / lines.length;
    const wrapped = lines.length > 1 && avg > 45;
    blocks.push({ t: lines.length === 1 ? first.replace(/\s+/g, " ") : wrapped ? joined : lines.join("\n"), h: 0 });
  }
  return { blocks, title, author, language };
}

function parseTxt(b) {
  const r = textToBlocks(decodeTextBytes(b));
  if (!r.blocks.some((x) => !x.img && wordCount(x.t) >= 3)) throw new EbookError("לא נמצא טקסט בקובץ ה-TXT.");
  return { title: r.title, author: r.author, language: r.language, cover: null, docs: [{ blocks: r.blocks, tocTitle: "" }] };
}

// ---------------------------------------------------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------------------------------------------------
export function detectEbookKind(b, fileName) {
  const name = String(fileName || "").toLowerCase();
  if (b.length > 4 && b[0] === 0x50 && b[1] === 0x4b) return "zip";
  if (b.length > 68) {
    const sig = ascii(b, 60, 8);
    if (sig === "BOOKMOBI" || sig === "TEXtREAd") return "mobi";
  }
  if (b.length > 4 && ascii(b, 0, 4) === "CONT") return "kfx";
  if (b.length > 8 && b[0] === 0xea && ascii(b, 1, 6) === "DRMION") return "kfx";
  if (/\.kfx$/.test(name)) return "kfx";
  if (/\.(txt|text)$/.test(name)) return "txt";
  // a file with no (or an odd) extension that is clearly plain text: no binary control bytes in its first 4 KB
  if (b.length) {
    let bad = 0;
    const n = Math.min(b.length, 4096);
    for (let i = 0; i < n; i++) { const c = b[i]; if (c === 0 || (c < 9) || (c > 13 && c < 32 && c !== 27)) bad++; }
    const utf16 = b.length > 1 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff));
    if (utf16 || bad === 0) return "txt";
  }
  return "";
}

function ebookNameLooksRandom(base) {
  const s = String(base || "").trim();
  if (!s) return true;
  if (/[\s_\-.]/.test(s) || s.length < 14) return false;
  const letters = s.replace(/[^A-Za-z]/g, "");
  const upper = letters.replace(/[^A-Z]/g, "").length;
  const digits = s.replace(/\D/g, "").length;
  return upper >= 3 && upper / Math.max(1, letters.length) > 0.2 && (digits >= 1 || s.length >= 24);
}
export function parseEbook(bytes, fileName) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const kind = detectEbookKind(b, fileName);
  let r;
  let format;
  if (kind === "zip") {
    const zip = readZip(b);
    if (zip.has("META-INF/container.xml") || zip.names.some((n) => /\.opf$/i.test(n))) { r = parseEpub(zip); format = "epub"; }
    else {
      const k = zip.names.filter((n) => /\.kfx$/i.test(n)).map((n) => ({ n, b: zip.get(n) })).sort((x, y) => y.b.length - x.b.length)[0];
      if (!k) throw new EbookError("לא זוהה בתוך הארכיב ספר אלקטרוני (EPUB / KFX).");
      r = parseKfx(k.b);
      format = "kfx";
    }
  } else if (kind === "mobi") { r = parseMobi(b); format = "mobi"; }
  else if (kind === "kfx") { r = parseKfx(b); format = "kfx"; }
  else if (kind === "txt") { r = parseTxt(b); format = "txt"; }
  else throw new EbookError("סוג הקובץ לא מזוהה. נתמכים: EPUB, MOBI, AZW, AZW3, KFX ו-TXT.");
  const chapters = buildChapters(r.docs).filter((c) => c.content);
  if (!chapters.length) throw new EbookError("לא הצלחנו לחלץ טקסט מהספר הזה.");
  const fallbackTitle = String(fileName || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ").trim();
  return {
    format,
    title: r.title || (ebookNameLooksRandom(fallbackTitle) ? "" : fallbackTitle) || "ספר אלקטרוני",
    author: r.author || "",
    language: r.language || "",
    cover: r.cover || null,
    chapters,
  };
}
