// Runs push-sw.js in a fake service-worker scope and checks what the phone/browser would show.
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const code = fs.readFileSync(new URL("../push-sw.js", import.meta.url), "utf8");

function makeScope({ visible = false } = {}) {
  const shown = [];
  const listeners = {};
  const clientsList = visible ? [{ visibilityState: "visible", focus() {}, postMessage() {} }] : [];
  const opened = [];
  const scope = {
    location: { origin: "https://app.example" },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting() {},
    clients: { claim() {}, matchAll: async () => clientsList, openWindow: async (u) => { opened.push(u); } },
    registration: {
      showNotification: async (title, opts) => { shown.push({ title, opts }); },
      getNotifications: async () => [],
    },
    URL, fetch: async () => { throw new Error("no network in test"); }, OffscreenCanvas: undefined,
  };
  scope.self = scope;
  vm.createContext(scope);
  vm.runInContext(code, scope);
  const push = async (data) => {
    let p;
    listeners.push({ data: { json: () => data, text: () => "" }, waitUntil: (x) => { p = x; } });
    await p;
  };
  const click = async (n) => {
    let p;
    listeners.notificationclick({ notification: { close() {}, data: n }, waitUntil: (x) => { p = x; } });
    await p;
  };
  return { shown, push, click, opened };
}

test("'ready' notification: new wording, RTL, call-to-action button, replaces the progress one (same tag)", async () => {
  const s = makeScope();
  await s.push({ kind: "done", title: "הספר מוכן! 100% 📖", body: "Echoes\nארצות ותרבויות · רמה 11\nלחצו כדי להיכנס", tag: "book-7", url: "/?book=B1" });
  const n = s.shown[0];
  assert.equal(n.title, "הספר מוכן! 100% 📖");
  assert.equal(n.opts.dir, "rtl");
  assert.equal(n.opts.tag, "book-7");
  assert.equal(n.opts.silent, false);
  assert.equal(n.opts.renotify, true);
  assert.deepEqual(JSON.parse(JSON.stringify(n.opts.actions)), [{ action: "open", title: "היכנס" }]);
  assert.ok(n.opts.vibrate.length >= 2);
});

test("progress notification: silent, no button, only while the app is NOT on screen", async () => {
  const away = makeScope();
  await away.push({ kind: "progress", title: "מכין את פרק 2 · 42%", body: "x", tag: "book-7" });
  assert.equal(away.shown[0].opts.silent, true);
  assert.equal(away.shown[0].opts.actions, undefined);
  const onScreen = makeScope({ visible: true });
  await onScreen.push({ kind: "progress", title: "מכין את פרק 2 · 42%", body: "x", tag: "book-7" });
  assert.equal(onScreen.shown[0].opts.silent, true, "a silent, immediately-removed stub: nothing visible while the app is open");
});

test("failure notification has no 'enter' button", async () => {
  const s = makeScope();
  await s.push({ kind: "failed", title: "משהו השתבש", body: "לא הצלחנו להשלים את הכתיבה.", tag: "book-7" });
  assert.equal(s.shown[0].opts.actions, undefined);
});

test("a push with no text still shows the new default message", async () => {
  const s = makeScope();
  await s.push({});
  assert.equal(s.shown[0].title, "מוכן! 100% 📖");
});

test("tapping it (or its 'היכנס' button) opens the app on that book + chapter", async () => {
  const s = makeScope();
  await s.click({ url: "/?book=B1&chapter=2", kind: "done" });
  assert.equal(s.opened[0], "https://app.example/?book=B1&chapter=2");
});
