import { test } from "node:test";
import assert from "node:assert/strict";
import { arrange, merge } from "../src/finder/model.ts";
import { applyChoice, cachedSong, clearCache, hasChoice, hasPick, keepChoice, knownMissing, usedWords } from "../src/lyrics/fetch.ts";
import { cacheKey } from "../src/lyrics/lrc.ts";

const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k), clear: () => kept.clear() };

const song = { title: "Lagu", artist: "Miku Demo", album: "Contoh", duration: 64 };
const hit = (id, more = {}) => ({ id, title: "Lagu", artist: "Miku Demo", album: "Contoh", duration: 64, synced: `[00:01.00] ${id}`, plain: null, ...more });

test("results fall into match, other versions and other artists, nearest length first", () => {
  const groups = arrange([
    hit("other", { artist: "Grup Lain" }),
    hit("live", { album: "Konser", duration: 101 }),
    hit("near", { album: "B", duration: 67 }),
    hit("exact"),
    hit("duet", { artist: "Miku Demo feat. Someone", album: "C", duration: 65 }),
  ], song, null);
  assert.deepEqual(groups.map((g) => [g.group, g.items.map((f) => f.id)]),
    [["match", ["exact", "duet", "near"]], ["version", ["live"]], ["other", ["other"]]]);
});

test("with no song there is one list; with no artist the title vouches", () => {
  assert.equal(arrange([hit("a")], null, null)[0].group, null);
  const browser = { title: "Miku Demo - Lagu (MV)", artist: "", album: "", duration: 0 };
  assert.equal(arrange([hit("a")], browser, null)[0].group, "match");
});

test("twins are one card: the one in use, else the timed one", () => {
  const plain = hit("plain", { synced: null, plain: "la" });
  const timed = hit("timed", { duration: 65 });
  assert.deepEqual(merge([plain, timed], null).map((f) => f.id), ["timed"]);
  assert.deepEqual(merge([timed, plain], { synced: null, plain: "la" }).map((f) => f.id), ["plain"]);
  assert.equal(merge([timed, hit("x", { album: "Lain" })], null).length, 2);
});

test("a saved choice beats the search, survives a cleared cache and can be given up", () => {
  localStorage.clear();
  const key = cacheKey(song);
  localStorage.setItem("miku.lyrics.misses.v5", JSON.stringify({ [key]: Date.now() }));
  keepChoice({ type: "save", key, words: { synced: "[00:01.00] mine", plain: null } });
  assert.equal(knownMissing(song), false);
  clearCache();
  assert.equal(cachedSong(song).timed[0].text, "mine");
  assert.match(localStorage.getItem("miku.lyrics.picks"), /mine/);
  assert.equal(hasChoice({ ...song, title: "Lain" }), false, "another song is not given these words");
  keepChoice({ type: "auto", key });
  assert.equal(cachedSong(song), null);
  assert.equal(hasPick(song), false);
});

test("a preview is worn until cancelled and is never saved", () => {
  localStorage.clear();
  const key = cacheKey(song);
  keepChoice({ type: "save", key, words: { synced: "[00:01.00] saved", plain: null } });
  applyChoice({ type: "preview", key, words: { synced: null, plain: "tried" } });
  assert.equal(usedWords(song).plain, "tried");
  assert.equal(hasChoice({ ...song, title: "Next" }), false, "the next song does not wear it");
  applyChoice({ type: "cancel" });
  assert.equal(usedWords(song).synced, "[00:01.00] saved");
  assert.doesNotMatch(localStorage.getItem("miku.lyrics.picks"), /tried/);
  keepChoice({ type: "auto", key });
});
