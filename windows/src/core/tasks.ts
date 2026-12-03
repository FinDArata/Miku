// The Today page's own quick tasks: a title, an optional day it is due, and a
// tick. They live in localStorage of the island's own window, next to the
// calendar and the notice history — nothing leaves this computer.
//
// This is deliberately not the Notetaker's to-do list and not an agent's
// (core/agent-live.ts): those belong to their owners and are shown read-only or
// toggled through their own command. A manual task is yours, and ticking it
// only ticks this list.

import { State } from "./state";

/** One quick task of the user's own. */
export interface ManualTask {
  id: number;
  title: string;
  /** "YYYY-MM-DD", when it matters — optional. */
  due?: string;
  done: boolean;
  /** Unix ms it was written, so the list keeps its order. */
  createdAt: number;
}

const KEY = "miku.tasks.manual";
/** Done tasks are kept this long, then quietly dropped. */
const KEEP_DONE_MS = 30 * 24 * 60 * 60_000;

let nextId = 1;
let entries: ManualTask[] = load();
/** Rises at every change: the deck's page key reads this instead of
 * stringifying the whole list on every sync. */
let changes = 0;

/** How many times the tasks changed (deck pageKey). */
export function version(): number {
  return changes;
}

function load(): ManualTask[] {
  try {
    const raw = window.localStorage?.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const list = (parsed as ManualTask[]).filter(
      (t) =>
        t && typeof t.title === "string" && typeof t.id === "number" &&
        (t.due === undefined || /^\d{4}-\d{2}-\d{2}$/.test(String(t.due))),
    );
    nextId = list.reduce((m, t) => Math.max(m, t.id), 0) + 1;
    return list.map((t) => ({
      id: t.id,
      title: t.title,
      due: t.due,
      done: t.done === true,
      createdAt: typeof t.createdAt === "number" ? t.createdAt : 0,
    }));
  } catch {
    return [];
  }
}

function save() {
  try {
    window.localStorage?.setItem(KEY, JSON.stringify(entries));
  } catch {
    // Full or blocked storage: the tasks just stay in memory.
  }
}

function changed() {
  changes++;
  save();
  State.notify();
}

/** Every task, open ones before done ones, the oldest first inside each. */
export function list(): ManualTask[] {
  return [...entries].sort((a, b) => Number(a.done) - Number(b.done) || (a.due ?? "").localeCompare(b.due ?? "") || a.id - b.id);
}

/** The tasks still to do. */
export function open(): ManualTask[] {
  return list().filter((t) => !t.done);
}

/** Notes a task down. */
export function add(n: { title: string; due?: string }): ManualTask | null {
  const title = n.title.trim();
  if (!title) return null;
  const due = n.due?.trim() || undefined;
  const task: ManualTask = { id: nextId++, title, due, done: false, createdAt: Date.now() };
  entries.push(task);
  changed();
  return task;
}

/** Ticks or untick a task. */
export function toggle(id: number): void {
  const task = entries.find((t) => t.id === id);
  if (!task) return;
  task.done = !task.done;
  changed();
}

/** Takes a task off the list. */
export function remove(id: number): void {
  const before = entries.length;
  entries = entries.filter((t) => t.id !== id);
  if (entries.length === before) return;
  changed();
}

/** Drops done tasks older than a month. */
export function prune(now = Date.now()): void {
  const before = entries.length;
  entries = entries.filter((t) => !t.done || t.createdAt === 0 || now - t.createdAt < KEEP_DONE_MS);
  if (entries.length !== before) changed();
}

/** The local "YYYY-MM-DD" of a day, as `due` writes it. */
export function dayKey(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
