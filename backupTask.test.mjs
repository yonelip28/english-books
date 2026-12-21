import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// The runner lives in app.jsx (module level, no JSX): load that block with stubbed storage / navigator.
const src = fs.readFileSync(new URL("../src/app.jsx", import.meta.url), "utf8");
const a = src.indexOf('const BACKUP_TASK_KEY');
const b = src.indexOf("// Pushes only what's new to the cloud");
assert.ok(a > 0 && b > a, "runner block found");
const block = src.slice(a, b);

function load() {
  const store = new Map();
  const appStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const lockCalls = [];
  const navigator = { locks: { request: async (name, fn) => { lockCalls.push(name); return fn(); } } };
  const api = new Function("appStorage", "navigator", `${block}\nreturn { runBackupTask, bgBackupTask, readBackupTaskPending, subscribeBackupTask, BACKUP_TASK_KEY };`)(appStorage, navigator);
  return { ...api, store, lockCalls, appStorage };
}

test("a task runs under a Web Lock, reports progress and a result, and clears its pending mark when done", async () => {
  const t = load();
  const seen = [];
  t.subscribeBackupTask(() => seen.push([t.bgBackupTask.running, t.bgBackupTask.msg]));
  let midFlag = null;
  const out = await t.runBackupTask("backup", async (progress) => {
    progress("מעלים…");
    midFlag = t.readBackupTaskPending();
    return { ok: true, message: "הגיבוי עודכן" };
  });
  assert.deepEqual(out, { busy: false });
  assert.deepEqual(t.lockCalls, ["reader-backup-task"]);
  assert.equal(midFlag.kind, "backup", "marked pending while running (survives a closed app)");
  assert.equal(t.readBackupTaskPending(), null, "cleared when finished");
  assert.deepEqual(t.bgBackupTask.result, { ok: true, message: "הגיבוי עודכן" });
  assert.equal(t.bgBackupTask.running, null);
  assert.ok(seen.some(([r, m]) => r === "backup" && m === "מעלים…"));
});

test("only one backup / restore at a time; a second request is told so and does not run", async () => {
  const t = load();
  let release;
  const first = t.runBackupTask("backup", () => new Promise((r) => { release = () => r({ ok: true, message: "x" }); }));
  await new Promise((r) => setTimeout(r, 5));
  let ran = false;
  const second = await t.runBackupTask("restoreCurrent", async () => { ran = true; return { ok: true, message: "y" }; });
  assert.deepEqual(second, { busy: true });
  assert.equal(ran, false);
  release();
  await first;
  assert.equal(t.bgBackupTask.running, null);
});

test("a failure becomes a result message (not an exception) and still clears the pending mark", async () => {
  const t = load();
  await t.runBackupTask("restoreFull", async () => { throw new Error("אין חיבור"); });
  assert.deepEqual(t.bgBackupTask.result, { ok: false, message: "אין חיבור" });
  assert.equal(t.readBackupTaskPending(), null);
});

test("if the app is closed mid-task the pending mark stays; a very old mark is ignored", () => {
  const t = load();
  t.appStorage.setItem(t.BACKUP_TASK_KEY, JSON.stringify({ kind: "backup", t: Date.now() - 1000 }));
  assert.equal(t.readBackupTaskPending().kind, "backup");
  t.appStorage.setItem(t.BACKUP_TASK_KEY, JSON.stringify({ kind: "backup", t: Date.now() - 4 * 24 * 3600 * 1000 }));
  assert.equal(t.readBackupTaskPending(), null);
});
