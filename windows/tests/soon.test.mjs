// The calendar speaking up (src/core/soon.ts): today's next timed event from
// Miku's own notes and the Google feed together, the join link in a
// description, and the five-minute card's once-per-event ledger. The entries
// go in the way the app puts them there: calendar.add for Miku's notes, the
// real ics_fetch through the bridge for Google's.

import { test } from "node:test";
import assert from "node:assert/strict";

// Storage is stubbed before the modules load (they read it on waking), and
// the bridge's commands are answered here: the feed is whatever the test set.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};

const Soon = await import("../src/core/soon.ts");
const calendar = await import("../src/core/calendar.ts");
const Gcal = await import("../src/core/gcal.ts");

let googleFeed = [];
const realInvoke = globalThis.__TAURI_INTERNALS__.invoke;
globalThis.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
  if (cmd === "secret_present") return true;
  if (cmd === "ics_fetch") return googleFeed;
  return realInvoke(cmd, args);
};

// A Wednesday afternoon: an event has begun, another is five minutes away,
// a third is later still.
const NOW = new Date(2026, 11, 2, 14, 25);
const DAY = "2026-12-02";

function setLocal(entries) {
  calendar.remove(calendar.list().map((e) => e.id));
  for (const e of entries) calendar.add(e);
}

async function setGoogle(entries) {
  googleFeed = entries;
  await Gcal.refresh(true);
}

test("the join link comes out of a description, bare or written", () => {
  assert.equal(Soon.joinUrlOf("Join: https://meet.google.com/abc-defg-hij"), "https://meet.google.com/abc-defg-hij");
  // Google writes it bare as often as not — a scheme is no requirement.
  assert.equal(Soon.joinUrlOf("meet.google.com/abc-defg-hij there"), "https://meet.google.com/abc-defg-hij");
  // The sentence's full stop is not the link's.
  assert.equal(Soon.joinUrlOf("Zoom: https://zoom.us/j/123456789."), "https://zoom.us/j/123456789");
  assert.equal(Soon.joinUrlOf("Teams, https://teams.microsoft.com/l/meetup-join/x here"), "https://teams.microsoft.com/l/meetup-join/x");
  // Any other address is nobody's meeting room.
  assert.equal(Soon.joinUrlOf("Read https://example.com/notes first"), undefined);
  assert.equal(Soon.joinUrlOf("no link at all"), undefined);
  assert.equal(Soon.joinUrlOf(undefined), undefined);
});

test("the countdown has no word in it: 25m, 1h05, 3h", () => {
  assert.equal(Soon.duration(25), "25m");
  assert.equal(Soon.duration(65), "1h05");
  assert.equal(Soon.duration(180), "3h");
  assert.equal(Soon.duration(60), "1h");
});

test("today's next event, from Miku's notes and Google's feed together", async () => {
  await setGoogle([
    { date: DAY, time: "14:30", title: "Standup", desc: "join: https://meet.google.com/abc-defg-hij" },
    { date: DAY, title: "Libur bersama" }, // an all-day event never speaks
    { date: DAY, time: "14:00", title: "Sudah mulai" },
    { date: "2026-12-03", time: "09:00", title: "Besok" },
  ]);
  setLocal([{ date: DAY, time: "15:00", title: "Retro" }]);
  const ev = Soon.nextTimedEvent(NOW);
  assert.equal(ev?.title, "Standup");
  assert.equal(ev?.minutes, 5);
  assert.equal(ev?.time, "14:30");
  assert.equal(ev?.joinUrl, "https://meet.google.com/abc-defg-hij");
  // An event begun already is no longer ahead; the next is then the later one.
  const later = Soon.nextTimedEvent(new Date(2026, 11, 2, 14, 31));
  assert.equal(later?.title, "Retro");
  assert.equal(later?.joinUrl, undefined);
  // The capsule's line: time, title, countdown.
  assert.equal(Soon.capsuleText(ev), "14:30 Standup · 5m");
});

test("the nearest wins, whoever owns it", async () => {
  setLocal([{ date: DAY, time: "14:35", title: "Tunjuk layar" }]);
  await setGoogle([{ date: DAY, time: "14:50", title: "Demo Google" }]);
  assert.equal(Soon.nextTimedEvent(NOW)?.title, "Tunjuk layar");
  setLocal([{ date: DAY, time: "15:00", title: "Retro" }]);
  assert.equal(Soon.nextTimedEvent(NOW)?.title, "Demo Google");
});

test("a quiet day says nothing", async () => {
  setLocal([]);
  await setGoogle([{ date: "2026-12-03", time: "09:00", title: "Besok" }]);
  assert.equal(Soon.nextTimedEvent(NOW), null);
});

test("the five-minute card fires once, and only once", async () => {
  setLocal([]);
  await setGoogle([{ date: DAY, time: "14:30", title: "Standup", desc: "meet.google.com/abc-defg-hij" }]);
  const due = Soon.dueCard(NOW);
  assert.equal(due?.title, "Standup");
  assert.ok(due?.joinUrl);
  // Told — never again, not on the next tick, not the minute after.
  Soon.markTold(due);
  assert.equal(Soon.dueCard(new Date(2026, 11, 2, 14, 26)), null);
  // More than five minutes out is not yet the card's turn.
  await setGoogle([{ date: DAY, time: "16:30", title: "Nanti" }]);
  assert.equal(Soon.dueCard(new Date(2026, 11, 2, 16, 0)), null);
  assert.notEqual(Soon.dueCard(new Date(2026, 11, 2, 16, 25)), null);
});
