// The good-morning line (island/briefing.ts shows it): what today looks like
// at a glance, the first time Miku speaks after the launch greeting. Today's
// events — Miku's own and Google's together — and the chats waiting; nothing
// else has anything to say this early, and a quiet morning stays quiet.
//
// Pure, so the tests can read it: the words come from the same table as the
// rest (each fragment on its own, joined with " · " — the hang sign's style).

import { tn, t } from "../i18n/i18n";
import { todayCount as localToday } from "./calendar";
import { status as gmailStatus } from "./gmail";
import { todayCount as gcalToday } from "./gcal";
import { nextTimedEvent } from "./soon";
import { WhatsApp } from "./whatsapp";

export interface Briefing {
  /** Today's events, Miku's own and Google's together. */
  events: number;
  /** "HH:mm" of the first one still ahead, when one is. */
  firstAt: string | null;
  /** Gmail arrivals today, still unread. */
  mail: number;
  /** WhatsApp messages waiting. */
  unread: number;
}

/** What there is to say this morning, or null when the day is quiet. */
export function composeBriefing(now = new Date()): Briefing | null {
  const events = localToday(now) + gcalToday(now);
  const mail = gmailStatus().today;
  const unread = WhatsApp.view.unread;
  if (!events && !mail && !unread) return null;
  return { events, firstAt: nextTimedEvent(now)?.time ?? null, mail, unread };
}

/** The hour's word: morning, afternoon, evening — she reads the clock. */
export function daypart(now = new Date()): "morning" | "afternoon" | "evening" {
  const h = now.getHours();
  return h < 12 ? "morning" : h < 18 ? "afternoon" : "evening";
}

/** The line under the greeting word: "2 events today · the first at 14:30 · 3 new emails · 1 unread message". */
export function briefingLine(b: Briefing): string {
  const parts: string[] = [];
  if (b.events > 0) {
    const events = tn("one event today", "{count} events today", b.events);
    parts.push(b.firstAt ? `${events} · ${t("the first at {time}", { time: b.firstAt })}` : events);
  }
  if (b.mail > 0) parts.push(tn("one new email today", "{count} new emails today", b.mail));
  if (b.unread > 0) parts.push(tn("one unread message", "{count} unread messages", b.unread));
  return parts.join(" · ");
}
