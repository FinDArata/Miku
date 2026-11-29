// The calendar, speaking up on its own: today's next timed event, drawn from
// Miku's own notes (core/calendar.ts) and the Google feed (core/gcal.ts)
// together. The closed island shows it when it nears, and five minutes before
// it starts a notice card grows out of the capsule — with the Join button
// when the event's description carries a Meet, Zoom or Teams address.
//
// All-day events never speak: nothing starts in five minutes on a whole day.
// Only today's events are looked at — the month itself stays the Calendar
// page's job.

import { dayKey, of as localOf, type CalendarEntry } from "./calendar";
import { of as gcalOf, type GcalEntry } from "./gcal";

/** The next event of the day, as the capsule and the card read it. */
export interface SoonEvent {
  /** Day, time and title together: one card per event, however it repeats. */
  key: string;
  title: string;
  /** "HH:mm". */
  time: string;
  /** Whole minutes until it starts (0 on the minute it does). */
  minutes: number;
  /** The join link, once the description carried one. */
  joinUrl?: string;
}

/** The hosts a join button may open. */
const JOIN_HOST =
  /(^|\.)(meet\.google\.com|zoom\.us|zoom\.com|teams\.microsoft\.com|teams\.live\.com)$/i;
const URLS = /https?:\/\/[^\s"'<>()\[\]]+/gi;

/**
 * The first join link in a description, or none. A Zoom or Meet address
 * written bare — Google sometimes does — still counts: `meet.google.com/
 * abc-defg-hij` without the scheme. Trailing punctuation is not the link's.
 */
export function joinUrlOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  for (const raw of text.match(URLS) ?? []) {
    const url = raw.replace(/[.,;:!?)\]>'"]+$/, "");
    try {
      if (JOIN_HOST.test(new URL(url).hostname)) return url;
    } catch {
      // Not a URL after all: the next one, then.
    }
  }
  const bare = text.match(/(^|[\s<("])(meet\.google\.com\/[a-z0-9][a-z0-9-]{5,})/i);
  return bare ? `https://${bare[2]}` : undefined;
}

/** The two sources of today's events, as one list of timed entries. */
function timedEvents(day: string): { title: string; time: string; desc?: string }[] {
  const local = localOf(day).filter((e: CalendarEntry) => e.time);
  const google = gcalOf(day).filter((e: GcalEntry) => e.time);
  return [
    ...local.map((e) => ({ title: e.title, time: e.time!, desc: undefined as string | undefined })),
    ...google.map((e) => ({ title: e.title, time: e.time!, desc: e.desc })),
  ];
}

/** The next timed event of `now`'s day, or none when today holds none ahead. */
export function nextTimedEvent(now = new Date()): SoonEvent | null {
  const day = dayKey(now);
  let best: SoonEvent | null = null;
  for (const e of timedEvents(day)) {
    const start = new Date(`${day}T${e.time}:00`);
    const ms = start.getTime() - now.getTime();
    // Already begun (or a broken clock): the capsule says nothing of it.
    if (!(ms > 0)) continue;
    const ev: SoonEvent = {
      key: `${day}|${e.time}|${e.title}`,
      title: e.title,
      time: e.time,
      minutes: Math.round(ms / 60_000),
      joinUrl: joinUrlOf(e.desc),
    };
    if (!best || ev.minutes < best.minutes) best = ev;
  }
  return best;
}

/** "25m", "1h05", "3h" — the capsule's countdown, without a word. */
export function duration(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
}

/** What the capsule shows for an event: "14:30 Standup · 25m". */
export function capsuleText(ev: SoonEvent): string {
  return `${ev.time} ${ev.title} · ${duration(ev.minutes)}`;
}

/**
 * The card's due list: events within five minutes that no card has gone up
 * for yet. Telling is the island's job — a card only counts as told when it
 * really showed (the island open, or another card waiting, means it tries
 * again on the next tick), so an imminent event is never dropped silently.
 */
const told = new Set<string>();

export function dueCard(now = new Date()): SoonEvent | null {
  const ev = nextTimedEvent(now);
  if (!ev || ev.minutes > 5 || told.has(ev.key)) return null;
  return ev;
}

/** The card for `ev` went up: it never grows again. */
export function markTold(ev: SoonEvent): void {
  told.add(ev.key);
  // The set is never read for anything but "was this one shown": once past,
  // its keys are dead weight, so the whole thing is let go now and then.
  if (told.size > 64) told.clear();
}
