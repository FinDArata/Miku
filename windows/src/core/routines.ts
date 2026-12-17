// Rutinitas Miku: the shape of a routine, what makes one valid, and running
// the action when the Rust scheduler (or an event) fires it.
//
// Nothing here touches Tauri or the DOM: the runner takes its capabilities as
// arguments, so a test can drive it and the island wires the real ones.

/** Events a routine can listen for; same list as EVENTS in src-tauri/src/routines.rs. */
export const ROUTINE_EVENTS = ["agent-done"] as const;
export type RoutineEvent = (typeof ROUTINE_EVENTS)[number];

/** Hub pages a routine can open; same list as PAGES in src-tauri/src/routines.rs. */
export const ROUTINE_PAGES = ["home", "notes", "remember", "routines", "chat", "settingsView"] as const;
export type RoutinePage = (typeof ROUTINE_PAGES)[number];

export const ROUTINE_ACTION_KINDS = ["remember", "notify", "ask", "openUrl", "openPage"] as const;
export type RoutineActionKind = (typeof ROUTINE_ACTION_KINDS)[number];

export type RoutineTrigger =
  | {
      kind: "schedule";
      /** Local time "HH:MM", 24-hour. */
      at: string;
      /** Weekdays, 0 = Sunday … 6 = Saturday. Empty means every day. */
      days: number[];
    }
  | { kind: "event"; event: RoutineEvent };

export type RoutineAction =
  | { kind: "remember"; text: string }
  | { kind: "notify"; title: string; body: string }
  | { kind: "ask"; prompt: string }
  | { kind: "openUrl"; url: string }
  | { kind: "openPage"; page: RoutinePage };

export interface Routine {
  id: string;
  name: string;
  enabled: boolean;
  trigger: RoutineTrigger;
  action: RoutineAction;
}

/** Why a routine cannot be kept; the page turns each into a translated line. */
export type RoutineProblem = "name" | "time" | "days" | "event" | "text" | "title" | "url" | "page";

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" as hour and minute, or null when it is not a 24-hour clock time. */
export function parseClock(at: string): { hour: number; minute: number } | null {
  const match = CLOCK.exec(at.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** A link the action may open: http(s) only, never a script, a file or a mailto
 *  the system opener in this app refuses to launch anyway. */
export function isSafeUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim());
}

/** Null when the routine can be kept, else the first thing wrong with it. */
export function validateRoutine(routine: Routine): RoutineProblem | null {
  if (routine.name.trim() === "") return "name";
  if (routine.trigger.kind === "schedule") {
    if (!parseClock(routine.trigger.at)) return "time";
    if (routine.trigger.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return "days";
  } else if (!(ROUTINE_EVENTS as readonly string[]).includes(routine.trigger.event)) {
    return "event";
  }
  const action = routine.action;
  switch (action.kind) {
    case "remember":
      return action.text.trim() === "" ? "text" : null;
    case "ask":
      return action.prompt.trim() === "" ? "text" : null;
    case "notify":
      return action.title.trim() === "" ? "title" : null;
    case "openUrl":
      return isSafeUrl(action.url) ? null : "url";
    case "openPage":
      return (ROUTINE_PAGES as readonly string[]).includes(action.page) ? null : "page";
    default:
      return "text";
  }
}

let idCounter = 0;

/** A fresh routine id. Time-based so two Make-new presses never collide. */
export function newRoutineId(now: number = Date.now()): string {
  idCounter = (idCounter + 1) % 1296;
  return `r-${now.toString(36)}-${idCounter.toString(36)}`;
}

/** A routine as the "New routine" form starts it: a daily 09:00 reminder. */
export function blankRoutine(now: number = Date.now()): Routine {
  return {
    id: newRoutineId(now),
    name: "",
    enabled: true,
    trigger: { kind: "schedule", at: "09:00", days: [] },
    action: { kind: "remember", text: "" },
  };
}

/** What a firing carries: same fields as FirePayload in src-tauri/src/routines.rs. */
export interface RoutineFire {
  routine: Routine;
  /** "schedule" or the event's name ("agent-done"). */
  reason: string;
  /** Local date "YYYY-MM-DD". */
  date: string;
  /** Local time "HH:MM". */
  time: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** A Date as a local "YYYY-MM-DD". */
export function localDateOf(now: Date): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** A Date as a local "HH:MM". */
export function localTimeOf(now: Date): string {
  return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

/** A firing for "Run now" / the command bar: the same shape the Rust clock sends. */
export function fireFor(routine: Routine, reason = "manual", now: Date = new Date()): RoutineFire {
  return { routine, reason, date: localDateOf(now), time: localTimeOf(now) };
}

/** The values a routine's text can name: {date}, {time}, {event}. */
export interface RoutineContext {
  date: string;
  time: string;
  reason: string;
}

/**
 * Fills `{date}`, `{time}` and `{event}` in an action's text. Unknown braces
 * stay as written: a routine may well contain a JSON snippet or a {name}.
 */
export function renderTemplate(text: string, ctx: RoutineContext): string {
  return text
    .replaceAll("{date}", ctx.date)
    .replaceAll("{time}", ctx.time)
    .replaceAll("{event}", ctx.reason);
}

/** What the runner needs from the app. The island passes the real ones. */
export interface RoutineDeps {
  remember: (text: string, title?: string) => Promise<unknown>;
  notify: (notice: { title: string; body: string }) => void;
  ask: (prompt: string) => Promise<{ status: string; text: string | null; error: string | null }>;
  openUrl: (url: string) => Promise<unknown> | unknown;
  openPage: (page: RoutinePage) => Promise<unknown> | unknown;
}

/** A notice body from an Ask answer: the answer, or why there is none. */
export function askNoticeBody(
  answer: { status: string; text: string | null; error: string | null },
  fallback: string,
): string {
  const body =
    answer.status === "ok" && answer.text && answer.text.trim() !== ""
      ? answer.text.trim()
      : (answer.error ?? "").trim() || fallback;
  // A notice is a card, not a page: keep the head of a long answer.
  return body.length > 600 ? `${body.slice(0, 599)}…` : body;
}

/**
 * Runs one fired routine. Deliberately tolerant: a failing action never
 * throws back into the event loop; a notify action still goes out, an Ask
 * that cannot answer says why.
 */
export async function runRoutine(
  fire: RoutineFire,
  deps: RoutineDeps,
  t: (key: string) => string = (key) => key,
): Promise<void> {
  const ctx: RoutineContext = { date: fire.date, time: fire.time, reason: fire.reason };
  const routine = fire.routine;
  // A switched-off routine stays quiet for the clock and for events, but
  // "Run now" (manual) and the command bar (command) still get to run it.
  const manual = fire.reason === "manual" || fire.reason === "command";
  if (!routine.enabled && !manual) return;
  const action = routine.action;
  try {
    switch (action.kind) {
      case "remember": {
        const text = renderTemplate(action.text, ctx).trim();
        if (text !== "") await deps.remember(text, routine.name);
        break;
      }
      case "notify":
        deps.notify({
          title: renderTemplate(action.title, ctx),
          body: renderTemplate(action.body, ctx),
        });
        break;
      case "ask": {
        const prompt = renderTemplate(action.prompt, ctx).trim();
        if (prompt === "") break;
        let answer: { status: string; text: string | null; error: string | null };
        try {
          answer = await deps.ask(prompt);
        } catch (err) {
          answer = { status: "error", text: null, error: String(err) };
        }
        deps.notify({
          title: routine.name,
          body: askNoticeBody(answer, t("Miku could not answer that.")),
        });
        break;
      }
      case "openUrl": {
        const url = renderTemplate(action.url, ctx).trim();
        if (isSafeUrl(url)) await deps.openUrl(url);
        break;
      }
      case "openPage":
        await deps.openPage(action.page);
        break;
    }
  } catch {
    // A routine is a convenience, never something that crashes the island.
  }
}

/** Sorts routines for a list: enabled first, then by name. */
export function sortRoutines(routines: Routine[]): Routine[] {
  return [...routines].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
