// Where everything in the Miku window lives: the sections (one bubble each), their
// tabs, the eight parts of Settings, and where an old page id or a settings
// anchor lands now. Pure data: no DOM.

import { t } from "../i18n/i18n";
import type { ChibiPose } from "../mochi/chibi";
import type { PageId } from "./shell";
import type { PropName } from "./props";

export interface PageTab {
  id: PageId;
  title: () => string;
  /** The line under the page's title. */
  sub?: () => string;
}

export interface Section {
  id: PageId;
  title: () => string;
  pose: ChibiPose;
  prop: PropName;
  tabs?: PageTab[];
}

export type SettingsPart = "general" | "island" | "sounds" | "lyrics" | "dictation" | "ai" | "shortcuts" | "privacy";

export const SETTINGS_PARTS: { id: SettingsPart; title: () => string }[] = [
  { id: "general", title: () => t("General") },
  { id: "island", title: () => t("Island") },
  { id: "sounds", title: () => t("Sound & notifications") },
  { id: "lyrics", title: () => t("Lyrics") },
  { id: "dictation", title: () => t("Dictation & microphone") },
  { id: "ai", title: () => t("AI & accounts") },
  { id: "shortcuts", title: () => t("Shortcuts") },
  { id: "privacy", title: () => t("Privacy & data") },
];

export const SECTIONS: Section[] = [
  {
    id: "dictation", title: () => t("Dictation"), pose: "singing", prop: "mic",
    tabs: [
      // The dictation key is filled in by the page: the shell knows the status.
      { id: "dictation", title: () => t("Dictation") },
      { id: "words", title: () => t("Words"), sub: () => t("The words Miku knows, and the phrases a trigger types for you.") },
      { id: "styles", title: () => t("Styles"), sub: () => t("Claude cleans up what you say, in the style of the app you write in.") },
      { id: "voice", title: () => "OK Miku", sub: () => t("Say « OK Miku », then ask anything: add a pill, play music, the weather, an email to prepare.") },
      { id: "insights", title: () => t("Statistics"), sub: () => t("What you dictated, how fast, and where.") },
    ],
  },
  { id: "notes", title: () => t("Notetaker"), pose: "happy", prop: "notepad" },
  { id: "remember", title: () => t("Remember"), pose: "love", prop: "book" },
  { id: "routines", title: () => t("Routines"), pose: "yawn", prop: "clock" },
  {
    id: "agents", title: () => t("Agents"), pose: "working", prop: "terminal",
    tabs: [
      { id: "agents", title: () => t("Agents & permissions"), sub: () => t("Agents that show on the island, and what they may do.") },
      { id: "pills", title: () => t("Active pills"), sub: () => t("The tabs on the island, and their keys.") },
    ],
  },
  { id: "mail", title: () => t("Mail"), pose: "surprised", prop: "letter" },
  { id: "wardrobe", title: () => t("Wardrobe"), pose: "wink", prop: "dress" },
  { id: "settings", title: () => t("Settings"), pose: "thinking", prop: "gear" },
];

/** Mail is classic Outlook: Linux has none. */
export function sectionsFor(platform: "windows" | "linux"): Section[] {
  return SECTIONS.filter((s) => platform === "windows" || s.id !== "mail");
}

/** Which part of Settings holds each anchor (search, deep links). */
export const ANCHOR_PART: Record<string, SettingsPart> = {
  "general.startup": "general", "general.language": "general", "general.update": "general", "flow.app": "general",
  "general.behavior": "island", "general.display": "island", "notch.all": "island",
  "general.sound": "sounds", "general.notices": "sounds", "general.notifysounds": "sounds",
  "general.lyrics": "lyrics",
  "flow.keys": "dictation", "flow.microphone": "dictation", "flow.recognition": "dictation", "flow.summary": "dictation",
  "chat.model": "ai", "chat.anthropic": "ai", "chat.subscriptions": "ai", "chat.others": "ai", "chat.local": "ai", "general.gmail": "ai",
  "shortcuts.global": "shortcuts", "shortcuts.island": "shortcuts",
  "flow.privacy": "privacy", "general.memory": "privacy",
};

/** Old ids that open a part of Settings. */
const PART_OF: Partial<Record<string, SettingsPart>> = {
  general: "general", chat: "ai", shortcuts: "shortcuts", settingsView: "dictation", flowsettings: "dictation",
  islandSettings: "island", notch: "island",
};

/** Old ids that are now another page. */
const MOVED: Partial<Record<string, PageId>> = {
  dictionary: "words", snippets: "words", mailOverview: "mail", mailRules: "mail", mailBanned: "mail", mailVIP: "mail",
};

/** The old Mail pages are parts of one page now: each still lands on its own. */
const MAIL_PART: Partial<Record<string, string>> = { mailRules: "mail.rules", mailBanned: "mail.banned", mailVIP: "mail.vip" };

export interface Target {
  section: Section;
  /** The tab drawn, or the section itself. */
  page: PageId;
  /** Settings only; null keeps the part shown last. */
  part: SettingsPart | null;
  anchor?: string;
}

/**
 * Where a page id (a `hub-page` event, a search hit, a saved routine) or a
 * settings anchor lands. "home" is the menu itself; null is nothing we know.
 */
export function resolve(target: string, anchor?: string): Target | "menu" | null {
  if (target === "home") return "menu";
  const wanted = anchor ?? (ANCHOR_PART[target] ? target : undefined);
  const part = (wanted ? ANCHOR_PART[wanted] : undefined) ?? PART_OF[target];
  const settings = SECTIONS[SECTIONS.length - 1];
  if (part || target === "settings") return { section: settings, page: "settings", part: part ?? null, anchor: wanted };
  const page = MOVED[target] ?? (target as PageId);
  const section = SECTIONS.find((s) => (s.tabs ? s.tabs.some((tab) => tab.id === page) : s.id === page));
  return section ? { section, page, part: null, anchor: anchor ?? MAIL_PART[target] } : null;
}

/** "Settings › Lyrics", "Dictation › Words", "Wardrobe": where a search hit lives. */
export function pageTitle(page: PageId, anchor?: string): string {
  const to = resolve(page, anchor);
  if (to === "menu" || !to) return page;
  const inner = to.part
    ? SETTINGS_PARTS.find((p) => p.id === to.part)?.title()
    : to.section.tabs?.find((tab) => tab.id === to.page)?.title();
  return inner && inner !== to.section.title() ? `${to.section.title()} › ${inner}` : to.section.title();
}
