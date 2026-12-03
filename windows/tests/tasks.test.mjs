// The Today page's own quick tasks (src/core/tasks.ts): a title, an optional
// day, a tick — kept in this computer's localStorage and nowhere else.

import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};
// State.notify() is all these mutations touch; the real State is the page's.
const { State, DEFAULT_SETTINGS } = await import("../src/core/state.ts");
State.settings = { ...DEFAULT_SETTINGS };
const Tasks = await import("../src/core/tasks.ts");

test("a task is written, trimmed, and an empty one is not", () => {
  const task = Tasks.add({ title: "  Buy milk  ", due: "2026-12-04" });
  assert.equal(task.title, "Buy milk");
  assert.equal(task.due, "2026-12-04");
  assert.equal(task.done, false);
  assert.equal(Tasks.add({ title: "   " }), null);
});

test("open tasks come before done ones, the day order inside each", () => {
  Tasks.add({ title: "Later", due: "2026-12-09" });
  Tasks.add({ title: "Sooner", due: "2026-12-03" });
  // By day, the earliest first; the id breaks a tie.
  assert.deepEqual(Tasks.open().map((t) => t.title), ["Sooner", "Buy milk", "Later"]);

  const first = Tasks.open()[0];
  Tasks.toggle(first.id);
  assert.equal(Tasks.list().at(-1).title, first.title, "done tasks sink");
  assert.ok(!Tasks.open().some((t) => t.id === first.id));
});

test("a tick and a removal each move the version the deck's page key reads", () => {
  const task = Tasks.add({ title: "Temporary", due: "2026-12-20" });
  const before = Tasks.version();
  Tasks.toggle(task.id);
  assert.ok(Tasks.version() > before);
  const length = Tasks.list().length;
  Tasks.remove(task.id);
  assert.equal(Tasks.list().length, length - 1);
  assert.ok(Tasks.version() > before + 1);
});

test("the list survives as it stands in localStorage", () => {
  const raw = JSON.parse(store.get("miku.tasks.manual"));
  assert.ok(Array.isArray(raw));
  const milk = raw.find((t) => t.title === "Buy milk");
  assert.equal(milk.due, "2026-12-04");
  assert.equal(milk.done, false);
  // The one ticked in the earlier test is the one stored ticked.
  assert.equal(raw.find((t) => t.title === "Sooner").done, true);
});

test("done tasks older than a month are dropped", () => {
  const old = Tasks.add({ title: "Old and done" });
  Tasks.toggle(old.id);
  Tasks.prune(Date.now() + 40 * 24 * 60 * 60_000);
  assert.ok(!Tasks.list().some((t) => t.id === old.id));
});
