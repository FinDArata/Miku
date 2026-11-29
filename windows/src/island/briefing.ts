// The good-morning card, once per launch: a beat after the whats-new slot —
// its three seconds and its retries have first claim on the capsule — and
// then every few seconds while the island is busy, like that controller. A
// quiet morning shows nothing at all, so six launches out of seven this
// opens nothing and costs a few cheap reads.

import { State } from "../core/state";

/** After the greeting and the whats-new slot; then every few seconds. */
const FIRST_DELAY_MS = 12000;
const RETRY_MS = 5000;
const RETRIES = 12;

/** What the controller needs: the card, refused when it cannot show now. */
export interface BriefingHost {
  /** False when it cannot show now, or when the day has nothing to say. */
  briefing(): boolean;
}

class BriefingController {
  private started = false;

  /** At launch, once: after the greeting, when the island is quiet. */
  launch(host: BriefingHost) {
    if (this.started) return;
    this.started = true;
    const attempt = (n: number) => {
      window.setTimeout(() => {
        if (State.paused || State.pendingApproval || !host.briefing()) {
          // Busy, or nothing to say: a few retries, then this launch gives up.
          if (n < RETRIES) attempt(n + 1);
        }
      }, n === 0 ? FIRST_DELAY_MS : RETRY_MS);
    };
    attempt(0);
  }
}

export const Briefing = new BriefingController();
