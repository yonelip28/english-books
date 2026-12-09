import test from "node:test";
import assert from "node:assert/strict";
import * as F from "../src/favorites.js";

const words = { a: { id: "a", word: "apple" }, b: { id: "b", word: "bread" }, c: { id: "c", word: "cat" } };

test("heart toggles a word onto the main page and off again, without mutating", () => {
  const f0 = F.emptyFavorites();
  const f1 = F.toggleFavorite(f0, "a", 10);
  assert.deepEqual(f0, { folders: {}, map: {} });
  assert.equal(F.isFavorite(f1, "a"), true);
  assert.equal(F.favoriteFolderId(f1, "a"), null);
  assert.equal(F.isFavorite(F.toggleFavorite(f1, "a"), "a"), false);
});

test("new folder: named, unique by name (case-insensitive), word is sorted into it and is a favourite", () => {
  let f = F.emptyFavorites();
  const r = F.createFolder(f, "  Food   words ", "f1", 5);
  assert.equal(r.folder.name, "Food words");
  f = F.setFavoriteFolder(r.fav, "a", "f1", 6);
  assert.equal(F.isFavorite(f, "a"), true);
  assert.equal(F.favoriteFolderId(f, "a"), "f1");
  const again = F.createFolder(f, "food WORDS", "f2", 7);
  assert.equal(again.folder.id, "f1", "same name reuses the folder");
  assert.equal(Object.keys(again.fav.folders).length, 1);
  assert.equal(F.createFolder(f, "   ", "f3").folder, null);
});

test("choosing an unknown folder falls back to the main page", () => {
  const f = F.setFavoriteFolder(F.emptyFavorites(), "a", "ghost", 1);
  assert.equal(F.favoriteFolderId(f, "a"), null);
});

test("main page lists only unsorted favourites; a folder lists its own; missing words are skipped", () => {
  let f = F.emptyFavorites();
  f = F.createFolder(f, "Food", "f1", 1).fav;
  f = F.setFavoriteFolder(f, "a", "f1", 2);
  f = F.setFavoriteFolder(f, "b", null, 3);
  f = F.setFavoriteFolder(f, "c", null, 4);
  f = F.setFavoriteFolder(f, "gone", null, 5); // word no longer saved
  assert.deepEqual(F.favoriteWords(f, words, null).map((w) => w.id), ["c", "b"]);
  assert.deepEqual(F.favoriteWords(f, words, "f1").map((w) => w.id), ["a"]);
  assert.deepEqual(F.favoriteCounts(f, words), { total: 3, main: 2, byFolder: { f1: 1 } });
});

test("deleting a folder sends its words back to the main page; renaming refuses a clash", () => {
  let f = F.createFolder(F.emptyFavorites(), "Food", "f1", 1).fav;
  f = F.createFolder(f, "Animals", "f2", 2).fav;
  f = F.setFavoriteFolder(f, "a", "f1", 3);
  assert.equal(F.renameFolder(f, "f1", "animals").folders.f1.name, "Food");
  assert.equal(F.renameFolder(f, "f1", "Meals").folders.f1.name, "Meals");
  const d = F.deleteFolder(f, "f1");
  assert.equal(d.folders.f1, undefined);
  assert.equal(F.isFavorite(d, "a"), true);
  assert.equal(F.favoriteFolderId(d, "a"), null);
});

test("restore: a device that never used favourites gets hearts AND folders back; nothing is a copy of a word", () => {
  const remote = { folders: { f1: { id: "f1", name: "Food", createdAt: 1 } }, map: { a: { folderId: "f1", at: 1 }, b: { folderId: null, at: 2 } } };
  const m = F.mergeFavoritesFromBackup(undefined, remote, new Set(["a", "b"])); // words already here, favourites never used
  assert.equal(m.map.a.folderId, "f1");
  assert.equal(m.folders.f1.name, "Food");
  assert.equal(F.countFavoritesToRestore(undefined, remote, new Set(["a", "b"])), 3);
  assert.deepEqual(Object.keys(m).sort(), ["folders", "map"], "only sorting metadata, no word data");
});

test("restore: a device with its own list keeps it as the truth (no resurrected hearts/folders), but new words get their sorting", () => {
  const remote = { folders: { f1: { id: "f1", name: "Food", createdAt: 1 }, f2: { id: "f2", name: "Old", createdAt: 2 } }, map: { a: { folderId: "f1", at: 1 }, b: { folderId: null, at: 2 }, z: { folderId: "f2", at: 3 } } };
  const local = { folders: {}, map: { c: { folderId: null, at: 9 } } };
  const m = F.mergeFavoritesFromBackup(local, remote, new Set(["a", "b", "c"]));
  assert.deepEqual(Object.keys(m.map).sort(), ["c", "z"]); // a,b exist here and were not hearted here -> stay as they are; z is new -> restored
  assert.deepEqual(Object.keys(m.folders), ["f2"]); // only the folder z needs
  // a reader who removed every heart (empty but present list) is also the truth
  const none = F.mergeFavoritesFromBackup({ folders: {}, map: {} }, remote, new Set(["a", "b"]));
  assert.deepEqual(Object.keys(none.map), ["z"]);
  assert.equal(F.countFavoritesToRestore(local, remote, new Set(["a", "b", "c"])), 2);
  assert.equal(F.countFavoritesToRestore(local, null, new Set()), 0);
});

test("when duplicate saved copies are merged, the favourite follows the word to the surviving copy", () => {
  let f = F.createFolder(F.emptyFavorites(), "Food", "f1", 1).fav;
  f = F.setFavoriteFolder(f, "newCopy", "f1", 5); // favourite sat on the copy that gets dropped
  const r = F.redirectFavorites(f, { newCopy: "oldCopy" });
  assert.equal(F.isFavorite(r, "newCopy"), false);
  assert.equal(F.isFavorite(r, "oldCopy"), true);
  assert.equal(F.favoriteFolderId(r, "oldCopy"), "f1");
  // both copies favourited: the more recent one decides the folder, and there is only one entry afterwards
  let g = F.setFavoriteFolder(F.setFavoriteFolder(F.emptyFavorites(), "oldCopy", null, 1), "newCopy", null, 9);
  g = F.createFolder(g, "A", "fa", 2).fav;
  g = F.setFavoriteFolder(g, "newCopy", "fa", 9);
  const r2 = F.redirectFavorites(g, { newCopy: "oldCopy" });
  assert.deepEqual(Object.keys(r2.map), ["oldCopy"]);
  assert.equal(F.favoriteFolderId(r2, "oldCopy"), "fa");
  // nothing to redirect -> same object back
  assert.equal(F.redirectFavorites(f, {}), f);
});
