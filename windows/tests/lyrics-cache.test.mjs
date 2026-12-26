// What the lyrics cache keeps, and what it refuses to show. A browser that never
// set its media session reports the page's document title and no artist at all,
// and the words a search handed back for that name belong to another song: they
// are swept out of the cache, never asked again, and never shown.

import { test } from "node:test";
import assert from "node:assert/strict";

/** A localStorage with enough of it to read back what was written. */
const items = new Map();
globalThis.localStorage = {
  getItem: (k) => (items.has(k) ? items.get(k) : null),
  setItem: (k, v) => void items.set(k, String(v)),
  removeItem: (k) => void items.delete(k),
};

/** A song's lines as the store keeps them, from LRC text. */
const entry = (synced, at) => ({ synced, plain: null, at });

// The shape the bug left on a machine: a rap record's words under a tab title,
// with nobody named as its singer, kept beside an honest one. "(186) YouTube" is
// the document title of a tab with a hundred notifications waiting.
const RAP = "[00:02] (Yeah) coupe got no roof (coupe), coupe got no roof";
const KEY = "miku.lyrics.cache.v5";
// An older build's store: nothing in it is trusted, whatever its key looks like.
items.set("miku.lyrics.cache.v3", JSON.stringify({ "somebody|some song|200": entry(RAP, 1) }));
items.set(
  KEY,
  JSON.stringify({
    "|(186) youtube|196": entry(RAP, 1),
    "wuthering impact|(451) youtube|196": entry(RAP, 2),
    "yxelixi|when snow melts into spring|292": entry("[00:21] Moon's casting a shadow", 3),
  }),
);

const { Bridge } = await import("../src/core/bridge.ts");
const { cachedSong, fetchSong, knownMissing } = await import("../src/lyrics/fetch.ts");

test("words kept for a browser's document title are swept out of the cache", () => {
  // Reading the cache at all drops the entry an older build wrote, and the tab
  // it belonged to is left with nothing to show.
  assert.equal(cachedSong({ artist: "", title: "(186) YouTube", duration: 196 }), null);
  // The same entry with a channel's name beside it: "(451)" is a tab's badge,
  // not a song's title, whatever the report said the artist was.
  assert.equal(cachedSong({ artist: "Wuthering Impact", title: "(451) YouTube", duration: 196 }), null);
  assert.deepEqual(Object.keys(JSON.parse(items.get(KEY))), ["yxelixi|when snow melts into spring|292"]);
  // The honest entry is untouched.
  const song = cachedSong({ artist: "yxelixi", title: "when snow melts into spring", duration: 292 });
  assert.equal(song.timed.length, 1);
});

test("a page that names only its site is never asked about", async (t) => {
  const asked = t.mock.method(Bridge, "lyricsFetch", async () => {
    throw new Error("asked about a tab title");
  });
  for (const title of ["(451) YouTube", "YouTube", "(9) YouTube Music", "Shorts"]) {
    const song = await fetchSong({ artist: "", title, album: "", duration: 196 });
    assert.deepEqual(song, { timed: [], plain: [] }, title);
  }
  assert.equal(asked.mock.callCount(), 0);
});

test("a record of another length is another song's words", async (t) => {
  // The shape of the wrong answer: a search offered a rap record that names
  // "the song", nobody is credited, and its length is the only thing to check.
  t.mock.method(Bridge, "lyricsFetch", async () => ({
    synced: RAP,
    plain: null,
    exact: false,
    record: { trackName: "Bluetooth", artistName: "Some Rapper", duration: 196 },
  }));
  // A three-minute video: nothing to show, and nothing asked about again for it.
  const video = { artist: "", title: "Bluetooth", album: "", duration: 180 };
  assert.deepEqual(await fetchSong(video), { timed: [], plain: [] });
  assert.equal(knownMissing(video), true);
  // A record that plays as long as the track does is the track.
  const song = await fetchSong({ artist: "", title: "Bluetooth", album: "", duration: 196 });
  assert.equal(song.timed.length, 1);
});

test("a record with a singer's credit is not checked against its length", async (t) => {
  // A player that names the song has said who sings it, and a video edit a few
  // seconds longer than the record is no reason to throw its words away.
  t.mock.method(Bridge, "lyricsFetch", async () => ({
    synced: "[00:12] words",
    plain: null,
    exact: false,
    record: { trackName: "Song", artistName: "Some Rapper", duration: 205 },
  }));
  const song = await fetchSong({ artist: "Some Rapper", title: "Song", album: "", duration: 200 });
  assert.equal(song.timed.length, 1);
});

test("an exact match needs no record to vouch for it", async (t) => {
  t.mock.method(Bridge, "lyricsFetch", async () => ({ synced: "[00:12] words", plain: null, exact: true }));
  const song = await fetchSong({ artist: "", title: "Nuvole Bianche", album: "", duration: 240 });
  assert.equal(song.timed.length, 1);
});

test("an ordinary browser video needs title, singer and length to match", async (t) => {
  let record;
  t.mock.method(Bridge, "lyricsFetch", async () => ({ synced: "[00:12] words", plain: null, exact: false, record }));
  const video = (title) => ({ artist: "Daily Channel", title, album: "", duration: 200, source: "chrome.exe", id: "x" });
  // A similar name only: another singer's song, however close the length.
  record = { trackName: "Morning", artistName: "Some Band", duration: 200 };
  assert.deepEqual(await fetchSong(video("My Morning routine")), { timed: [], plain: [] });
  // The singer is named but the length is another cut's.
  record = { trackName: "Morning", artistName: "Some Band", duration: 260 };
  assert.deepEqual(await fetchSong(video("Some Band - Morning")), { timed: [], plain: [] });
  // The right singer, another song.
  record = { trackName: "Evening", artistName: "Some Band", duration: 200 };
  assert.deepEqual(await fetchSong(video("Some Band - Noon")), { timed: [], plain: [] });
  record = { trackName: "Dawn (Remastered)", artistName: "Some Band feat. Guest", duration: 201 };
  assert.equal((await fetchSong(video("Some Band - Dawn"))).timed.length, 1);
  record = { trackName: "夜明け", artistName: "バンド", duration: 200 };
  assert.equal((await fetchSong(video("バンド「夜明け」"))).timed.length, 1);
  record = { trackName: "Dusk", artistName: "Some Band", duration: 200 };
  assert.equal((await fetchSong({ ...video("Dusk"), artist: "SomeBandOfficial" })).timed.length, 1);
});
