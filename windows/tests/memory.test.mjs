// The island's side of Memory (src/core/memory-sync.ts): what the calendar,
// Google's copy and the notice history become as documents, and a source
// switched off staying out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { calls, emit, sent } from "./tauri.mjs";
import { installFakeDom } from "./fakedom.mjs";

installFakeDom();

// The three sources load from localStorage when their module is first read.
const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};

storage.set("miku.calendar.events", JSON.stringify([
  { id: 7, date: "2026-12-02", time: "10:00", title: "Rapat desain" },
]));
storage.set("miku.notices.history", JSON.stringify([
  { id: 11, at: 1_700_000_000_000, kind: "chat", app: "line", color: "#000", label: "LINE", who: "Rin", text: "Rapat jam 10", read: false },
]));
storage.set("miku.calendar.gcal", JSON.stringify({
  fetchedAt: 1_700_000_000_000,
  entries: [{ date: "2026-12-03", time: "14:30", title: "Review", desc: "https://meet.example.com/x" }],
}));

const { DEFAULT_SETTINGS, State } = await import("../src/core/state.ts");
State.settings = { ...DEFAULT_SETTINGS, memorySources: {} };
const { start } = await import("../src/core/memory-sync.ts");

const pushed = (source) =>
  sent("memory_replace_source").filter((args) => args?.source === source).map((args) => args.docs);

test("the calendar, Google's events and the notices reach Memory as documents", async () => {
  await start();
  const calendar = pushed("calendar");
  assert.equal(calendar.length, 1);
  assert.deepEqual(calendar[0].map((d) => [d.source, d.sourceId, d.title]), [["calendar", "7", "Rapat desain"]]);
  assert.equal(calendar[0][0].at, new Date("2026-12-02T10:00").getTime());

  const gcal = pushed("gcal");
  assert.equal(gcal.length, 1);
  assert.equal(gcal[0][0].title, "Review");
  assert.match(gcal[0][0].body, /meet\.example\.com/);

  const notices = pushed("notices");
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0].sourceId, "11");
  assert.match(notices[0][0].body, /Rapat jam 10/);
});

test("a source switched off in Settings is not pushed, and a rebuild asks again", async () => {
  State.settings = {
    ...State.settings,
    memorySources: { ...State.settings.memorySources, gcal: false },
  };
  const before = pushed("gcal").length;
  emit("settings-changed", State.settings);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pushed("gcal").length, before, "the switch keeps it out");

  const seen = calls.length;
  emit("memory-reindex", null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls.length > seen, "the rebuild re-pushes the island's sources");
  assert.equal(pushed("gcal").length, before, "still switched off");
  assert.ok(pushed("notices").length >= 2, "the enabled ones go again");
});
