// Hand-off, the island's side: what the user hands to Claude Code, the sheet's
// prompt, and the sessions running in Rust (src-tauri/src/handoff.rs).
//
// The engine here watches the running sessions and, when one ends, writes one
// document to Memory (source "agent", meta.kind "handoff") and tells whoever
// listens so the notice card can offer the log, the folder and the result. It
// reads nothing but the session list Rust already holds: no network, no second
// stack.
//
// A session document says what the agent, the project, the prompt and the
// result were — never the log, never a secret.

import { Bridge, type HandoffAgentInfo, type HandoffSessionInfo, type MemoryDoc } from "./bridge";
import { t } from "../i18n/i18n";

/** The wire shapes live in bridge.ts; the engine names them short. */
export type HandoffAgent = HandoffAgentInfo;
export type HandoffSession = HandoffSessionInfo;

export type HandoffStatus = HandoffSession["status"];

/** What a hand-off is about: a task, an event, a mail, a note, a memory result. */
export interface HandoffContext {
  kind: "task" | "event" | "note" | "mail" | "memory";
  title: string;
  /** The line under the title: a due date, a sender, a summary, a snippet. */
  detail?: string;
}

/** How long a watched session list waits between looks. */
export const WATCH_MS = 2500;

/** The context the sheet opens on, set by whichever entry point opened it. */
let pending: HandoffContext | null = null;

/** Opens the sheet on this (views/handoff.ts reads it in sync()). */
export function openHandoff(context: HandoffContext | null): void {
  pending = context;
}

/** The context, once: the sheet takes it and clears it. */
export function takeHandoffContext(): HandoffContext | null {
  const context = pending;
  pending = null;
  return context;
}

/** The context without clearing it (a redraw of the same sheet). */
export function peekHandoffContext(): HandoffContext | null {
  return pending;
}

/** The folder's last component, as the UI names a project. */
export function folderName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const cut = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  return cut >= 0 ? clean.slice(cut + 1) : clean;
}

/** The first line of a text, cut to `max` characters. */
export function preview(text: string, max: number): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/**
 * The prompt the sheet starts with: what is being handed over, then one plain
 * sentence asking for the work. The user edits it freely before Run.
 */
export function handoffPrompt(context: HandoffContext | null): string {
  if (!context) return "";
  const lines = [`${context.title.trim()}`];
  if (context.detail?.trim()) lines.push("", context.detail.trim());
  lines.push("", t("Please take care of this."));
  return lines.join("\n");
}

/**
 * The command Run will start, as the sheet shows it: the fixed argument list
 * and the folder. Nothing secret ever appears here.
 */
export function commandPreview(agent: HandoffAgent | null, project: string): string {
  const tool = agent?.id === "claude" ? "claude" : (agent?.name ?? "claude");
  const where = project.trim() ? folderName(project) : t("No folder yet");
  return `${tool} -p --output-format json --permission-mode default · ${where}`;
}

/** The terminal states: a session here is over. */
export function isDone(status: HandoffStatus): boolean {
  return status === "finished" || status === "error" || status === "cancelled";
}

/** The status word the page shows. */
export function statusLabel(status: HandoffStatus): string {
  switch (status) {
    case "queued": return t("Queued");
    case "running": return t("Running");
    case "finished": return t("Finished");
    case "error": return t("Failed");
    case "cancelled": return t("Cancelled");
  }
}

/** A session's one-line outcome, for the list and the notice card. */
export function outcomeOf(session: HandoffSession): string {
  const text = session.result ?? session.error ?? "";
  return preview(text, 160);
}

/**
 * The document a finished (or failed) session leaves in Memory. Null while it
 * still runs, and for a cancelled one: nothing happened worth remembering.
 */
export function sessionDoc(session: HandoffSession, at = session.endedAt ?? Date.now()): MemoryDoc | null {
  if (session.status !== "finished" && session.status !== "error") return null;
  const project = folderName(session.project);
  const body = [
    `Agent: ${session.agentName}`,
    `Project: ${project} (${session.project})`,
    `Prompt: ${preview(session.prompt, 500)}`,
    session.status === "finished" ? `Result: ${preview(session.result ?? "", 1500)}` : `Error: ${preview(session.error ?? "", 1500)}`,
    `Status: ${session.status}`,
    `When: ${new Date(at).toISOString()}`,
  ].join("\n");
  return {
    source: "agent",
    sourceId: `handoff:${session.id}`,
    title: `Hand-off · ${session.agentName} · ${project}`,
    body,
    at,
    meta: { kind: "handoff", agent: session.agent, project, session: session.id },
  };
}

/** Sessions that ended between two looks (the notice card's trigger). */
export function newlyDone(prev: ReadonlyMap<string, HandoffStatus>, next: readonly HandoffSession[]): HandoffSession[] {
  return next.filter((s) => isDone(s.status) && prev.get(s.id) !== s.status);
}

/** The statuses of a list, for the next comparison. */
export function statuses(sessions: readonly HandoffSession[]): Map<string, HandoffStatus> {
  return new Map(sessions.map((s) => [s.id, s.status]));
}

/** Documents already handed to Memory this run, so a poll cannot write twice. */
const indexed = new Set<string>();

/** Writes a finished session to Memory once; false when it did not go. */
export async function indexSession(session: HandoffSession): Promise<boolean> {
  if (indexed.has(session.id)) return false;
  const doc = sessionDoc(session);
  if (!doc) return false;
  try {
    await Bridge.memoryPut(doc);
    indexed.add(session.id);
    return true;
  } catch (err) {
    // Memory switched off, or the Clear barrier: the session still stands, and
    // nothing is retried on every poll.
    console.error("[miku] hand-off not indexed", err);
    indexed.add(session.id);
    return false;
  }
}

type DoneListener = (session: HandoffSession) => void;

const listeners = new Set<DoneListener>();
let timer: number | null = null;
let known: Map<string, HandoffStatus> | null = null;
let busy = false;

export async function sessions(): Promise<HandoffSession[]> {
  return (await Bridge.handoffSessions()) ?? [];
}

async function poll(force = false) {
  if (busy || (!force && listeners.size === 0)) return;
  busy = true;
  try {
    let next: HandoffSession[];
    try {
      next = await sessions();
    } catch {
      // Not inside Miku (a browser dev page), or Rust is not up yet: nothing
      // to watch. The next look tries again.
      return;
    }
    if (known === null) {
      // The first look: what was already over before the island started is not
      // news, and the run that ended it wrote its own document.
      known = statuses(next);
      return;
    }
    const fresh = newlyDone(known, next);
    known = statuses(next);
    for (const session of fresh) {
      void indexSession(session);
      for (const listener of [...listeners]) listener(session);
    }
  } finally {
    busy = false;
  }
}

/**
 * Watches the sessions while anything is running: every ending calls `onDone`
 * once. Returns the unsubscribe; the last one stops the poll.
 */
export function watchHandoff(onDone: DoneListener): () => void {
  listeners.add(onDone);
  if (timer == null) {
    timer = window.setInterval(() => void poll(), WATCH_MS);
    void poll();
  }
  return () => {
    listeners.delete(onDone);
    if (listeners.size === 0 && timer != null) {
      window.clearInterval(timer);
      timer = null;
      known = null;
    }
  };
}

/** The tests' hook: one look, without a timer. */
export async function pollOnce(): Promise<void> {
  await poll(true);
}

/** The tests' hook: forget what was watched, as a fresh island would. */
export function resetWatch(): void {
  known = null;
  indexed.clear();
}
