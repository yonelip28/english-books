import fs from "node:fs";
import assert from "node:assert/strict";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SRC = fs.readFileSync(process.argv[2] || new URL("../src/appStorage.js", import.meta.url), "utf8");
let passed = 0;
async function load({ idb = {}, ls = {}, idbFails = false, hold = false } = {}) {
  const calls = { set: [], remove: [] };
  const store = new Map(Object.entries(idb));
  const gate = { open: !hold, waiters: [] };
  const lf = {
    ready: async () => {}, keys: async () => [...store.keys()], getItem: async (k) => (store.has(k) ? store.get(k) : null),
    async setItem(k, v) { if (idbFails) throw new Error("full"); if (!gate.open) await new Promise((r) => gate.waiters.push(r)); calls.set.push([k, v]); store.set(k, v); },
    async removeItem(k) { calls.remove.push(k); store.delete(k); },
  };
  const LS = new Map(Object.entries(ls));
  globalThis.localStorage = { getItem: (k) => (LS.has(k) ? LS.get(k) : null), setItem: (k, v) => { LS.set(k, String(v)); }, removeItem: (k) => { LS.delete(k); }, key: (i) => [...LS.keys()][i] ?? null, get length() { return LS.size; } };
  const handlers = {};
  globalThis.window = { addEventListener: (e, f) => { handlers[e] = f; } };
  globalThis.document = { addEventListener() {}, visibilityState: "visible" };
  globalThis.requestIdleCallback = undefined;
  const code = SRC.replace('import localforage from "localforage";', "const localforage = { createInstance: () => globalThis.__lf, INDEXEDDB: 1 };");
  globalThis.__lf = lf;
  const f = `/tmp/appStorage.${Math.random().toString(36).slice(2)}.mjs`;
  fs.writeFileSync(f, code);
  const m = await import(f);
  await m.appStorage.ready;
  return { s: m.appStorage, calls, store, LS, handlers, gate };
}
async function t(name, fn) { await fn(); passed++; console.log("ok  -", name); }

await t("many writes to one key become one IndexedDB write of the latest value", async () => {
  const { s, calls } = await load();
  for (let i = 0; i < 100; i++) s.setItem("pos", String(i));
  assert.equal(s.getItem("pos"), "99"); // reads are instant
  await s.flush();
  assert.deepEqual(calls.set, [["pos", "99"]]);
});
await t("different keys are all saved, in order", async () => {
  const { s, calls } = await load();
  s.setItem("a", "1"); s.setItem("b", "2"); s.setItem("a", "3");
  await s.flush();
  assert.deepEqual(calls.set, [["a", "3"], ["b", "2"]]);
});
await t("delete after set saves a delete (no resurrection)", async () => {
  const { s, store } = await load({ idb: { x: "old" } });
  s.setItem("x", "new"); s.removeItem("x");
  await s.flush();
  assert.equal(store.has("x"), false); assert.equal(s.getItem("x"), null);
});
await t("writes happen by themselves after the delay (without flush)", async () => {
  const { s, calls } = await load();
  s.setItem("k", "v"); await sleep(400); await s.flush();
  assert.deepEqual(calls.set, [["k", "v"]]);
});
await t("small values are mirrored to localStorage (unmarked); heavy ones are not", async () => {
  const { s, LS } = await load();
  s.setItem("bookmarks", "[1,2]"); s.setItem("comic-img::h", "x".repeat(1000)); s.setItem("big", "y".repeat(70000));
  await sleep(1000);
  assert.equal(LS.get("bookmarks"), "[1,2]");
  assert.equal(LS.has("comic-img::h"), false); assert.equal(LS.has("big"), false);
  assert.equal(LS.has("__rr_ls_backup_keys__"), false); // mirror is not an emergency backup
});
await t("page hide with a write still in flight: value is in localStorage + listed as backup, then cleared", async () => {
  const { s, LS, handlers, gate } = await load({ hold: true });
  s.setItem("progress", "42");
  handlers.pagehide();
  assert.equal(LS.get("progress"), "42");
  assert.deepEqual(JSON.parse(LS.get("__rr_ls_backup_keys__")), ["progress"]);
  gate.open = true; gate.waiters.forEach((r) => r());
  await s.flush(); await sleep(20);
  assert.equal(LS.has("__rr_ls_backup_keys__"), false);
});
await t("older in-flight write does not clear the backup marker of a newer value", async () => {
  const { s, LS, handlers, gate } = await load({ hold: true });
  s.setItem("p", "1"); handlers.pagehide();
  s.setItem("p", "2"); handlers.pagehide();
  assert.equal(LS.get("p"), "2");
  gate.open = true; gate.waiters.forEach((r) => r());
  await s.flush(); await sleep(20);
  assert.equal(LS.has("__rr_ls_backup_keys__"), false);
  assert.equal(s.getItem("p"), "2");
});
await t("start: emergency backup wins over IndexedDB; plain mirror does not", async () => {
  const a = await load({ idb: { a: "idb-a", b: "idb-b" }, ls: { a: "ls-a", b: "ls-b", __rr_ls_backup_keys__: JSON.stringify(["a"]) } });
  assert.equal(a.s.getItem("a"), "ls-a"); assert.equal(a.s.getItem("b"), "idb-b");
});
await t("start: legacy localStorage data is still migrated into IndexedDB", async () => {
  const { s, store } = await load({ ls: { old: "legacy" } });
  assert.equal(s.getItem("old"), "legacy"); assert.equal(store.get("old"), "legacy");
});
await t("IndexedDB failing: write falls back to localStorage with backup marker", async () => {
  const { s, LS } = await load({ idbFails: true });
  s.setItem("z", "9"); await s.flush();
  assert.equal(LS.get("z"), "9"); assert.deepEqual(JSON.parse(LS.get("__rr_ls_backup_keys__")), ["z"]);
});
await t("cleanup removes only heavy copies that IndexedDB holds", async () => {
  const big = "q".repeat(150 * 1024);
  const { s, LS } = await load({
    idb: { "comic-img::1": "i", bigkey: big, small: "s", onlyls: "o", "comicwords:v5:p": big, pend: big },
    ls: { "comic-img::1": "data:xx", bigkey: big, small: "s", onlyls: big, "comicwords:v5:p": big, bigbackup: big, __rr_ls_backup_keys__: JSON.stringify(["bigbackup"]) },
  });
  const n = await s.dropHeavyLegacyCopies();
  // "onlyls" / "bigbackup" were only in localStorage, but the start moved them into IndexedDB first, so they are safe there
  assert.equal(n, 4);
  for (const k of ["comic-img::1", "bigkey", "onlyls", "bigbackup"]) assert.equal(LS.has(k), false, k);
  assert.equal(LS.has("small"), true); // small data copies stay
  assert.equal(LS.has("comicwords:v5:p"), true); // read directly from localStorage by the app
});
await t("cleanup never deletes a heavy copy that IndexedDB does not hold", async () => {
  const big = "q".repeat(150 * 1024);
  const { s, LS } = await load({ idbFails: true, ls: { onlyls: big } });
  assert.equal(await s.dropHeavyLegacyCopies(), 0); assert.equal(LS.has("onlyls"), true);
});
console.log(`\n${passed} storage tests passed`);
