// The Change lyrics window (lyrics-find.html), as drawn in
// dev/lyrics-change-final-mockup.html. A click tries a record on in the island
// or the floating card; "Use" keeps it for this song; anything else gives the
// song its own words back. Text from the services is only ever text.

import "./finder.css";
import { Bridge, emitToAll, onEvent } from "../core/bridge";
import { Spotify, currentArtwork, isAd, type SpotifyState } from "../core/spotify";
import { State, mikuStill, type Settings } from "../core/state";
import { isRtl, resolveLanguage, setLanguage, systemLanguages, t } from "../i18n/i18n";
import { cacheKey, readSong } from "../lyrics/lrc";
import { hasPick, keepChoice, usedWords, type LyricsChoice } from "../lyrics/fetch";
import { CHIBI_H, CHIBI_W, drawChibi, type ChibiPose } from "../mochi/chibi";
import { parseVariant, resolveVariantNow } from "../mochi/wardrobe";
import { watchSkin } from "../theme/sync";
import { h, svg } from "../views/dom";
import { ICONS } from "../views/icons";
import { arrange, isUsed, lengthFits, sameArtist, bare, type Found, type Group, type Words } from "./model";

type Song = NonNullable<SpotifyState["track"]>;

const GROUPS: Record<Group, () => [string, string]> = {
  match: () => [t("Match"), t("Same artist, length fits")],
  version: () => [t("Other versions"), t("Same artist, another length")],
  other: () => [t("Other artists"), t("A different artist name")],
};

let song: Song | null = null;
let songKey = "";
/** The words the song wore when the window looked, without any try-on. */
let used: Words | null = null;
let hits: Found[] = [];
let shownGroups: ReturnType<typeof arrange> = [];
let selected = -1;
/** Picked by hand since the last search: Enter then means "use", not "search". */
let moved = false;
/** Bumped for every search: an older answer never replaces a newer one. */
let asked = 0;
let timer: number | undefined;
let open = false;
/** Canvases Miku is drawn on, with her pose. */
const chibis = new Map<HTMLCanvasElement, ChibiPose>();
const covers = new Map<string, Promise<string | null>>();

const input = h("input", { type: "text", spellcheck: "false", autocomplete: "off", role: "combobox", "aria-expanded": "true", "aria-controls": "hits", maxlength: "200" }) as HTMLInputElement;
const clear = h("button", { type: "button", class: "icon" }, svg(ICONS.xmark, 12));
const playing = h("div", { class: "playing" });
const stage = h("div", { class: "stage" });
const auto = h("button", { type: "button", class: "auto" });
const cancel = h("button", { type: "button" });
const yes = h("button", { type: "button", class: "yes" });
document.body.append(
  h("div", { class: "box" }, svg(ICONS.magnifier, 16), input, clear),
  playing,
  stage,
  h("div", { class: "foot" }, auto, cancel, yes),
);

const clock = (s: number) => `${Math.floor(Math.round(s) / 60)}:${String(Math.round(s) % 60).padStart(2, "0")}`;

function relabel() {
  document.documentElement.dir = isRtl() ? "rtl" : "ltr";
  document.title = t("Change lyrics");
  input.placeholder = t("Search by title or artist");
  input.setAttribute("aria-label", input.placeholder);
  clear.title = t("Clear the text");
  clear.setAttribute("aria-label", clear.title);
  auto.textContent = t("Back to automatic");
  cancel.textContent = t("Cancel");
  yes.textContent = t("Use");
}

// ── Covers ────────────────────────────────────────────────────────────────

function chibi(pose: ChibiPose): HTMLCanvasElement {
  const canvas = h("canvas", { "aria-hidden": "true" }) as HTMLCanvasElement;
  chibis.set(canvas, pose);
  return canvas;
}

/** A square that keeps its place: waiting, the picture, or Miku standing in. */
function cover(artist: string, album: string, title: string, own: string | null = null): HTMLElement {
  const box = h("div", { class: "cover wait", "aria-hidden": "true" });
  const show = (url: string | null) => {
    box.classList.remove("wait");
    box.replaceChildren(...(url
      ? [h("img", { src: url, alt: "" })]
      : [chibi("idle"), h("p", {}, t("No cover"))]));
  };
  if (own) show(own);
  else {
    const key = [artist, album || title].join("\u0000");
    let answer = covers.get(key);
    if (!answer) covers.set(key, (answer = Bridge.lyricsCover(artist, album, title)));
    void answer.then(show);
  }
  return box;
}

// ── The song on air ───────────────────────────────────────────────────────

function drawPlaying() {
  playing.replaceChildren();
  if (!song) {
    playing.append(h("p", { class: "nothing" }, t("Nothing is playing. You can still search, but words can't be put on a song.")));
    return;
  }
  const fact = (label: string, value: string) => h("span", {}, h("span", {}, label), value);
  const miku = chibi("singing");
  miku.className = "miku";
  playing.append(
    cover(song.artist, song.album, song.title, currentArtwork(Spotify.state)),
    h("div", { class: "what" },
      h("h3", {}, h("span", {}, t("Now playing")), song.title),
      h("div", { class: "facts" },
        ...(song.artist ? [fact(t("Artist"), song.artist)] : []),
        ...(song.album ? [fact(t("Album"), song.album)] : []),
        ...(song.duration ? [fact(t("Duration"), clock(song.duration))] : []))),
    miku,
  );
}

// ── The results ───────────────────────────────────────────────────────────

/** A check or a "not equal" sign with its word; a small window keeps the sign. */
function mark(same: boolean, text: string) {
  const sign = svg(same ? "m5 12.5 4.5 4.5L19 7.5" : "M5 9h14M5 15h14M16 4 8 20", 12, { stroke: 2.6 });
  return h("span", { class: `mark ${same ? "same" : "far"}`, role: "img", title: text, "aria-label": text }, sign, h("span", {}, text));
}

function field(label: string, value: string, same?: boolean, words?: [string, string]) {
  return h("div", { class: "field" },
    h("span", {}, label),
    value ? h("div", {}, value) : h("div", { class: "unknown" }, t("No data")),
    ...(value && same !== undefined && words ? [mark(same, same ? words[0] : words[1])] : []));
}

function card(found: Found, n: number): HTMLElement {
  const words = readSong(found.synced, found.plain, found.words);
  const lines = (words.timed.length ? words.timed.map((l) => l.text) : words.plain).filter((l) => l.trim()).slice(0, 3);
  const gap = song?.duration && found.duration != null ? Math.round(found.duration - song.duration) : 0;
  const length = found.duration == null ? "" : clock(found.duration) + (gap ? ` (${gap > 0 ? "+" : "−"}${t("{seconds} s", { seconds: Math.abs(gap) })})` : "");
  const equal: [string, string] = [t("Same"), t("Different")];
  const el = h("div", { class: "card", role: "option", id: `hit-${n}` },
    h("div", { class: "top" },
      cover(found.artist, found.album, found.title),
      h("div", {},
        h("h3", {}, found.title),
        h("div", { class: "tags" },
          h("span", { class: "timing" }, words.timed.length ? t("Follows the song") : t("Plain text")),
          ...(isUsed(found, used) ? [h("span", { class: "used" }, t("In use"))] : [])))),
    field(t("Artist"), found.artist, song ? sameArtist(found.artist, song) : undefined, equal),
    field(t("Album"), found.album, song?.album ? bare(found.album) === bare(song.album) : undefined, equal),
    field(t("Duration"), length, song?.duration ? lengthFits(found.duration, song) : undefined, [t("Fits"), t("Different")]),
    h("div", { class: "lyr" }, ...lines.map((line) => h("p", {}, line))));
  el.addEventListener("click", () => {
    moved = true;
    select(n);
    input.focus({ preventScroll: true });
  });
  el.addEventListener("dblclick", () => use());
  return el;
}

function drawResults() {
  let n = 0;
  const list = h("div", { class: "scroll groups", id: "hits", role: "listbox", "aria-label": t("Search results") });
  list.style.setProperty("--n", String(shownGroups.length));
  for (const { group, items } of shownGroups) {
    const [name, why] = group ? GROUPS[group]() : [t("Search results"), ""];
    list.append(h("section", { class: shownGroups.length === 1 ? "alone" : "", role: "group", "aria-label": why ? `${name}: ${why}` : name },
      h("header", {}, h("b", {}, `${name} (${items.length})`), why),
      ...items.map((found) => card(found, n++))));
  }
  if (song) {
    const empty = (Object.keys(GROUPS) as Group[]).filter((g) => !shownGroups.some((s) => s.group === g));
    if (empty.length) list.append(h("p", { class: "none" }, t("No results in: {groups}.", { groups: empty.map((g) => GROUPS[g]()[0]).join(", ") })));
  }
  stage.replaceChildren(list);
}

/** Miku and one sentence: waiting, nothing to show, or no way through. */
function say(pose: ChibiPose, text: string, retry = false) {
  hits = [];
  selected = -1;
  const more = h("button", { type: "button" }, t("Try again"));
  more.addEventListener("click", () => {
    input.focus({ preventScroll: true });
    void ask();
  });
  stage.replaceChildren(h("div", { class: "state", role: "status" }, chibi(pose), h("div", {}, text, ...(retry ? [more] : []))));
  settle();
}

function settle() {
  yes.disabled = !song || selected < 0 || isUsed(hits[selected], used);
  auto.hidden = !song || !hasPick(song);
  stage.querySelectorAll('[role="option"]').forEach((e) => e.setAttribute("aria-selected", String(e.id === `hit-${selected}`)));
  if (selected >= 0) input.setAttribute("aria-activedescendant", `hit-${selected}`);
  else input.removeAttribute("aria-activedescendant");
}

// ── Choosing ──────────────────────────────────────────────────────────────

const tell = (choice: LyricsChoice) => void emitToAll("lyrics-choice", choice);
const wordsOf = (f: Found): Words => ({ synced: f.synced, plain: f.plain, words: f.words ?? null });

function select(n: number) {
  selected = n;
  settle();
  const el = document.getElementById(`hit-${n}`);
  el?.scrollIntoView({ block: "nearest" });
  if (!song) return;
  tell(isUsed(hits[n], used) ? { type: "cancel" } : { type: "preview", key: songKey, words: wordsOf(hits[n]) });
}

function close() {
  tell({ type: "cancel" });
  void Bridge.finderClose();
}

/** The words go to the song the window is showing, never to the one after it. */
function use() {
  if (yes.disabled || !song) return;
  const choice = { type: "save", key: songKey, words: wordsOf(hits[selected]) } as const;
  keepChoice(choice);
  tell(choice);
  void Bridge.finderClose();
}

// ── Searching ─────────────────────────────────────────────────────────────

async function ask() {
  window.clearTimeout(timer);
  const mine = ++asked;
  const query = input.value.trim();
  clear.hidden = !input.value;
  moved = false;
  if (!query) return say("idle", t("Write a song title or an artist."));
  say("searching", t("Searching for lyrics…"));
  try {
    const answer = await Bridge.lyricsSearch(query, song?.duration ?? 0);
    if (mine !== asked) return;
    shownGroups = arrange(answer, song, used);
    hits = shownGroups.flatMap((g) => g.items);
    if (!hits.length) return say("question", t("Nothing found. Try the title alone, without the artist."));
    selected = hits.findIndex((f) => isUsed(f, used));
    drawResults();
    settle();
    document.getElementById(`hit-${selected}`)?.scrollIntoView({ block: "nearest" });
  } catch {
    if (mine === asked) say("error", t("The lyrics service can't be reached or is busy."), true);
  }
}

// ── Opening, and the player moving on ─────────────────────────────────────

function current(): Song | null {
  const s = Spotify.state;
  return s.running && s.track && !isAd(s.track) ? s.track : null;
}

/** Shows the song on air and searches for it. */
function follow() {
  song = current();
  songKey = song ? cacheKey(song) : "";
  used = song ? usedWords(song) : null;
  input.value = song ? [song.title, song.artist].filter(Boolean).join(" ") : "";
  chibis.clear();
  drawPlaying();
  input.focus({ preventScroll: true });
  input.select();
  void ask();
}

async function show(on: boolean) {
  open = on;
  asked++;
  window.clearTimeout(timer);
  covers.clear();
  if (!on) {
    chibis.clear();
    stage.replaceChildren();
    return;
  }
  const state = await Bridge.spotifyRefresh();
  if (state) Spotify.state = state;
  follow();
  requestAnimationFrame(frame);
}

function onPlayer(state: SpotifyState) {
  Spotify.state = state;
  if (!open) return;
  const now = current();
  if ((now ? cacheKey(now) : "") === songKey) return;
  // Another song: the try-on ends here, and nothing is kept for either.
  tell({ type: "cancel" });
  follow();
}

// ── Miku ──────────────────────────────────────────────────────────────────

let last = 0;
function frame(now: number) {
  if (!open) return;
  // 30 a second is plenty for her, and the covers' canvases are many.
  if (now - last > 30) {
    last = now;
    const variant = resolveVariantNow(parseVariant(State.settings.mikuVariant));
    const moving = !mikuStill();
    for (const [canvas, pose] of chibis) {
      if (!canvas.isConnected) continue;
      const z = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * z);
      const ht = Math.round(canvas.clientHeight * z);
      const x = w && ht ? canvas.getContext("2d") : null;
      if (!x) continue;
      canvas.width = w;
      canvas.height = ht;
      const scale = Math.min(w / CHIBI_W, ht / CHIBI_H);
      x.setTransform(scale, 0, 0, scale, (w - CHIBI_W * scale) / 2, ht - CHIBI_H * scale);
      const still = !moving || pose === "idle" || (pose === "singing" && !Spotify.state.playing);
      drawChibi(x, pose, still ? 0 : now / 1000, variant, { noShadow: true });
    }
  }
  requestAnimationFrame(frame);
}

// ── Wiring ────────────────────────────────────────────────────────────────

input.addEventListener("input", () => {
  clear.hidden = !input.value;
  asked++;
  moved = false;
  yes.disabled = true;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void ask(), 350);
});
clear.addEventListener("click", () => {
  input.value = "";
  input.focus();
  void ask();
});
cancel.addEventListener("click", close);
yes.addEventListener("click", use);
auto.addEventListener("click", () => {
  if (!song) return;
  const choice = { type: "auto", key: songKey } as const;
  keepChoice(choice);
  tell(choice);
  void Bridge.finderClose();
});
document.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "Escape") {
    e.preventDefault();
    close();
  } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && hits.length) {
    e.preventDefault();
    const by = e.key === "ArrowDown" ? 1 : -1;
    moved = true;
    select(selected < 0 ? (by > 0 ? 0 : hits.length - 1) : (selected + by + hits.length) % hits.length);
  } else if (e.key === "Enter" && e.target === input) {
    e.preventDefault();
    if (moved && !yes.disabled) use();
    else void ask();
  }
});

function language(settings: Settings) {
  setLanguage(resolveLanguage(settings.language, systemLanguages()));
  relabel();
}

async function start() {
  const boot = await Bridge.boot().catch(() => null);
  if (boot) State.settings = { ...State.settings, ...boot.settings };
  language(State.settings);
  watchSkin();
  await Promise.all([
    onEvent<SpotifyState>("spotify", onPlayer),
    onEvent<{ artUrl: string; dataUrl: string }>("spotify-artwork", (art) => {
      Spotify.artwork = art;
      if (open) drawPlaying();
    }),
    onEvent<boolean>("finder-shown", (on) => void show(on)),
    onEvent<Settings>("settings-changed", (s) => {
      State.settings = { ...State.settings, ...s };
      language(State.settings);
    }),
  ]);
  // Opened before this page was listening.
  if (await Bridge.finderVisible()) void show(true);
}

void start();
