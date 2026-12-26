// The words of a track, from LRCLIB through the app (lyrics.rs), and kept in
// localStorage so the same song twice costs nothing the second time.
//
// Two caches: the lyrics themselves, by artist + title + length, and the tracks
// LRCLIB had nothing for, so a missing song is not asked about again and again
// on every play. Both are trimmed: a lyrics entry is a few KB and the store is
// a few MB, but a library played for months would find its way out of it.

import { Bridge, type LyricsAnswer } from "../core/bridge";
import { cacheKey, readSong, type Song } from "./lrc";
import { siteName, songVerdict } from "./song";

// v5: an ordinary browser video used to keep the words of any record with a
// similar name, so what was kept before is asked again under the stricter check.
// v4: a video's title carries the game's album after a pipe — "Maria-n : Call my
// name, Again | GODDESS OF VICTORY: NIKKE OST" — and the asker used to search
// that tail, so the album's own title theme was kept in its place for as long as
// the entry lived. The old entries are dropped once, so every song is asked
// again with the question that asks about its own name.
const KEY = "miku.lyrics.cache.v5";
const MISS_KEY = "miku.lyrics.misses.v5";
try {
  for (const old of ["miku.lyrics.cache", "miku.lyrics.cache.v2", "miku.lyrics.cache.v3", "miku.lyrics.cache.v4"]) {
    globalThis.localStorage?.removeItem(old);
  }
  for (const old of ["miku.lyrics.misses", "miku.lyrics.misses.v2", "miku.lyrics.misses.v3", "miku.lyrics.misses.v4"]) {
    globalThis.localStorage?.removeItem(old);
  }
} catch {
  // Storage refused: nothing old to drop.
}
/** Songs kept: about a long album, which is more than a night of listening. */
const MAX_SONGS = 200;
const MAX_MISSES = 300;
/** Longer than any lyric's needs; a song is a few KB of text. */
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** What a track is asked about by; `id` and `source` say what kind it is. */
interface Asked {
  artist: string;
  title: string;
  album: string;
  duration: number;
  id?: string;
  source?: string | null;
}

interface Entry {
  /** The LRC text, when LRCLIB had timing for it. */
  synced: string | null;
  /** The words without timing. */
  plain: string | null;
  /** NetEase's word-timed lines (yrc), when it had them. */
  words?: string | null;
  /** When it was stored, so the oldest go first. */
  at: number;
}

type Store = Record<string, Entry>;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or refused: the next play asks again, which is only slow.
  }
}

/** The parsed stores, kept in memory: a lookup used to re-parse the whole
 *  blob (a few MB at the cap) on every song. Writes go straight through; a
 *  storage event — another window's write, such as Settings clearing the
 *  cache on a source change — drops the copy so the change is seen at once. */
let store: Store | null = null;
let misses: Misses | null = null;
globalThis.addEventListener?.("storage", (e) => {
  const ev = e as StorageEvent;
  if (ev.key === KEY) store = null;
  if (ev.key === MISS_KEY) misses = null;
});

/** The songs remembered, newest last, trimmed to MAX_SONGS. */
function loadStore(): Store {
  if (!store) {
    const kept: Store = {};
    let swept = false;
    for (const [key, entry] of Object.entries(read<Store>(KEY, {}))) {
      if (junkKey(key)) swept = true;
      else kept[key] = entry;
    }
    if (swept) write(KEY, kept);
    store = kept;
    const keys = Object.keys(store);
    if (keys.length > MAX_SONGS) {
      keys.sort((a, b) => (store![a].at ?? 0) - (store![b].at ?? 0));
      const trimmed: Store = {};
      for (const k of keys.slice(-MAX_SONGS)) trimmed[k] = store![k];
      store = trimmed;
    }
  }
  return store;
}

/** The songs LRCLIB had nothing for, by cache key, with when we looked. */
type Misses = Record<string, number>;

function missed(key: string): boolean {
  misses ??= read<Misses>(MISS_KEY, {});
  const at = misses[key];
  return typeof at === "number" && Date.now() - at < MISS_TTL_MS;
}

function rememberMiss(key: string) {
  misses ??= read<Misses>(MISS_KEY, {});
  misses[key] = Date.now();
  const keys = Object.keys(misses);
  if (keys.length > MAX_MISSES) {
    keys.sort((a, b) => misses![a] - misses![b]);
    for (const k of keys.slice(0, keys.length - MAX_MISSES)) delete misses![k];
  }
  write(MISS_KEY, misses);
}

// ── The user's own choice (Change lyrics) ────────────────────────────────────

/** Apart from the cache, and never versioned with it: a choice is not an answer to re-ask. */
const PICKS_KEY = "miku.lyrics.picks";
/** shortcut: the oldest choices go after this many; raise it if anybody gets there. */
const MAX_PICKS = 500;

type Words = Pick<Entry, "synced" | "plain" | "words">;
export type LyricsChoice =
  | { type: "preview"; key: string; words: Words }
  | { type: "save"; key: string; words: Words }
  | { type: "auto"; key: string }
  | { type: "cancel" };

let picks: Store | null = null;
/** Words being tried on, not saved: the window is still open. */
let preview: { key: string; words: Words } | null = null;
globalThis.addEventListener?.("storage", (e) => {
  if ((e as StorageEvent).key === PICKS_KEY) picks = null;
});

const loadPicks = () => (picks ??= read<Store>(PICKS_KEY, {}));

/** Takes in what the window decided, here or in another surface's window. */
export function applyChoice(choice: LyricsChoice) {
  preview = choice.type === "preview" ? { key: choice.key, words: choice.words } : null;
  if (choice.type === "save") {
    const all = loadPicks();
    all[choice.key] = { ...choice.words, at: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > MAX_PICKS) delete all[keys.sort((a, b) => all[a].at - all[b].at)[0]];
  } else if (choice.type === "auto") delete loadPicks()[choice.key];
}

/** `applyChoice`, and kept on disk. Only the window that made the choice calls it. */
export function keepChoice(choice: Extract<LyricsChoice, { type: "save" | "auto" }>) {
  picks = null;
  applyChoice(choice);
  write(PICKS_KEY, loadPicks());
}

const chosen = (key: string): Words | undefined => (preview?.key === key ? preview.words : loadPicks()[key]);

/** Whether the user's own words stand for this track (saved or being tried). */
export function hasChoice(track: { artist: string; title: string; duration: number }): boolean {
  return !!chosen(cacheKey(track));
}

/** Whether a choice is saved for this track. */
export function hasPick(track: { artist: string; title: string; duration: number }): boolean {
  return !!loadPicks()[cacheKey(track)];
}

/** The words the track wears, as text: the choice, or what was found by itself. */
export function usedWords(track: { artist: string; title: string; duration: number }): Words | null {
  return chosen(cacheKey(track)) ?? loadStore()[cacheKey(track)] ?? null;
}

/** A song already known, without asking anybody. */
export function cachedSong(track: { artist: string; title: string; duration: number }): Song | null {
  const entry = usedWords(track);
  if (!entry) return null;
  const song = readSong(entry.synced, entry.plain, entry.words);
  return song.timed.length || song.plain.length ? song : null;
}

/**
 * Whether a key was stored from a browser's document title: "(451) YouTube" with
 * nobody named as its singer. A search answered that name with another record's
 * words — a rap song called "YouTube" is the one that reached a user's screen —
 * and such an entry hands those words back for as long as it lives, so it is
 * swept out when the cache is read, and never written again.
 */
function junkKey(key: string): boolean {
  const [artist, title] = key.split("|");
  // A title that opens with a tab's badge — "(451) YouTube" — is a page naming
  // itself, whatever artist the report carried.
  if (/^\(\d+\)/.test((title ?? "").trim())) return true;
  return !(artist ?? "").trim() && siteName(title);
}

/** Lower-case words only, padded so a name is found whole. */
const words = (s: string) => ` ${s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;

function mentions(text: string, name: string): boolean {
  const wanted = words(name).trim();
  if (!wanted) return false;
  // CJK and Hangul run into their neighbours: no spaces to stand between.
  return /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/.test(wanted) ? text.includes(wanted) : text.includes(` ${wanted} `);
}

/** A video's title and channel name both the record's song and one of its singers. */
function namesVideo(record: { trackName: string; artistName: string }, track: { artist: string; title: string }): boolean {
  if (!mentions(words(track.title), record.trackName.replace(/[([（【].*?[)\]）】]/g, ""))) return false;
  const credit = words(`${track.title} ${track.artist}`);
  const channel = words(track.artist).replaceAll(" ", "");
  return record.artistName.split(/[,&;\/、]|\s(?:feat|ft|x)\.?\s/i).some((singer) => {
    const squashed = words(singer).replaceAll(" ", "");
    // A channel writes "TaylorSwiftOfficial" in one word.
    return mentions(credit, singer) || (squashed.length >= 4 && channel.includes(squashed));
  });
}

/**
 * Whether an answer's own record can be this track. A record that names nobody
 * as its singer leaves the length as the only thing to check it against — which
 * is how a browser reports a page: its document title, no artist, and word for
 * word whatever a search offered for that name.
 */
function recordFits(track: Asked, res: LyricsAnswer | null): boolean {
  const record = res?.record;
  const near = typeof record?.duration === "number" && Math.abs(record.duration - track.duration) <= 3;
  // A browser track with nothing but a song's length is any video at all: only
  // LRCLIB's exact match, or a record matching title, singer and length, counts.
  if (songVerdict({ ...track, id: track.id ?? "" }) === "browser-length") {
    return !!res?.exact || (near && namesVideo(record!, track));
  }
  // An exact match is LRCLIB's own word for it, and a record chosen with a
  // singer's credit has already been checked against the artist.
  if (!record || res?.exact || (track.artist ?? "").trim()) return true;
  return near;
}

/** Whether this track was asked about recently and had no words. */
export function knownMissing(track: { artist: string; title: string; duration: number }): boolean {
  return !hasChoice(track) && missed(cacheKey(track));
}

/**
 * The words of `track`, from the cache or from LRCLIB. Resolves with an empty
 * song when there are none — a track LRCLIB does not know is ordinary, not an
 * error — and only rejects when the app itself could not be reached.
 */
export async function fetchSong(track: Asked): Promise<Song> {
  const hit = cachedSong(track);
  if (hit) return hit;
  const key = cacheKey(track);
  if (missed(key) || junkKey(key)) return { timed: [], plain: [] };
  if (!track.title.trim()) return { timed: [], plain: [] };

  // The whole credit line, not just its first name: Rust needs it to tell a
  // record that names this very song from one by a cover artist, and a duet's
  // credit is the artist plus their guests.
  const res = await Bridge.lyricsFetch(track.artist, track.title, track.album, track.duration);
  // `null` is both "no window to answer" and "nothing found": either way, no words.
  const song = recordFits(track, res) ? readSong(res?.synced, res?.plain, res?.words) : { timed: [], plain: [] };
  if (!song.timed.length && !song.plain.length) {
    // The service being busy is not the same as the song having no words: only
    // a real "no such track" is worth remembering, or a busy minute would hide
    // this song for a week.
    if (!res?.busy) rememberMiss(key);
    return song;
  }
  const store = loadStore();
  store[key] = { synced: res?.synced ?? null, plain: res?.plain ?? null, words: res?.words ?? null, at: Date.now() };
  write(KEY, store);
  return song;
}

/** Forgets everything: a change of source in Settings asks every song again. */
export function clearCache() {
  store = {};
  misses = {};
  write(KEY, {});
  write(MISS_KEY, {});
}
