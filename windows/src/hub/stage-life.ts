// The weather around the menu's Miku, kept out of the DOM so it can be tested.

import type { MikuVariantId } from "../mochi/variants";

// ── The weather ───────────────────────────────────────────────────────────────

/** Which confetti drifts around her, by the Miku on stage. */
export type Weather = "snow" | "petal" | "sparkle";

/**
 * Snow Miku brings snow, Sakura Miku petals, the classic one the stage's own
 * teal sparks. Asked every frame by the weather canvas, so it follows a variant
 * picked in the wardrobe without the page being rebuilt.
 */
export function weatherFor(variant: MikuVariantId): Weather {
  switch (variant) {
    case "snow": return "snow";
    case "sakura": return "petal";
    default: return "sparkle";
  }
}
