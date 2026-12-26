// The overlay's two preferences: whether lines are romanised, and whether the
// words as written are shown under a romanised one.
//
// They live in the app's settings (settings.json, Settings → General) rather
// than in this window's own storage, so Settings can change them and the
// overlay picks the change up from the `settings-changed` event every window
// already listens to.

import type { LyricsPrefs } from "../core/bridge";

export const DEFAULT_PREFS: LyricsPrefs = {
  romanize: true,
  placement: "island",
  showOriginal: true,
  opacity: 0.25,
  fontSize: 16,
  textColor: "#ffffff",
  background: "#08090c",
};

/** The preferences as the settings window stores them; missing reads as on.
 *  The look's four values are carried over when the caller knows them. */
export function prefsFrom(
  settings: { lyricsRomanize?: boolean; lyricsShowOriginal?: boolean } | null,
): LyricsPrefs {
  return {
    ...DEFAULT_PREFS,
    romanize: settings?.lyricsRomanize !== false,
    showOriginal: settings?.lyricsShowOriginal !== false,
  };
}

/** How long a pause keeps the card up, in ms: a skip back is not a stop. */
export const HIDE_AFTER_PAUSE_MS = 10_000;

/**
 * What the card does on its own, from what the player says. No words, no card:
 * it opens only for a playing song whose words are in hand, and goes as soon as
 * there are none to show.
 *
 * `"wait"` is the grace after pausing a song (HIDE_AFTER_PAUSE_MS), `"hold"` the
 * short bridge (HOLD_MAX_MS) while a paused non-song owns the media session, as
 * a browser flapping between tabs does.
 */
export function autoAction(o: {
  enabled: boolean;
  up: boolean;
  /** Which hide is already counting down. */
  waiting: "pause" | "takeover" | null;
  playing: boolean;
  /** Anything but nothing or an advert is loaded. */
  hasTrack: boolean;
  /** It is a song (or may prove one): not a video, not an advert. */
  hasSong: boolean;
  /** The words of this very track: in hand, still being asked, or there are none. */
  words: "found" | "loading" | "none";
}): "show" | "hide" | "wait" | "hold" | "stay" {
  if (!o.enabled) return "stay";
  if (!o.hasSong) {
    if (!o.up) return "stay";
    if (!o.hasTrack || o.playing) return "hide";
    return o.waiting === "takeover" ? "stay" : "hold";
  }
  if (o.words === "none") return o.up ? "hide" : "stay";
  if (o.playing) return !o.up && o.words === "found" ? "show" : "stay";
  return o.up && o.waiting !== "pause" ? "wait" : "stay";
}

/**
 * How long the top pill keeps its words while something other than the song owns
 * the one media session a browser publishes, in ms. A browser flaps that one
 * session between its tabs for a fraction of a second, and the words must not
 * blink out with it; but the hold is a bridge across that flap, not a lease on
 * the screen. Once it runs out, whatever took the session has the screen, and
 * words for a song that is not being heard have no business on it.
 */
export const HOLD_MAX_MS = 4_000;

/**
 * Whether the top pill still shows the words it holds, given how long another
 * thing has owned the session. `since` is when that takeover began (null when
 * the song owns it). Pure, so the rule is tested rather than argued about.
 */
export function holdStillUp(since: number | null, now: number): boolean {
  if (since == null) return false;
  const elapsed = now - since;
  // A clock that went backwards (a suspend, a time change) must not pin it up.
  return elapsed >= 0 && elapsed < HOLD_MAX_MS;
}

/**
 * What a takeover by something that is not a song does to the words, and to the
 * song's turn at them. `played` asks whether the song whose words are on stage
 * was heard playing and has not lost the sound since.
 *
 * A browser publishes one media session for all of its tabs. The song keeps it
 * while it plays; a paused tab hands it over while nothing is being heard. So:
 *
 * - a takeover by something **paused** is the browser pointing at a tab — the
 *   song may still be sounding, and the words bridge the flap (`hold`);
 * - a takeover by something **playing** is the sound itself moving to that
 *   video — the song loses its turn, so the very next report of it is not a
 *   pause of something that was just playing but a tab left paused, and a paused
 *   tab has no words.
 *
 * Pure, so the rule is tested rather than argued about.
 */
export interface TakeoverState {
  /** Whether the words stay up across this takeover. */
  hold: boolean;
  /** When that hold began, kept across reports; null when there is none. */
  since: number | null;
  /** Whether the song still has a turn at its words. */
  played: boolean;
}

export function takeoverState(
  played: boolean,
  takeoverPlaying: boolean,
  since: number | null,
  now: number,
): TakeoverState {
  if (played && !takeoverPlaying) return { hold: true, since: since ?? now, played };
  return { hold: false, since: null, played: takeoverPlaying ? false : played };
}

/**
 * Whether a *paused* song still shows its words, and what the caller should
 * remember for the next report. The grace belongs to a song that was playing: a
 * track first met already paused is silence, and silence has no words. It is
 * also spent once: after it runs out the song must be heard again, or a tab
 * handed back a minute later would start the grace over.
 *
 * Pure, so the rule is tested rather than argued about.
 */
export interface PauseGrace {
  /** Whether the words are still owed to this pause. */
  show: boolean;
  /** The instant the pause began, to keep for the next report. */
  pausedAt: number | null;
  /** Whether the song still has a turn at its words. */
  played: boolean;
}

export function pauseGrace(played: boolean, pausedAt: number | null, now: number): PauseGrace {
  if (!played) return { show: false, pausedAt, played };
  const since = pausedAt ?? now;
  const elapsed = now - since;
  // A clock that went backwards must not grant a grace out of nowhere.
  const show = elapsed >= 0 && elapsed < HIDE_AFTER_PAUSE_MS;
  return { show, pausedAt: since, played: show };
}

/** The card with nothing but one sung line (lyrics.rs clamps to the same). */
export const CARD_MIN_HEIGHT = 40;

/** The window's height for what the card holds: its words, or Miku when she is taller. */
export function cardHeight(words: number, miku: number): number {
  return Math.ceil(Math.max(CARD_MIN_HEIGHT, words, miku));
}
