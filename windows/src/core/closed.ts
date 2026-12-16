// The closed island: what stays at the top of the screen once the island is
// folded all the way, where a Mac has its notch. A PC has no notch to hide
// behind, so instead of vanishing (which left nothing to find it by) the
// island keeps a small black shape there, with one thing in it: Mochi (what a
// Mac shows on a screen without a notch), the time, the date and the time, the
// Claude plan's usage, what plays, or nothing at all.
// "hidden" keeps the old behaviour: nothing shows, the top edge wakes it.
// No DOM here: the island draws what this returns.

import { dominantPct, planColor, type PlanUsage } from "./plan";

export type ClosedIsland = "mochi" | "time" | "datetime" | "claude" | "music" | "soonest" | "empty" | "hidden";

export const CLOSED_ISLANDS: readonly ClosedIsland[] = [
  "mochi", "time", "datetime", "claude", "music", "soonest", "empty", "hidden",
];

/** A value this build doesn't know (written by a newer one) reads as the default. */
export function closedIsland(value: unknown): ClosedIsland {
  return CLOSED_ISLANDS.includes(value as ClosedIsland) ? (value as ClosedIsland) : "mochi";
}

/** The closed island's size where there is nothing but Mochi, in CSS px. */
export const CLOSED_H = 24;
/** Narrowest floor, small so a short text still hugs the pill's edges. */
export const CLOSED_MIN_W = 40;
/** Mochi in it, as on that Mac: centred, a little smaller than the island is tall. */
export const CLOSED_BOT_D = 18;
/** Widest: a long song title is cut, the island doesn't run across the screen.
 *  Kept narrow: the closed island rests over whatever the user is reading, so
 *  it stays a small thing (the Mac's 280 was for a screen with a notch). */
export const CLOSED_MAX_W = 160;
/** Room on each side of the text: small, the island hugs its content. */
export const CLOSED_PAD = 6;

export interface ClosedContent {
  text: string;
  /** A coloured dot before the text (the plan's gauge colour). */
  dot: string | null;
  /** A note before the text (what plays). */
  note: boolean;
  /** The synth strip (the "mochi" style): Miku's head and an equaliser before the text. */
  eq?: boolean;
}

export interface ClosedInputs {
  now: Date;
  /** The interface's language, for the date and the time. */
  locale?: string;
  planUsage: PlanUsage | null;
  /** The song playing, if one plays on a declared music pill. */
  music: { title: string; artist: string } | null;
  /** The weather in a few characters ("☁ 27°"), once the deck has read it. */
  weather?: string | null;
  /** Today's next timed event, as core/soon.ts reads it: "14:30 Standup · 25m"
   *  with its minutes away. The "soonest" style shows it however far it is;
   *  the time-like styles give way to it in the last quarter hour. */
  soonest?: { text: string; minutes: number } | null;
}

function time(now: Date, locale?: string): string {
  return now.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}

/**
 * What the closed island shows, or null when it shows nothing (the empty
 * shape, or no island at all). The Claude usage and the music fall back to
 * the time while there is nothing to show, so the island is never blank by
 * surprise.
 */
export function closedContent(style: ClosedIsland, input: ClosedInputs): ClosedContent | null {
  const plain = (text: string): ClosedContent => ({ text, dot: null, note: false });
  // An event in the last quarter hour outranks the time-like styles: the
  // capsule says what is coming (the card says it louder, five minutes
  // before). A deliberate pick — the usage, the song, nothing, hidden —
  // keeps its say; a song playing keeps the capsule on the music.
  const soon = input.soonest && input.soonest.minutes <= 15 ? input.soonest.text : null;
  switch (style) {
    case "hidden":
    case "empty":
      return null;
    case "mochi": {
      if (soon && !input.music?.title) return plain(soon);
      // The synth strip (docs/mockups/notch-combined.png): Miku, an equaliser
      // and one short thing — the song when one plays, else the time.
      const m = input.music;
      const text = m?.title
        ? m.title
        : input.weather ? `${time(input.now, input.locale)} · ${input.weather}` : time(input.now, input.locale);
      return { text, dot: null, note: false, eq: true };
    }
    case "time":
      return plain(soon ?? time(input.now, input.locale));
    case "datetime": {
      if (soon) return plain(soon);
      const date = input.now.toLocaleDateString(input.locale, { weekday: "short", day: "numeric", month: "short" });
      return plain(`${date}  ${time(input.now, input.locale)}`);
    }
    case "claude": {
      const pct = dominantPct(input.planUsage, input.now.getTime());
      if (pct == null) return plain(time(input.now, input.locale));
      return { text: `Claude ${Math.round(pct)}%`, dot: planColor(pct), note: false };
    }
    case "music": {
      const m = input.music;
      if (!m || !m.title) return plain(time(input.now, input.locale));
      return { text: m.artist ? `${m.title} · ${m.artist}` : m.title, dot: null, note: true };
    }
    case "soonest": {
      // Today's next event however far it is, the time while the day is done.
      if (input.soonest) return plain(input.soonest.text);
      return plain(time(input.now, input.locale));
    }
  }
}

/** The closed island's width for a text `textWidth` px wide (0 for none). */
export function closedWidth(textWidth: number, extras = 0): number {
  if (!(textWidth > 0)) return CLOSED_MIN_W;
  const w = Math.ceil(textWidth + extras + CLOSED_PAD * 2);
  return Math.max(CLOSED_MIN_W, Math.min(CLOSED_MAX_W, w));
}

/** The compact island's clock fitted to the room it has between Miku's head
 *  (left) and whatever takes the right end (the plan gauge), in px.
 *  `stack` draws the date over the time on two lines, `tight` keeps the time
 *  alone in a smaller face. `measure` gives the width of one line. */
export interface CompactClockFit {
  text: string;
  stack: boolean;
  tight: boolean;
}

export function compactClock(date: string, time: string, room: number, measure: (line: string) => number): CompactClockFit {
  const dateW = measure(date);
  const timeW = measure(time);
  if (measure(`${date}  ${time}`) <= room) return { text: `${date}  ${time}`, stack: false, tight: false };
  if (dateW <= room && timeW <= room) return { text: `${date}\n${time}`, stack: true, tight: false };
  return { text: time, stack: false, tight: timeW > room };
}
