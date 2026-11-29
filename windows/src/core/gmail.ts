// Gmail's read-only side, as the Rust watch reports it (src-tauri/src/gmail.rs):
// counts and a few envelope lines, looked at about once a minute while the
// account is linked. The briefing reads the count, the card reads a headline;
// nothing here talks to Google — the watch does, and this only remembers.

import { State } from "./state";

/** One unread arrival's envelope lines. */
export interface GmailMail {
  from: string;
  subject: string;
}

/** One look's answer. */
export interface GmailSnapshot {
  /** Unread arrivals today. */
  today: number;
  /** Unread in the whole inbox. */
  unread: number;
  /** The newest unread of today, newest first. */
  newest: GmailMail[];
}

let snapshot: GmailSnapshot = { today: 0, unread: 0, newest: [] };
/** Why the last look failed, until a good one lets go of it. */
let lastError: string | null = null;
/** Rises at every change (the Settings page's status line). */
let changes = 0;

/** How many times the numbers changed (the Settings page's page key). */
export function version(): number {
  return changes;
}

/** The last look's counts. */
export function status(): GmailSnapshot {
  return snapshot;
}

/** Why the last look failed; null after a good one. */
export function error(): string | null {
  return lastError;
}

/** The watch's latest answer, brought in the shape it promises. */
export function apply(s: unknown): void {
  const v = (s ?? null) as Partial<GmailSnapshot> | null;
  if (!v || typeof v !== "object") return;
  snapshot = {
    today: typeof v.today === "number" && v.today >= 0 ? Math.floor(v.today) : 0,
    unread: typeof v.unread === "number" && v.unread >= 0 ? Math.floor(v.unread) : 0,
    newest: Array.isArray(v.newest)
      ? v.newest
          .filter((m): m is GmailMail => !!m && typeof m === "object" && typeof m.from === "string" && typeof m.subject === "string")
          .slice(0, 6)
      : [],
  };
  lastError = null;
  changes++;
  State.notify();
}

/** A look that failed: the last counts stay, the reason shows in Settings. */
export function fail(e: string): void {
  lastError = String(e).replace(/^Error:\s*/, "") || "IMAP error";
  changes++;
  State.notify();
}
