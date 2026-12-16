// The closed island (src/core/closed.ts): what stays at the top of the screen
// once the island is folded, where a Mac has its notch.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLOSED_ISLANDS, CLOSED_MAX_W, CLOSED_MIN_W, CLOSED_PAD, closedContent, closedIsland, closedWidth, compactClock,
} from "../src/core/closed.ts";

const NOW = new Date(2026, 10, 2, 20, 28);
const input = (over = {}) => ({ now: NOW, locale: "en-GB", planUsage: null, music: null, ...over });

test("an unknown or missing choice reads as Mochi, the Mac's own look", () => {
  assert.equal(closedIsland(undefined), "mochi");
  assert.equal(closedIsland("sparkles"), "mochi");
  for (const style of CLOSED_ISLANDS) assert.equal(closedIsland(style), style);
});

test("Mochi, the empty island and no island show no line", () => {
  for (const style of ["empty", "hidden"]) assert.equal(closedContent(style, input()), null);
  // Mochi's island is the synth strip: Miku, the equaliser, and the time.
  const synth = closedContent("mochi", input());
  assert.equal(synth?.eq, true);
  assert.ok(synth?.text);
});

test("the time, and the date with it", () => {
  assert.deepEqual(closedContent("time", input()), { text: "20:28", dot: null, note: false });
  const both = closedContent("datetime", input());
  assert.match(both.text, /2 Nov/);
  assert.match(both.text, /20:28$/);
});

test("Claude's usage with its colour, the time while there are no numbers yet", () => {
  assert.equal(closedContent("claude", input()).text, "20:28");
  const planUsage = {
    fiveHour: { usedPct: 48, resetsAt: NOW.getTime() + 3_600_000 },
    sevenDay: { usedPct: 20, resetsAt: NOW.getTime() + 86_400_000 },
    updatedAt: NOW.getTime(),
  };
  const shown = closedContent("claude", input({ planUsage }));
  assert.equal(shown.text, "Claude 48%");
  assert.equal(shown.dot, "#22C55E");
});

test("what plays, with its note; the time when nothing plays", () => {
  assert.equal(closedContent("music", input()).text, "20:28");
  const shown = closedContent("music", input({ music: { title: "Midnight City", artist: "M83" } }));
  assert.deepEqual(shown, { text: "Midnight City · M83", dot: null, note: true });
  assert.equal(closedContent("music", input({ music: { title: "Intro", artist: "" } })).text, "Intro");
});

test("the next event: its own style, and the quarter-hour takeover", () => {
  const soon = { text: "14:30 Standup · 5m", minutes: 5 };
  // The soonest style shows today's next event however far it is,
  // and the time when the day holds nothing ahead.
  assert.equal(closedContent("soonest", input({ soonest: soon })).text, "14:30 Standup · 5m");
  assert.equal(closedContent("soonest", input()).text, "20:28");
  // The time-like styles give way to it in the last quarter hour…
  assert.equal(closedContent("time", input({ soonest: soon })).text, "14:30 Standup · 5m");
  const both = closedContent("datetime", input({ soonest: soon }));
  assert.equal(both.text, "14:30 Standup · 5m");
  const mochi = closedContent("mochi", input({ soonest: soon }));
  assert.equal(mochi.text, "14:30 Standup · 5m");
  assert.equal(mochi.eq, undefined);
  // …and not a minute past it.
  const far = { text: soon.text, minutes: 20 };
  assert.equal(closedContent("time", input({ soonest: far })).text, "20:28");
  // A deliberate pick keeps its say, and a song keeps the capsule on the music.
  const planUsage = {
    fiveHour: { usedPct: 48, resetsAt: NOW.getTime() + 3_600_000 },
    sevenDay: { usedPct: 20, resetsAt: NOW.getTime() + 86_400_000 },
    updatedAt: NOW.getTime(),
  };
  assert.equal(closedContent("claude", input({ soonest: soon, planUsage })).text, "Claude 48%");
  const singing = closedContent("mochi", input({ soonest: soon, music: { title: "Midnight City", artist: "M83" } }));
  assert.equal(singing.text, "Midnight City");
  assert.equal(singing.eq, true);
});

test("the island is as wide as its line, within bounds", () => {
  assert.equal(closedWidth(0), CLOSED_MIN_W);
  assert.equal(closedWidth(Number.NaN), CLOSED_MIN_W);
  assert.equal(closedWidth(100), 100 + CLOSED_PAD * 2);
  assert.equal(closedWidth(100, 12), 112 + CLOSED_PAD * 2);
  assert.equal(closedWidth(5000), CLOSED_MAX_W);
});

test("the compact island's clock fits the narrow middle without running under Miku", () => {
  // Widths as Segoe UI renders them at 12px: the 12-hour English face is the tight one.
  const w = (s) => ({ "12:22 PM": 48, "Dec 16": 35, "Dec 16  12:22 PM": 89, "12.22": 27, "16 Des": 34, "16 Des  12.22": 61 }[s] ?? 999);
  // Date and time side by side only when the room (between head and gauge) holds both.
  assert.deepEqual(compactClock("16 Des", "12.22", 76, w), { text: "16 Des  12.22", stack: false, tight: false });
  assert.deepEqual(compactClock("Dec 16", "12:22 PM", 76, w), { text: "Dec 16\n12:22 PM", stack: true, tight: false });
  // With the plan gauge taking the right end only 67px stay: still two lines, never wider.
  assert.deepEqual(compactClock("Dec 16", "12:22 PM", 67, w), { text: "Dec 16\n12:22 PM", stack: true, tight: false });
  // A date too wide for the room is dropped before anything spills out; an over-wide time shrinks.
  assert.deepEqual(compactClock("very long date", "12:22 PM", 40, w), { text: "12:22 PM", stack: false, tight: true });
  assert.deepEqual(compactClock("very long date", "12.22", 40, w), { text: "12.22", stack: false, tight: false });
});
