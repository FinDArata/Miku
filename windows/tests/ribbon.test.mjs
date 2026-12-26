// The lyrics ribbon (src/island/ribbon.ts, core/layout.ts): thin at rest, the
// strip under the pointer, never open under news.
import { test } from "node:test";
import assert from "node:assert/strict";

const { islandSize } = await import("../src/core/layout.ts");
const { mikuPlace, mikuSway, stripOpen, stripProgress } = await import("../src/island/ribbon.ts");

test("the song's island is a ribbon at rest and the strip under the pointer", () => {
  assert.deepEqual(islandSize("compact", "overview", true), { w: 372, h: 32 });
  assert.deepEqual(islandSize("compact", "overview", true, true), { w: 372, h: 90 });
  assert.deepEqual(islandSize("compact", "overview", false, true), islandSize("compact", "overview"));
});

test("news wins over the pointer, and the ribbon opens again after it", () => {
  assert.equal(stripOpen(true, false), true);
  assert.equal(stripOpen(true, true), false);
  assert.equal(stripOpen(false, false), false);
});

test("the way between them is measured from the height, overshoot included", () => {
  assert.deepEqual([32, 61, 90, 101, 20].map(stripProgress), [0, 0.5, 1, 1, 0]);
  assert.ok(mikuPlace(0).k < mikuPlace(1).k);
});

test("she sways at her joints, and holds still when the song does", () => {
  const moving = mikuSway(0.6, 1, 1).joints;
  assert.notEqual(moving.head, 0);
  const paused = mikuSway(0.6, 0, 1);
  assert.equal(paused.joints.head, 0);
  assert.equal(paused.dip, 0);
});

test("the card is as tall as its words, down to one line, and never cuts Miku", async () => {
  const { cardHeight } = await import("../src/lyrics/state.ts");
  assert.equal(cardHeight(33.4, 0), 40);
  assert.equal(cardHeight(120.2, 0), 121);
  assert.equal(cardHeight(33, 66), 66);
});
