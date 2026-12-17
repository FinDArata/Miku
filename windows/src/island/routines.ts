// The island's side of Rutinitas Miku: listens for the Rust clock's
// "routine-fire" events and runs each routine with the island's own
// capabilities (memory store, notices, browser, hub pages).
//
// main.ts calls registerRoutines(island) once the island exists. Views that
// need to run a routine now go through runRoutineNow, which uses these deps
// when they are registered.

import { Bridge, onEvent } from "../core/bridge";
import {
  fireFor,
  runRoutine,
  type Routine,
  type RoutineDeps,
  type RoutineFire,
  type RoutinePage,
} from "../core/routines";
import { t } from "../i18n/i18n";

let deps: RoutineDeps | null = null;

/** A firing for "Run now" / the command bar: the same shape the clock sends. */
export function fireNow(routine: Routine, reason = "manual", now: Date = new Date()): RoutineFire {
  return fireFor(routine, reason, now);
}

export interface RoutineHost {
  /** A notice card on the island. */
  notify: (notice: { title: string; body: string }) => void;
}

/** Registers the island's deps and starts listening to the Rust clock. */
export function registerRoutines(host: RoutineHost): void {
  deps = {
    notify: (notice) => host.notify(notice),
    remember: (text, title) => Bridge.memoryRemember(text, title ?? null),
    ask: (prompt) => Bridge.memoryAsk(prompt),
    openUrl: (url) => Bridge.openUrl(url),
    openPage: (page) => Bridge.openSettingsOn(page),
  };
  void onEvent<RoutineFire>("routine-fire", (fire) => {
    void runRoutineFire(fire);
  });
}

/** Runs one firing with the registered deps. No deps → nothing happens. */
export async function runRoutineFire(fire: RoutineFire): Promise<void> {
  if (!deps) return;
  await runRoutine(fire, deps, t);
}

/** Runs a routine now ("Run now" in the hub, `> rutinitas` in the bar). */
export async function runRoutineNow(routine: Routine, reason = "manual"): Promise<void> {
  await runRoutineFire(fireNow(routine, reason));
}

/** Whether the island's deps are registered (the hub window's are not). */
export function routinesReady(): boolean {
  return deps !== null;
}

/** For the hub window, which has no island: same actions, its own host. */
export function standaloneDeps(host: RoutineHost, openPage: (page: RoutinePage) => void): RoutineDeps {
  return {
    notify: (notice) => host.notify(notice),
    remember: (text, title) => Bridge.memoryRemember(text, title ?? null),
    ask: (prompt) => Bridge.memoryAsk(prompt),
    openUrl: (url) => Bridge.openUrl(url),
    openPage: (page) => openPage(page),
  };
}
