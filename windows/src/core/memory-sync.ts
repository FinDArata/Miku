// The island's own sources for Memory: the local calendar, Google's events
// and the notice history. All three live in this window's localStorage, so
// Rust cannot read them; this pushes them (memory_replace_source) once at
// boot, then two seconds after they change. Pushing a source replaces it
// whole, so a removed event disappears from the index too.
//
// Nothing here touches the network: Google's events are the copy the Calendar
// page already fetched, and the local events never left this computer.

import { Bridge, onEvent, type MemoryDoc, type MemorySource } from "./bridge";
import { State, type Settings } from "./state";
import * as Calendar from "./calendar";
import * as Gcal from "./gcal";
import * as NoticeHistory from "../island/history";

/** How long after a change the push goes out: a burst of edits is one write. */
const DEBOUNCE_MS = 2000;

/** The version of each source at the last push. */
const seen: Record<"calendar" | "gcal" | "notices", number> = { calendar: -1, gcal: -1, notices: -1 };
let timer: number | null = null;
let started = false;
/** What the last settings said, so only a switch that moved pushes again. */
let enabledKey = "";

function enabled(source: MemorySource): boolean {
  return State.settings.memorySources?.[source] ?? true;
}

/** The local day and time an event points at, in Unix ms. */
function atOf(date: string, time?: string): number {
  const at = new Date(`${date}T${time || "00:00"}`).getTime();
  return Number.isNaN(at) ? Date.now() : at;
}

function calendarDocs(): MemoryDoc[] {
  return Calendar.list().map((e) => ({
    source: "calendar",
    sourceId: String(e.id),
    title: e.title,
    body: `${e.title}\n${e.date}${e.time ? ` ${e.time}` : ""}`,
    at: atOf(e.date, e.time),
    meta: { date: e.date, time: e.time ?? "" },
  }));
}

function gcalDocs(): MemoryDoc[] {
  return Gcal.all().map((e) => ({
    source: "gcal",
    sourceId: `${e.date}|${e.time ?? ""}|${e.title}`,
    title: e.title,
    body: [e.title, `${e.date}${e.time ? ` ${e.time}` : ""}`, e.desc ?? ""].filter(Boolean).join("\n"),
    at: atOf(e.date, e.time),
    meta: { date: e.date, time: e.time ?? "", google: true },
  }));
}

function noticeDocs(): MemoryDoc[] {
  return NoticeHistory.all().map((e) => ({
    source: "notices",
    sourceId: String(e.id),
    title: e.who || e.label,
    body: [`${e.label} · ${e.who}`, e.text, e.rom ?? ""].filter(Boolean).join("\n"),
    at: e.at,
    meta: { kind: e.kind, app: e.app, label: e.label },
  }));
}

/** Sends the sources whose version moved (or all of them, when forced). */
async function flush(force: boolean): Promise<void> {
  const jobs: { source: "calendar" | "gcal" | "notices"; version: number; docs: () => MemoryDoc[] }[] = [
    { source: "calendar", version: Calendar.version(), docs: calendarDocs },
    { source: "gcal", version: Gcal.version(), docs: gcalDocs },
    { source: "notices", version: NoticeHistory.version(), docs: noticeDocs },
  ];
  for (const job of jobs) {
    if (!force && seen[job.source] === job.version) continue;
    seen[job.source] = job.version;
    if (!enabled(job.source)) continue;
    try {
      await Bridge.memoryReplaceSource(job.source, job.docs());
    } catch (err) {
      // Memory being off must never break the calendar or the notices.
      console.error(`[miku] memory: ${job.source} not indexed`, err);
    }
  }
}

/** A change somewhere: one push two seconds later, however many events came. */
function schedule(): void {
  if (timer != null) return;
  timer = window.setTimeout(() => {
    timer = null;
    void flush(false);
  }, DEBOUNCE_MS);
}

/** Starts the push at boot and follows the three sources from then on. */
export async function start(): Promise<void> {
  if (started) return;
  started = true;
  enabledKey = JSON.stringify(State.settings.memorySources ?? {});
  State.subscribe(schedule);
  // A rebuild, from Settings or the command bar, wants the island's sources
  // back; a settings save may have flipped one of their switches.
  void onEvent<unknown>("memory-reindex", () => void flush(true));
  // The settings arrive in the payload: this listener runs before the one that
  // copies them into State, so reading State alone would see the old switches.
  void onEvent<Settings>("settings-changed", (next) => {
    const key = JSON.stringify(next.memorySources ?? {});
    if (key === enabledKey) return;
    enabledKey = key;
    State.settings = { ...State.settings, memorySources: next.memorySources ?? State.settings.memorySources };
    void flush(true);
  });
  await flush(true);
}
