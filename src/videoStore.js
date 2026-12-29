// Where the videos live: ONLY on this device, in the app's private storage (OPFS; IndexedDB where OPFS is
// missing). There is no public copy and no upload — no size limit besides the free space on the phone.
import localforage from "localforage";

const DIR = "videos";
let idb = null;
const idbStore = () => idb || (idb = localforage.createInstance({ name: "reading-room-videos", storeName: "files", driver: localforage.INDEXEDDB }));

async function opfsDir() {
  if (!navigator.storage || !navigator.storage.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(DIR, { create: true });
    const probe = await dir.getFileHandle(".probe", { create: true });
    const writable = !!probe.createWritable;
    await dir.removeEntry(".probe").catch(() => {});
    return writable ? dir : null;
  } catch (e) { return null; }
}

const fullMessage = "אין מספיק מקום פנוי במכשיר לשמירת הסרטון. פנו מקום ונסו שוב.";
const asFull = (e) => (e && e.name === "QuotaExceededError" ? new Error(fullMessage) : e);

// Writes a File/Blob or a download stream piece by piece. onProgress(bytesSoFar).
export async function saveVideo(id, source, { onProgress, signal, type } = {}) {
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignore */ }
  if (source.size && navigator.storage && navigator.storage.estimate) {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      if (quota && quota - usage < source.size * 1.02) throw new Error(fullMessage);
    } catch (e) { if (e.message === fullMessage) throw e; }
  }
  const stream = source.stream ? source.stream() : source;
  let written = 0;
  const counter = new TransformStream({
    transform(chunk, ctl) {
      written += chunk.byteLength;
      if (onProgress) onProgress(written);
      ctl.enqueue(chunk);
    },
  });
  const dir = await opfsDir();
  if (dir) {
    try {
      const handle = await dir.getFileHandle(id, { create: true });
      const writable = await handle.createWritable();
      await stream.pipeThrough(counter).pipeTo(writable, { signal });
      return written;
    } catch (e) {
      try { await dir.removeEntry(id); } catch (x) { /* ignore */ }
      throw asFull(e);
    }
  }
  try {
    const blob = source instanceof Blob ? source : await new Response(stream.pipeThrough(counter), { headers: type ? { "Content-Type": type } : {} }).blob();
    await idbStore().setItem(id, blob);
    return blob.size;
  } catch (e) { throw asFull(e); }
}

// A File/Blob that the player and the transcriber read piece by piece, or null when it is not on this device.
export async function getVideoFile(id, type) {
  const dir = await opfsDir();
  if (dir) {
    try {
      const file = await (await dir.getFileHandle(id)).getFile();
      if (file.size) return type && !file.type ? new File([file], id, { type }) : file;
    } catch (e) { /* not there */ }
  }
  try { return (await idbStore().getItem(id)) || null; } catch (e) { return null; }
}

export async function deleteVideo(id) {
  if (!id) return;
  const dir = await opfsDir();
  if (dir) try { await dir.removeEntry(id); } catch (e) { /* not there */ }
  try { await idbStore().removeItem(id); } catch (e) { /* ignore */ }
}
