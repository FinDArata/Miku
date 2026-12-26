// The numbers of the lyrics ribbon (docs/mockups/approved-designs.html, "Pita
// lirik"): the song's words in one running line at rest, the usual strip while
// the pointer is on it. Pure, so it can be tested; island.ts draws with them.

import { STAGE_H, STRIP_H } from "../core/layout";
import { cubicBezier } from "../core/anim";
import { CHIBI_W } from "../mochi/chibi";

export const RIBBON_OPEN = { ms: 380, ease: cubicBezier(0.3, 1.2, 0.4, 1) };
export const RIBBON_CLOSE = { ms: 300, ease: cubicBezier(0.22, 1, 0.36, 1) };
/** A pointer crossing the screen's edge opens nothing; one that slips off comes back in time. */
export const RIBBON_IN_MS = 120;
export const RIBBON_OUT_MS = 250;
/** Seconds from one side of her sway to the other and back. */
export const BEAT = 2.4;

/** The strip is open while the pointer is on it, and never under news: news wins. */
export const stripOpen = (pointer: boolean, news: boolean) => pointer && !news;

/** How far between ribbon (0) and strip (1) the island's height stands. */
export const stripProgress = (h: number) => Math.max(0, Math.min(1, (h - STRIP_H) / (STAGE_H - STRIP_H)));

const mix = (a: number, b: number, p: number) => a + (b - a) * p;

/** Her size and place in a 94×90 canvas: a bust in the ribbon, growing down to the strip's floor. */
export function mikuPlace(p: number): { k: number; x: number; y: number } {
  const k = mix(0.1, 80 / CHIBI_W, p);
  return { k, x: mix(34, 46, p) - 260 * k, y: mix(44.5, 83.4, p) - 480 * k };
}

/**
 * Each part turns around its own joint, never stretched: the body leans a little
 * against the head, the tails hang from it and trail, the right one later and
 * less. `dip` is a small drop into each side, never up into the screen's edge.
 */
export function mikuSway(t: number, groove: number, p: number) {
  const beat = (t * Math.PI * 2) / BEAT;
  const much = groove * mix(1, 0.5, p);
  const turn = 14 * much * Math.sin(beat);
  return {
    joints: {
      body: -3 * much * Math.sin(beat - 0.4),
      head: turn,
      tails: [1 - turn + 12 * much * Math.cos(beat - 0.5), -1 - turn + 9 * much * Math.cos(beat - 1)] as [number, number],
    },
    dip: (16 * much * (1 - Math.cos(2 * beat))) / 2,
  };
}
