// What the Change lyrics window makes of a search: twins merged, the rest put in
// the mockup's three groups. No DOM here (tests/finder.test.mjs).

export interface Found {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number | null;
  synced: string | null;
  plain: string | null;
  words?: string | null;
}

export interface Playing {
  title: string;
  artist: string;
  album: string;
  duration: number;
}

export interface Words {
  synced: string | null;
  plain: string | null;
  words?: string | null;
}

export type Group = "match" | "version" | "other";

/** How far a record's length may be from the song's and still be that recording. */
const NEAR_S = 3.5;

export const bare = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "");

/** The first name of a credit line: "A, B & C" and "A feat. B" are A's. */
const lead = (artist: string) => bare(artist.split(/[,&;\/、]|\s(?:feat|ft|featuring|x)\.?\s/i)[0] ?? "");

export function sameArtist(record: string, playing: Playing): boolean {
  const name = lead(record);
  if (!name) return false;
  // A browser often names nobody: the singer is then in the title, if anywhere.
  return playing.artist.trim() ? name === lead(playing.artist) : name.length > 1 && bare(playing.title).includes(name);
}

export function lengthFits(duration: number | null, playing: Playing): boolean {
  return !playing.duration || (duration != null && Math.abs(duration - playing.duration) <= NEAR_S);
}

export function groupOf(found: Found, playing: Playing): Group {
  if (!sameArtist(found.artist, playing)) return "other";
  return lengthFits(found.duration, playing) ? "match" : "version";
}

/** Whether these are the words the song is wearing now. */
export function isUsed(found: Found, used: Words | null): boolean {
  if (!used) return false;
  const same = (a?: string | null, b?: string | null) => !!a && !!b && a.trim() === b.trim();
  return used.synced ? same(found.synced, used.synced) : same(found.plain, used.plain);
}

const timed = (f: Found) => !!(f.synced || f.words);

/** One card per record: same names and length. The one in use wins, then the timed one. */
export function merge(all: Found[], used: Words | null): Found[] {
  const rank = (f: Found) => (isUsed(f, used) ? 2 : 0) + (timed(f) ? 1 : 0);
  const out: Found[] = [];
  for (const found of all) {
    const at = out.findIndex((kept) =>
      bare(kept.title) === bare(found.title) && bare(kept.artist) === bare(found.artist) &&
      bare(kept.album) === bare(found.album) && Math.abs((kept.duration ?? 0) - (found.duration ?? 0)) <= 2);
    if (at < 0) out.push(found);
    else if (rank(found) > rank(out[at])) out[at] = found;
  }
  return out;
}

/** The results in reading order, each with its group; the nearest length first in a group. */
export function arrange(all: Found[], playing: Playing | null, used: Words | null): { group: Group | null; items: Found[] }[] {
  const merged = merge(all, used);
  if (!playing) return merged.length ? [{ group: null, items: merged }] : [];
  const gap = (f: Found) => (f.duration == null || !playing.duration ? Number.MAX_VALUE : Math.abs(f.duration - playing.duration));
  return (["match", "version", "other"] as const)
    .map((group) => ({ group, items: merged.filter((f) => groupOf(f, playing) === group).sort((a, b) => gap(a) - gap(b)) }))
    .filter((g) => g.items.length);
}
