// Human labels for every memory source. Shared by the island's command bar and
// the hub's Remember page so a badge reads the same everywhere.
import type { MemorySource } from "./bridge";
import { t } from "../i18n/i18n";

/** The order results are stacked in: Miku's own words first. */
export const MEMORY_SOURCE_ORDER: readonly MemorySource[] = [
  "notes",
  "remembered",
  "calendar",
  "gcal",
  "mail",
  "gmail",
  "notices",
  "agent",
];

export function memorySourceLabel(source: MemorySource): string {
  switch (source) {
    case "notes":
      return t("Notetaker");
    case "remembered":
      return t("Remembered");
    case "calendar":
      return t("Calendar");
    case "gcal":
      return t("Google Calendar");
    case "mail":
      return t("Mail");
    case "gmail":
      return t("Gmail");
    case "notices":
      return t("Notices");
    case "agent":
      return t("Agents");
  }
}
