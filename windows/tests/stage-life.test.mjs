// The weather around the menu's Miku (src/hub/stage-life.ts).

import { test } from "node:test";
import assert from "node:assert/strict";

const { weatherFor } = await import("../src/hub/stage-life.ts");

test("the weather follows the Miku on stage", () => {
  assert.equal(weatherFor("snow"), "snow");
  assert.equal(weatherFor("sakura"), "petal");
  assert.equal(weatherFor("classic"), "sparkle");
  // Anything the wardrobe hands over is one of the three.
  for (const id of ["classic", "snow", "sakura"]) {
    assert.ok(["snow", "petal", "sparkle"].includes(weatherFor(id)));
  }
});
