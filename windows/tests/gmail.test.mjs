// Gmail's read-only numbers (src/core/gmail.ts): what the Rust watch reports,
// brought in the shape it promises, the last counts kept through a failure —
// and the morning line reading the count.

import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};

const Gmail = await import("../src/core/gmail.ts");
const B = await import("../src/core/briefing.ts");
const calendar = await import("../src/core/calendar.ts");

test("the numbers start at nothing", () => {
  assert.deepEqual(Gmail.status(), { today: 0, unread: 0, newest: [] });
  assert.equal(Gmail.error(), null);
});

test("a look's answer lands as it came, junk dropped", () => {
  Gmail.apply({ today: 3, unread: 12, newest: [{ from: "Rin", subject: "Halo" }, { junk: true }, null, 5] });
  assert.deepEqual(Gmail.status(), { today: 3, unread: 12, newest: [{ from: "Rin", subject: "Halo" }] });
  assert.equal(Gmail.error(), null);
});

test("a failed look keeps the last counts and says why", () => {
  Gmail.apply({ today: 3, unread: 12, newest: [] });
  Gmail.fail("Error: [ALERT] Application-specific password required");
  assert.equal(Gmail.error(), "[ALERT] Application-specific password required");
  assert.equal(Gmail.status().unread, 12);
  // A good look lets the reason go.
  Gmail.apply({ today: 0, unread: 12, newest: [] });
  assert.equal(Gmail.error(), null);
});

test("nonsense is refused without throwing", () => {
  Gmail.apply(null);
  Gmail.apply("bukan angka");
  Gmail.apply(undefined);
  assert.deepEqual(Gmail.status(), { today: 0, unread: 12, newest: [] });
});

test("the morning line reads Gmail's count with the rest", async () => {
  Gmail.apply({ today: 2, unread: 2, newest: [] });
  calendar.add({ date: "2026-12-02", time: "14:00", title: "Rapat" });
  const b = B.composeBriefing(new Date(2026, 11, 2, 9, 0));
  assert.equal(b?.mail, 2);
  assert.equal(b?.events, 1);
  // A quiet morning with mail to read still speaks.
  Gmail.apply({ today: 1, unread: 1, newest: [] });
  calendar.remove(calendar.list().map((e) => e.id));
  const quiet = B.composeBriefing(new Date(2026, 11, 2, 9, 0));
  assert.equal(quiet?.mail, 1);
  assert.equal(quiet?.events, 0);
  Gmail.apply({ today: 0, unread: 0, newest: [] });
  assert.equal(B.composeBriefing(new Date(2026, 11, 2, 9, 0)), null);
});
