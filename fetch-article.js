// netlify/functions/fetch-article.js
//
// © 2026 Yonatan Eliyahu Lifshitz. All rights reserved. / © 2026 יונתן אליהו ליפשיץ. כל הזכויות שמורות.
// Provided "AS-IS" for personal use only. No part of this file may be
// reproduced, distributed, or used for any commercial or other purpose
// without the prior written permission of the copyright owner.
//
// Server-side fetch proxy for the "ייבוא כתבה מקישור" (import article from
// link) feature.
//
// WHY THIS EXISTS: a browser's fetch() is subject to CORS — the target site
// has to explicitly opt in with response headers, and most news/magazine
// sites don't. A request made from a server (this function) to another
// server is NOT subject to CORS at all. So the app fetches directly first,
// and only calls this function as a fallback when the direct fetch fails.
//
// This does exactly what a person copy-pasting the article manually would
// do: load the public page and hand its content back to the app for
// extraction. It does not store, cache, republish, or forward the content.
//
// The client calls the fixed path "/api/fetch-article" (see ARTICLE_PROXY_URL
// in app.jsx); netlify.toml rewrites "/api/*" to "/.netlify/functions/*".
//
// SECURITY (this version):
//  * redirect:"manual" — every redirect hop is re-validated (a public site can
//    no longer bounce this function to 127.0.0.1 / 169.254.169.254 / a private IP).
//  * DNS check — the host must resolve to PUBLIC addresses only.
//  * CORS — only this site and the mobile app (https://localhost, capacitor://localhost).
//  * Streaming size cap — the page is never buffered beyond MAX_BYTES.

const dns = require("dns").promises;
const net = require("net");

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB cap, plenty for an article page
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

// ---- CORS ---------------------------------------------------------------
// https://localhost = Android app, capacitor://localhost = iOS app.
// Extra origins (e.g. a custom domain) via the Netlify env var ALLOWED_ORIGINS (comma separated).
const ALLOWED_ORIGINS = new Set([
  "https://localhost",
  "capacitor://localhost",
  ...(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean),
]);

function originAllowed(origin, host) {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    // The website itself (same host as this function) is always allowed.
    return host && new URL(origin).host === host;
  } catch (e) {
    return false;
  }
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

// ---- SSRF protection ----------------------------------------------------
function isPrivateIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIPv4(ip);
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]);
    if (/^::ffff:/.test(s)) return true;
    if (/^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s)) return true;
    return false;
  }
  return true;
}

function isBadHostname(h) {
  h = h.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") ||
    h.endsWith(".internal") || h.endsWith(".localdomain")
  );
}

// Throws if the URL is not a plain http(s) URL to a PUBLIC host.
async function assertPublicHttpUrl(url) {
  if (!/^https?:$/.test(url.protocol)) throw new Error("PROTOCOL");
  if (url.username || url.password) throw new Error("BLOCKED");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isBadHostname(host)) throw new Error("BLOCKED");
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("BLOCKED");
    return;
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error("BLOCKED");
}

// fetch() with redirect:"manual": follows redirects itself, re-validating each hop.
async function safeFetch(target, init) {
  let current = new URL(target.href);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHttpUrl(current);
    const res = await fetch(current.href, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) { /* ignore */ }
      if (hop === MAX_REDIRECTS) throw new Error("REDIRECTS");
      current = new URL(res.headers.get("location"), current);
      continue;
    }
    return res;
  }
  throw new Error("REDIRECTS");
}

// ---- Fetching -----------------------------------------------------------

// Two realistic, current desktop-browser header profiles — tried in order.
// This identifies the request as "an ordinary browser visit" (which is what
// this feature is actually standing in for — the app fetches the exact same
// public page a person would get by opening the link themselves), not as
// any special/privileged identity. It never claims to be a specific search
// engine crawler or any other entity with elevated access, and it never
// tries to get past a paywall or login wall — only the plain public HTML a
// logged-out visitor sees either way.
const BROWSER_PROFILES = [
  {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,he;q=0.8",
  },
  {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:130.0) Gecko/20100101 Firefox/130.0",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,he;q=0.8",
  },
];

// Response statuses worth retrying once with the OTHER header profile
// before giving up — typically a site's bot-mitigation rejecting the first
// profile specifically, not a real "this page doesn't exist" situation.
const RETRYABLE_STATUSES = new Set([403, 406, 429, 999]);

const ROBOTS_TIMEOUT_MS = 4000;

// Best-effort, good-citizen check: if the target site's own robots.txt
// disallows crawling this exact path for a general user-agent ("*"), this
// proxy honors that instead of quietly working around it. Only understands
// the common, simple "User-agent: *" + "Disallow: /path" shape; anything more
// elaborate, or robots.txt being unreachable/slow/absent, is treated as "no
// objection stated" rather than blocking the fetch.
async function isDisallowedByRobots(target) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ROBOTS_TIMEOUT_MS);
    const res = await safeFetch(new URL(`${target.origin}/robots.txt`), { signal: controller.signal }).finally(() =>
      clearTimeout(timeout)
    );
    if (!res.ok) return false;
    const body = await res.text();
    let appliesToUs = false;
    for (const rawLine of body.split("\n")) {
      const line = rawLine.split("#")[0].trim();
      if (!line) continue;
      const [key, ...rest] = line.split(":");
      const value = rest.join(":").trim();
      if (/^user-agent$/i.test(key)) {
        appliesToUs = value === "*";
      } else if (appliesToUs && /^disallow$/i.test(key) && value) {
        if (target.pathname.startsWith(value)) return true;
      }
    }
    return false;
  } catch (e) {
    return false; // unreachable/timed out/blocked — don't let this block a fetch it can't actually judge
  }
}

async function fetchWithProfile(target, profile, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await safeFetch(target, { signal: controller.signal, headers: profile });
  } finally {
    clearTimeout(timeout);
  }
}

// Reads the body but stops (and throws) as soon as it exceeds MAX_BYTES.
async function readCapped(res) {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) throw new Error("TOO_BIG");
  if (!res.body || !res.body.getReader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error("TOO_BIG");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      try { await reader.cancel(); } catch (e) { /* ignore */ }
      throw new Error("TOO_BIG");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// ---- Handler ------------------------------------------------------------
exports.handler = async (event) => {
  const h = event.headers || {};
  const origin = h.origin || h.Origin || "";
  const host = h.host || h.Host || "";
  let cors = {};
  if (origin) {
    if (!originAllowed(origin, host)) return jsonError(403, "מקור לא מורשה.", {});
    cors = corsHeaders(origin);
  }
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };

  const rawUrl = (event.queryStringParameters && event.queryStringParameters.url) || "";

  let target;
  try {
    target = new URL(rawUrl);
  } catch (e) {
    return jsonError(400, "פרמטר url חסר או לא תקין.", cors);
  }

  if (!/^https?:$/.test(target.protocol)) {
    return jsonError(400, "מותרים רק קישורי http/https.", cors);
  }
  try {
    await assertPublicHttpUrl(target);
  } catch (e) {
    return jsonError(400, "כתובת זו אינה נתמכת.", cors);
  }

  if (await isDisallowedByRobots(target)) {
    return jsonError(403, "האתר מבקש (דרך robots.txt) לא לגשת לדף הזה באופן אוטומטי. אפשר להדביק את תוכן הכתבה ידנית.", cors);
  }

  try {
    let res = await fetchWithProfile(target, BROWSER_PROFILES[0], FETCH_TIMEOUT_MS);
    if (RETRYABLE_STATUSES.has(res.status)) {
      // The first profile got specifically blocked (not "page doesn't
      // exist") — one retry with the other ordinary-browser profile.
      res = await fetchWithProfile(target, BROWSER_PROFILES[1], FETCH_TIMEOUT_MS);
    }

    if (!res.ok) {
      return jsonError(res.status, `הדף החזיר שגיאה (קוד ${res.status}).`, cors);
    }

    const contentType = res.headers.get("content-type") || "";
    if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) {
      return jsonError(415, "הקישור אינו מוביל לדף HTML.", cors);
    }

    const buf = await readCapped(res);
    const html = buf.toString("utf-8");

    return {
      statusCode: 200,
      headers: {
        ...cors,
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
      body: html,
    };
  } catch (e) {
    if (e && e.message === "TOO_BIG") return jsonError(413, "הדף גדול מדי.", cors);
    if (e && (e.message === "BLOCKED" || e.message === "PROTOCOL")) return jsonError(400, "כתובת זו אינה נתמכת.", cors);
    if (e && e.message === "REDIRECTS") return jsonError(508, "הדף מפנה יותר מדי פעמים.", cors);
    const timedOut = e && e.name === "AbortError";
    return jsonError(504, timedOut ? "הבקשה לדף נמשכה יותר מדי זמן." : "לא ניתן היה להביא את הדף.", cors);
  }
};

function jsonError(statusCode, message, cors) {
  return {
    statusCode,
    headers: { ...(cors || {}), "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ error: message }),
  };
}
