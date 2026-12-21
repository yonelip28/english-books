// Favourite words ("מילים שאהבתי") and the folders they can be sorted into.
//
// Stored on the app state as `state.favorites`:
//   { folders: { [folderId]: { id, name, createdAt } },
//     map:     { [wordId]:   { folderId: string|null, at: number } } }
// A favourite with folderId null lives on the main page; with a folderId it is sorted into that folder. This is IN ADDITION
// to the saved word itself ("המילים שלי") — favouriting never moves, edits or removes the word.
// Every function is pure and returns a new object (the input is never mutated).

export function emptyFavorites() {
  return { folders: {}, map: {} };
}

function norm(fav) {
  return { folders: (fav && fav.folders) || {}, map: (fav && fav.map) || {} };
}

export function isFavorite(fav, wordId) {
  return !!(fav && fav.map && fav.map[wordId]);
}

export function favoriteFolderId(fav, wordId) {
  const e = fav && fav.map && fav.map[wordId];
  return e ? e.folderId || null : null;
}

/** Heart tap: add to the main page, or remove from favourites altogether (whatever folder it was in). */
export function toggleFavorite(fav, wordId, now = Date.now()) {
  const f = norm(fav);
  const map = { ...f.map };
  if (map[wordId]) delete map[wordId];
  else map[wordId] = { folderId: null, at: now };
  return { ...f, map };
}

/** Make the word a favourite and sort it into `folderId` (null = main page). Unknown folder ids fall back to main. */
export function setFavoriteFolder(fav, wordId, folderId, now = Date.now()) {
  const f = norm(fav);
  const fid = folderId && f.folders[folderId] ? folderId : null;
  const prev = f.map[wordId];
  return { ...f, map: { ...f.map, [wordId]: { folderId: fid, at: prev ? prev.at : now } } };
}

export function cleanFolderName(name) {
  return String(name == null ? "" : name).replace(/\s+/g, " ").trim().slice(0, 40);
}

/** Creates a folder (or returns the existing one with the same name, ignoring case). `id` is supplied by the caller. */
export function createFolder(fav, name, id, now = Date.now()) {
  const f = norm(fav);
  const clean = cleanFolderName(name);
  if (!clean) return { fav: f, folder: null };
  const same = Object.values(f.folders).find((x) => x.name.toLowerCase() === clean.toLowerCase());
  if (same) return { fav: f, folder: same };
  const folder = { id, name: clean, createdAt: now };
  return { fav: { ...f, folders: { ...f.folders, [id]: folder } }, folder };
}

export function renameFolder(fav, folderId, name) {
  const f = norm(fav);
  const clean = cleanFolderName(name);
  if (!clean || !f.folders[folderId]) return f;
  const clash = Object.values(f.folders).some((x) => x.id !== folderId && x.name.toLowerCase() === clean.toLowerCase());
  if (clash) return f;
  return { ...f, folders: { ...f.folders, [folderId]: { ...f.folders[folderId], name: clean } } };
}

/** Deleting a folder never deletes words: its favourites go back to the main page. */
export function deleteFolder(fav, folderId) {
  const f = norm(fav);
  if (!f.folders[folderId]) return f;
  const folders = { ...f.folders };
  delete folders[folderId];
  const map = {};
  for (const [wid, e] of Object.entries(f.map)) map[wid] = e.folderId === folderId ? { ...e, folderId: null } : e;
  return { folders, map };
}

export function removeFavorite(fav, wordId) {
  const f = norm(fav);
  if (!f.map[wordId]) return f;
  const map = { ...f.map };
  delete map[wordId];
  return { ...f, map };
}

/** Folders in creation order. */
export function folderList(fav) {
  return Object.values(norm(fav).folders).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

/**
 * The favourite words (newest favourite first) whose saved word still exists, in `folderId` (null = main page, i.e. not
 * sorted into a folder). `words` is state.words.
 */
export function favoriteWords(fav, words, folderId) {
  const f = norm(fav);
  const out = [];
  for (const [wid, e] of Object.entries(f.map)) {
    const w = words && words[wid];
    if (!w) continue;
    if ((e.folderId || null) !== (folderId || null)) continue;
    out.push({ word: w, at: e.at || 0 });
  }
  return out.sort((a, b) => b.at - a.at).map((x) => x.word);
}

/** How many existing words are favourites, in total and per folder ("" = main page). */
export function favoriteCounts(fav, words) {
  const f = norm(fav);
  const counts = { total: 0, main: 0, byFolder: {} };
  for (const [wid, e] of Object.entries(f.map)) {
    if (!words || !words[wid]) continue;
    counts.total++;
    if (e.folderId && f.folders[e.folderId]) counts.byFolder[e.folderId] = (counts.byFolder[e.folderId] || 0) + 1;
    else counts.main++;
  }
  return counts;
}

/**
 * Restoring from a backup (only the SORTING comes back — never a copy of a word; the words themselves are restored from the
 * main "המילים שלי" list, and a favourite is just a mark + folder on a word id).
 *  • A device that never used favourites (local == null) gets the whole backup: hearts and folders.
 *  • A device that already has its own list keeps it as the truth: it only receives the backup's favourites for words that are
 *    NEW on this device (being restored right now) and the folders those favourites need. A heart or folder the reader removed
 *    here is therefore never brought back by a restore.
 */
export function mergeFavoritesFromBackup(local, remote, localWordIds) {
  if (!remote) return local || null;
  const r = norm(remote);
  if (!local) return { folders: { ...r.folders }, map: { ...r.map } };
  const l = norm(local);
  const have = localWordIds instanceof Set ? localWordIds : new Set(localWordIds || []);
  const folders = { ...l.folders };
  const map = { ...l.map };
  for (const [wid, e] of Object.entries(r.map)) {
    if (map[wid] || have.has(wid)) continue;
    map[wid] = e;
    if (e.folderId && r.folders[e.folderId] && !folders[e.folderId]) folders[e.folderId] = r.folders[e.folderId];
  }
  for (const [wid, e] of Object.entries(map)) if (e.folderId && !folders[e.folderId]) map[wid] = { ...e, folderId: null };
  return { folders, map };
}

/** How many favourites + folders a restore would add on this device (0 = nothing to restore). */
export function countFavoritesToRestore(local, remote, localWordIds) {
  if (!remote) return 0;
  const merged = mergeFavoritesFromBackup(local, remote, localWordIds);
  const l = norm(local);
  const addedEntries = Object.keys(merged.map).filter((k) => !l.map[k]).length;
  const addedFolders = Object.keys(merged.folders).filter((k) => !l.folders[k]).length;
  return addedEntries + addedFolders;
}

/**
 * Saved words are de-duplicated (one entry per English word; the other copies are dropped). A favourite mark that sat on a
 * dropped copy must follow the word to the surviving copy, or it would silently vanish. `redirects` = { droppedId: keptId }.
 * If both copies were favourites, the more recently favourited entry (its folder) wins.
 */
export function redirectFavorites(fav, redirects) {
  const f = norm(fav);
  const ids = Object.keys(redirects || {});
  if (!ids.length) return fav;
  const map = { ...f.map };
  let changed = false;
  for (const from of ids) {
    const e = map[from];
    if (!e) continue;
    const to = redirects[from];
    delete map[from];
    changed = true;
    if (!to || to === from) continue;
    const cur = map[to];
    if (!cur || (e.at || 0) > (cur.at || 0)) map[to] = e;
  }
  return changed ? { ...f, map } : fav;
}
