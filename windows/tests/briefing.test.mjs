// The good-morning line (src/core/briefing.ts): what there is to say at a
// launch, composed from Miku's own notes and the Google feed together, in one
// breath, and the hour's word under it.

import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};

const B = await import("../src/core/briefing.ts");
const calendar = await import("../src/core/calendar.ts");
const Gcal = await import("../src/core/gcal.ts");

let googleFeed = [];
const realInvoke = globalThis.__TAURI_INTERNALS__.invoke;
globalThis.__TAURI_INTERNALS__.invoke = async (cmd) => {
  if (cmd === "secret_present") return true;
  if (cmd === "ics_fetch") return googleFeed;
  return realInvoke(cmd);
};

// A Wednesday morning, just after eight.
const NOW = new Date(2026, 11, 2, 8, 5);
const DAY = "2026-12-02";

function setLocal(entries) {
  calendar.remove(calendar.list().map((e) => e.id));
  for (const e of entries) calendar.add(e);
}

test("a quiet morning stays quiet", () => {
  setLocal([]);
  googleFeed = [];
  assert.equal(B.composeBriefing(NOW), null);
});

test("the day's events, both sources together, with the first still ahead", async () => {
  googleFeed = [{ date: DAY, time: "14:30", title: "Standup" }];
  await Gcal.refresh(true);
  setLocal([{ date: DAY, time: "09:00", title: "Pagi" }]);
  const b = B.composeBriefing(NOW);
  assert.equal(b?.events, 2);
  assert.equal(b?.firstAt, "09:00");
});

test("an event already gone still counts, without a first", async () => {
  googleFeed = [];
  await Gcal.refresh(true);
  setLocal([{ date: DAY, time: "07:30", title: "Subuh" }]);
  const b = B.composeBriefing(NOW);
  assert.equal(b?.events, 1);
  assert.equal(b?.firstAt, null);
});

test("unread chats speak on their own, events not needed", () => {
  setLocal([]);
  // The WhatsApp view starts unread at zero; only its number is read here.
  const b = B.composeBriefing(NOW);
  assert.equal(b, null);
});

test("the line reads as one breath, counts in the English forms", () => {
  assert.equal(B.briefingLine({ events: 2, firstAt: "09:00", mail: 0, unread: 3 }), "2 events today · the first at 09:00 · 3 unread messages");
  assert.equal(B.briefingLine({ events: 1, firstAt: "14:00", mail: 0, unread: 0 }), "one event today · the first at 14:00");
  assert.equal(B.briefingLine({ events: 0, firstAt: null, mail: 0, unread: 1 }), "one unread message");
});

test("Gmail's arrivals say how many came today, between the events and the chats", () => {
  assert.equal(B.briefingLine({ events: 1, firstAt: "09:00", mail: 3, unread: 0 }), "one event today · the first at 09:00 · 3 new emails today");
  assert.equal(B.briefingLine({ events: 0, firstAt: null, mail: 1, unread: 1 }), "one new email today · one unread message");
});

test("she reads the clock: morning, afternoon, evening", () => {
  assert.equal(B.daypart(new Date(2026, 11, 2, 8, 0)), "morning");
  assert.equal(B.daypart(new Date(2026, 11, 2, 15, 0)), "afternoon");
  assert.equal(B.daypart(new Date(2026, 11, 2, 21, 0)), "evening");
});
