// The island's widget deck: what the island shows when it opens
// (docs/mockups/notch-widgets.png). Miku stands full-length on the left in a
// pose that follows the page; the page itself is a widget — the PC, the song,
// a focus timer, the weather, the next meeting, the agents. A bar on top
// switches pages (‹ ›, the page names, the mouse wheel).
//
// Data: the PC from widgets.rs (read every 3 s while that page is up), the song
// from the player (core/spotify.ts), the weather from Open-Meteo through
// widgets.rs once the user types a city, the meeting from the Cal.com pill
// when it is set up, the agents from State.tasks. The focus timer lives here.

import { h, svg } from "./dom";
import { ctx2d } from "../core/canvas";
import { ICONS } from "./icons";
import type { ViewActions, ViewHost } from "./views";
import { Bridge, type SystemSnapshot, type WeatherNow } from "../core/bridge";
import { State } from "../core/state";
import { Spotify, currentArtwork, formatTime, spotifyPosition } from "../core/spotify";
import { CHIBI_H, CHIBI_W, drawChibi, type ChibiPose } from "../mochi/chibi";
import { parseVariant, resolveVariantNow } from "../mochi/wardrobe";
import { POKE_LINES } from "../mochi/poke";
import { drawHoldingPhone } from "../mochi/props";
import type { Sulk } from "../mochi/engine";
import { N_, language, t, tn } from "../i18n/i18n";
import { Shelf, ageLabel, colorOf, sizeLabel, tagOf, type ShelfFilter } from "../core/shelf";
import { HOST_OS } from "../core/pills";
import { Catch, HANDS } from "./catch";
import { agentLive, elapsed, splitStep } from "../core/agent-live";
import * as NoticeHistory from "../island/history";
import * as Calendar from "../core/calendar";
import * as Gcal from "../core/gcal";
import * as Tasks from "../core/tasks";
import * as Gmail from "../core/gmail";
import { MAIL_ID } from "../core/mail";
import { todayModel, nothingNeedsYou, needStateLabel, type NoteTodo } from "../core/today";
import { openHandoff, statusLabel, folderName, outcomeOf, watchHandoff, type HandoffSession } from "../core/handoff";
import { duration } from "../core/soon";
import { openMemoryAsk } from "./memory";
import { Updates } from "../island/update";
import { isBusy, percent } from "../core/update";

export type DeckPage = "today" | "agents" | "calendar" | "notif" | "focus" | "music" | "weather" | "pc" | "meeting" | "shelf";

/** The page (and agent, or day) the deck opens on next time, asked by a notice or Memory. */
let wanted: { page: DeckPage; agent?: string; date?: string } | null = null;

/** Opens the deck on a page next time it shows — a notice about an agent opens on that agent. */
export function openDeckOn(page: DeckPage, agent?: string) {
  wanted = { page, agent };
}

/** Opens the calendar on a day (a Memory result): its events are already on screen. */
export function openCalendarOn(date: string) {
  wanted = { page: "calendar", date };
}

/** How long an agent that finished still opens the deck on the Agents page. */
const RECENT_MS = 2 * 60_000;

/**
 * An agent at work or waiting, or one that finished in the last two minutes
 * (`lastStepAt` says when it last did something): the deck opens on them.
 */
export function agentsActive(
  tasks: readonly { id: string; isIntegration: boolean; state: string }[],
  lastStepAt: (id: string) => number | undefined,
  now = Date.now(),
): boolean {
  return tasks.some((x) => {
    if (x.isIntegration) return false;
    if (["working", "thinking", "searching", "approval", "question"].includes(x.state)) return true;
    const at = lastStepAt(x.id);
    return (x.state === "finished" || x.state === "error") && at != null && now - at < RECENT_MS;
  });
}
export const DECK_PAGES: readonly DeckPage[] = ["today", "agents", "calendar", "notif", "focus", "music", "weather", "pc", "meeting", "shelf"];

/**
 * The part of the Today page key that changes when "+N more" reveals the rest.
 * The page cache rebuilds a page only when its key moves, so without this the
 * button would set its flag and draw nothing.
 */
export function todayAllKey(all: boolean): string {
  return `all:${all ? 1 : 0}`;
}

/** The next or previous page, wrapping round. */
export function stepPage(page: DeckPage, by: 1 | -1): DeckPage {
  const i = DECK_PAGES.indexOf(page);
  return DECK_PAGES[(i + by + DECK_PAGES.length) % DECK_PAGES.length];
}

/** WMO weather code → an icon and a few words. */
export function weatherLook(code: number): { icon: string; text: string } {
  if (code === 0) return { icon: "☀️", text: t("Clear") };
  if (code <= 2) return { icon: "🌤️", text: t("Partly cloudy") };
  if (code === 3) return { icon: "☁️", text: t("Cloudy") };
  if (code <= 48) return { icon: "🌫️", text: t("Fog") };
  if (code <= 57) return { icon: "🌦️", text: t("Drizzle") };
  if (code <= 67) return { icon: "🌧️", text: t("Rain") };
  if (code <= 77) return { icon: "🌨️", text: t("Snow") };
  if (code <= 82) return { icon: "🌧️", text: t("Showers") };
  return { icon: "⛈️", text: t("Thunderstorm") };
}

/** A machine busy enough to make Miku dizzy. */
export function pcStrained(s: { cpuPct: number; ramPct: number } | null): boolean {
  return !!s && (s.cpuPct >= 85 || s.ramPct >= 90);
}

/** How hard the machine works, for her pose on the PC page: calm, busy, strained. */
export function pcLoad(s: { cpuPct: number; ramPct: number } | null): "calm" | "busy" | "strained" {
  if (pcStrained(s)) return "strained";
  return s && (s.cpuPct >= 60 || s.ramPct >= 80) ? "busy" : "calm";
}

/** What a page's Miku needs to know to pick her pose. */
export interface PoseFacts {
  pcLoad: "calm" | "busy" | "strained";
  playing: boolean;
  /** The focus timer: "run" (focusing), "break", or "off" (not started or paused). */
  focus: "run" | "break" | "off";
  agentState: ChibiPose;
  rainSoon: boolean;
  unread: boolean;
  /** The Notif page has anything at all (read or not). */
  notices: boolean;
  shelved: boolean;
  /** The Calendar page holds at least one event today. */
  eventsToday: boolean;
  /** An agent is waiting on the user (approval, question, error). */
  needsYou: boolean;
}

/**
 * Miku's pose on each page: one of her own on every page, never the same
 * plain stand on all of them — at her laptop on the PC (thinking as it gets
 * busy, dizzy when it strains), holding her leek
 * while the music waits, ready (then thinking, then yawning) for a focus
 * round, a peace sign while no agent works.
 */
export function deckPose(page: DeckPage, f: PoseFacts): ChibiPose {
  switch (page) {
    case "pc": return f.pcLoad === "strained" ? "dizzy" : f.pcLoad === "busy" ? "thinking" : "working";
    case "music": return f.playing ? "singing" : "leek";
    case "focus": return f.focus === "run" ? "thinking" : f.focus === "break" ? "yawn" : "proud";
    case "weather": return f.rainSoon ? "approval" : "wave";
    case "meeting": return "finished";
    case "agents": return f.agentState === "idle" ? "wink" : f.agentState;
    // Unread: she holds her phone (tick draws it); all read, happy; nothing, asleep.
    case "notif": return f.unread ? "idle" : f.notices ? "happy" : "sleeping";
    case "shelf": return f.shelved ? "happy" : "wave";
    // Something to remember today: she holds her leek up as a marker; nothing, she waves.
    case "calendar": return f.eventsToday ? "leek" : "wave";
    // Today: an agent waiting, she stands to attention; unread mail, she waves;
    // nothing at all, she is simply pleased to see you.
    case "today": return f.needsYou ? "approval" : f.unread ? "wave" : "happy";
  }
}

/** Her phone holds still for users who asked for less motion. */
const REDUCED_MOTION = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

const FOCUS_MS = 25 * 60_000;
const BREAK_MS = 5 * 60_000;
const PC_EVERY_MS = 3000;
const WEATHER_EVERY_MS = 15 * 60_000;

const PAGE_NAMES: Record<DeckPage, string> = {
  pc: N_("PC"), music: N_("Music"), focus: N_("Focus"), weather: N_("Weather"), meeting: N_("Meeting"), agents: N_("Agents"), notif: N_("Notif"), shelf: N_("Shelf"), calendar: N_("Calendar"), today: N_("Today"),
};

function bar(pct: number, color: string): HTMLElement {
  const fill = h("i");
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  fill.style.background = color;
  return h("div", { class: "dk-bar" }, fill);
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

/** "1.2 MB/s", "340 KB/s". */
export function rate(bytesPerSecond: number): string {
  const b = Math.max(0, bytesPerSecond || 0);
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)}M`;
  return `${Math.round(b / 1024)}K`;
}

function uptime(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const min = Math.floor((seconds % 3600) / 60);
  return hrs > 0 ? `${hrs}h ${min}m` : `${min}m`;
}

export function buildDeck(actions: ViewActions): ViewHost {
  let page: DeckPage = "today";

  // ── The bar on top ──
  const tabs = new Map<DeckPage, HTMLElement>();
  const tabRow = h("div", { class: "dk-tabs" });
  for (const p of DECK_PAGES) {
    const b = h("button", { class: "dk-tab", text: t(PAGE_NAMES[p]) });
    b.addEventListener("click", () => go(p));
    tabs.set(p, b);
    tabRow.append(b);
  }
  const arrow = (dir: 1 | -1) => {
    const b = h("button", { class: "dk-arrow", title: dir > 0 ? t("Next") : t("Previous"), text: dir > 0 ? "›" : "‹" });
    b.addEventListener("click", () => go(stepPage(page, dir)));
    return b;
  };
  const icon = (title: string, path: string, onClick: () => void, stroke?: number) => {
    const b = h("button", { class: "dk-icon", title }, svg(path, 15, stroke ? { stroke } : {}));
    b.addEventListener("click", onClick);
    return b;
  };
  // A new version waits: a lit chip on the bar, a click opens the update card.
  const update = h("button", { class: "dk-update" }) as HTMLButtonElement;
  update.addEventListener("click", () => Updates.show());
  const syncUpdate = () => {
    const s = Updates.status;
    update.hidden = !s.latest;
    if (!s.latest) return;
    update.textContent = s.phase.kind === "downloading" ? `↓ ${percent(s.phase.fraction)}%`
      : isBusy(s.phase) ? "…" : `↑ ${s.latest.version}`;
    update.title = t("Miku {version} is out", { version: s.latest.version });
  };
  syncUpdate();
  const top = h("div", { class: "dk-top" },
    arrow(-1), tabRow, arrow(1),
    h("div", { class: "grow" }),
    update,
    icon(t("Ask"), ICONS.bubbleRound, () => actions.setView("prompt")),
    icon(t("Settings"), ICONS.gearLine, () => actions.openSettingsWindow(), 1.6),
    icon(t("Close"), ICONS.xmark, () => actions.collapse()),
  );

  // ── Miku, full length ──
  const miku = h("canvas", { class: "dk-miku" }) as HTMLCanvasElement;
  // What she says while she sulks, over her head (mochi/poke.ts).
  const sulkSay = h("div", { class: "dk-sulk", role: "status" });
  let sulk: Sulk | null = null;
  const left = h("div", { class: "dk-left" }, h("div", { class: "dk-floor" }), miku, sulkSay);

  // ── Pages ──
  const body = h("div", { class: "dk-body" });

  // PC
  let pc: SystemSnapshot | null = null;
  let pcTimer: number | null = null;
  const readPc = async () => {
    pc = await Bridge.widgetSystem();
    if (page === "pc") render();
  };

  // Weather
  let weather: WeatherNow | null = null;
  let weatherAt = 0;
  let weatherBusy = false;
  /** The city field is open again (the user asked to change the city). */
  let editingCity = false;
  const readWeather = async (city: string) => {
    editingCity = false;
    weatherBusy = true;
    render();
    weather = await Bridge.widgetWeather(city);
    weatherAt = Date.now();
    // The capsule wears it too, small.
    State.weatherBrief = weather ? `${weatherLook(weather.code).icon} ${Math.round(weather.temp)}°` : null;
    weatherBusy = false;
    State.settings.weatherCity = city;
    render();
  };

  // Focus
  let focusEnd: number | null = null;
  let focusLeft = FOCUS_MS;
  let onBreak = false;
  let rounds = 0;

  function go(p: DeckPage) {
    page = p;
    // Leaving the Notif or Shelf page disarms its clear button.
    NoticeHistory.disarmClear();
    Shelf.disarmClear();
    render();
    if (p === "shelf") void Shelf.refresh();
    if (p === "calendar") Calendar.prune();
    if (p === "pc") void readPc();
    if (p === "today") {
      Tasks.prune();
      void readNotesTodos();
      void readHandoffSessions();
    }
    if (p === "agents") void readHandoffSessions();
    const city = State.settings.weatherCity;
    if (p === "weather" && city && Date.now() - weatherAt > WEATHER_EVERY_MS) void readWeather(city);
  }

  function header(title: string, meta: string) {
    return h("div", { class: "dk-head" }, h("div", { class: "dk-title", text: title }), h("div", { class: "dk-meta", text: meta }));
  }
  function say(text: string) {
    return h("div", { class: "dk-say", text });
  }

  // ── Today (the deck's first page) ──
  /** The Notetaker's open to-dos, read with one small command (never transcripts). */
  let notesTodos: NoteTodo[] = [];
  let notesTodosBusy = false;
  /** Bumped when the list above changes, so the page key notices it. */
  let todayFeed = 0;
  /** The user asked to see every waiting agent and task, not the first few. */
  let todayAll = false;
  /** The last hand-off sessions, for the Agents page's own list. */
  let handoffSessions: HandoffSession[] = [];

  async function readNotesTodos() {
    if (notesTodosBusy) return;
    notesTodosBusy = true;
    try {
      const got = await Bridge.notesOpenTodos();
      notesTodos = got ?? [];
    } catch {
      // Notes switched off or the command failed: the list just stays as it was.
    } finally {
      notesTodosBusy = false;
      todayFeed++;
      if (page === "today") render();
    }
  }

  async function readHandoffSessions() {
    try {
      handoffSessions = (await Bridge.handoffSessions()) ?? [];
    } catch {
      handoffSessions = [];
    }
    todayFeed++;
    if (page === "agents" || page === "today") render();
  }

  /** Classic Outlook's unread count, when its pill reported one. */
  function outlookUnread(): number {
    const unread = (State.integrations[MAIL_ID]?.data as { unread?: unknown } | undefined)?.unread;
    return typeof unread === "number" && unread > 0 ? Math.floor(unread) : 0;
  }

  /** The Today page: needs you, next, to do, unread, ask — one screen. */
  function todayPage(): HTMLElement {
    const now = new Date();
    const model = todayModel({
      now,
      tasks: State.tasks,
      lastStepAt: (id) => agentLive(id).history.at(-1)?.at,
      manual: Tasks.list(),
      noteTodos: notesTodos,
      agentTodos: (id) => agentLive(id).todos,
      noticesUnread: NoticeHistory.unreadCount(),
      gmailUnread: Gmail.status().unread,
      outlookUnread: outlookUnread(),
    });
    const today = Calendar.dayKey(now);
    const date = now.toLocaleDateString(language(), { weekday: "long", day: "numeric", month: "long" });
    const head = header(t("Today").toUpperCase(), date);

    const sec = (label: string, count = 0) =>
      h("div", { class: "td-sec" }, h("span", { text: label }), count > 0 ? h("b", { text: String(count) }) : null);

    const hand = (ctx: { kind: "task" | "event" | "note" | "mail" | "memory"; title: string; detail?: string }) => {
      const b = h("button", { class: "td-hand", title: t("Hand to agent"), "aria-label": t("Hand to agent"), text: "→" });
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openHandoff(ctx);
        actions.setView("handoff");
      });
      return b;
    };

    // "+N more": the page shows the first few; this reveals the rest in the
    // list's own scroll rather than hiding them for good.
    const more = (n: number) => {
      const b = h("button", { class: "td-more", text: t("+{n} more", { n }) });
      b.addEventListener("click", () => {
        todayAll = true;
        render();
      });
      return b;
    };

    const parts: HTMLElement[] = [];
    // Needs you: the oldest wait first, one line each.
    if (model.needsYou.length) {
      parts.push(sec(t("Needs you"), model.needsYou.length));
      for (const need of todayAll ? model.needsYou : model.needsYou.slice(0, 2)) {
        // A question or a stop may have no tool step behind it: the state's own
        // word keeps the line from standing there blank.
        const last = agentLive(need.id).history.at(-1)?.label || needStateLabel(need.state);
        const row = h("button", { class: `td-need ${need.state}`, style: `--ac:${need.color}` },
          h("i"), h("b", { text: need.name }), h("span", { class: "td-dim", text: last.slice(0, 46) }),
          h("span", { class: "td-el", text: elapsed(Math.max(0, now.getTime() - need.since)) }));
        row.addEventListener("click", () => {
          agentPick = need.id;
          go("agents");
        });
        parts.push(row);
      }
      if (!todayAll && model.needsYou.length > 2) parts.push(more(model.needsYou.length - 2));
    }
    // Next: today's next timed event, its countdown and Join.
    if (model.next) {
      const ev = model.next;
      parts.push(sec(t("Next")));
      const join = ev.joinUrl
        ? h("button", { class: "td-join", text: t("Join") })
        : null;
      const row = h("div", { class: "td-next" },
        h("b", { class: "td-time", text: ev.time }),
        h("span", { class: "td-text", text: ev.title }),
        h("span", { class: "td-count", text: duration(ev.minutes) }),
        join ?? h("span"));
      row.addEventListener("click", () => {
        calDay = today;
        calY = now.getFullYear();
        calM = now.getMonth();
        calDayView = true;
        calAdding = false;
        calLinking = false;
        go("calendar");
      });
      join?.addEventListener("click", (e) => {
        e.stopPropagation();
        void Bridge.openUrl(ev.joinUrl!);
      });
      parts.push(row, h("div", { class: "td-nextrow" },
        h("span", { class: "td-dim", text: `${t("From your calendar")}` }),
        h("div", { class: "grow" }),
        hand({ kind: "event", title: ev.title, detail: `${ev.time} · ${date}` })));
    }
    // To do: manual tasks, the Notetaker's, then the agents' (read-only).
    const open = model.tasks;
    if (open.length) {
      parts.push(sec(t("To do"), open.length));
      for (const task of todayAll ? open : open.slice(0, 3)) {
        const mark = task.kind === "agent" ? h("span", { class: "td-ro", text: "▸" })
          : h("button", { class: `td-check${task.kind === "manual" ? "" : " note"}`, text: "☐" });
        const row = h("div", { class: `td-task ${task.kind}` },
          mark,
          h("span", { class: "td-text", text: task.text }),
          task.due ? h("span", { class: "td-due", text: task.due.slice(5) }) : null,
          hand({
            kind: "task",
            title: task.text,
            detail: [task.due ? `${t("Due")} ${task.due}` : "", task.kind === "note" ? t("From your notes") : ""].filter(Boolean).join(" · "),
          }),
        );
        if (task.kind === "manual") {
          mark.addEventListener("click", (e) => {
            e.stopPropagation();
            Tasks.toggle(Number(task.id));
            render();
          });
        } else if (task.kind === "note") {
          mark.addEventListener("click", (e) => {
            e.stopPropagation();
            void Bridge.notesToggleTodo(String(task.noteId), String(task.id)).then(() => readNotesTodos());
            notesTodos = notesTodos.filter((x) => !(x.noteId === task.noteId && x.id === task.id));
            todayFeed++;
            render();
          });
        } else {
          row.addEventListener("click", () => {
            if (task.agentId) {
              agentPick = task.agentId;
              go("agents");
            }
          });
        }
        parts.push(row);
      }
      if (!todayAll && open.length > 3) parts.push(more(open.length - 3));
    }
    // Add a task: a title and an optional day, one line. It sits under the
    // scrolling list with Ask, so a busy day never hides the way to add one.
    const addTitle = h("input", {
      class: "dk-input td-add",
      placeholder: t("Add a task…"),
      spellcheck: "false",
    }) as HTMLInputElement;
    const addDue = h("input", {
      class: "dk-input td-add-due",
      placeholder: t("Due"),
      maxlength: "10",
      spellcheck: "false",
    }) as HTMLInputElement;
    const add = () => {
      const title = addTitle.value.trim();
      if (!title) return;
      const due = /^\d{4}-\d{2}-\d{2}$/.test(addDue.value.trim()) ? addDue.value.trim() : undefined;
      Tasks.add({ title, due });
      addTitle.value = "";
      addDue.value = "";
      render();
    };
    const addBtn = h("button", { class: "td-add-go", title: t("Add a task…"), "aria-label": t("Add a task…"), text: "+" });
    addBtn.addEventListener("click", add);
    for (const field of [addTitle, addDue]) {
      field.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") add();
      });
      field.addEventListener("mousedown", () => {
        void Bridge.focusWindow(true);
        window.setTimeout(() => field.focus(), 60);
      });
      field.addEventListener("blur", () => void Bridge.focusWindow(false));
    }
    // The add row lives under the scrolling list, not inside it: whatever the
    // day brings, the way to note something down stays on screen.
    const addRow = h("div", { class: "td-addrow" }, addTitle, addDue, addBtn);

    // Unread: the notices, Gmail and classic Outlook, each one click from here.
    const unread = model.unread;
    if (unread.notices + unread.gmail + unread.outlook > 0) {
      parts.push(sec(t("Unread")));
      if (unread.notices > 0) {
        const row = h("button", { class: "td-line" },
          h("i", { class: "notif" }), h("span", { text: t("Notif") }),
          h("span", { class: "td-dim", text: t("{n} unread", { n: unread.notices }) }),
          h("div", { class: "grow" }));
        row.addEventListener("click", () => go("notif"));
        parts.push(row);
      }
      if (unread.gmail > 0) {
        const mail = Gmail.status().newest[0];
        const row = h("div", { class: "td-line" },
          h("i", { class: "gmail" }), h("span", { text: "Gmail" }),
          h("span", { class: "td-text", text: mail ? mail.subject : t("{n} unread", { n: unread.gmail }) }),
          h("div", { class: "grow" }),
          mail ? hand({ kind: "mail", title: mail.subject, detail: `${mail.from} · Gmail` }) : null);
        row.addEventListener("click", () => {
          actions.collapse();
          void Bridge.openSettingsOn("general");
        });
        parts.push(row);
      }
      if (unread.outlook > 0) {
        const row = h("button", { class: "td-line" },
          h("i", { class: "outlook" }), h("span", { text: "Outlook" }),
          h("span", { class: "td-dim", text: t("{0} unread", { 0: unread.outlook }) }),
          h("div", { class: "grow" }));
        row.addEventListener("click", () => {
          actions.collapse();
          void Bridge.openSettingsOn("mail");
        });
        parts.push(row);
      }
    }

    // Ask: one small line that opens the command bar in Ask mode.
    const ask = h("button", { class: "td-ask" }, svg(ICONS.bubbleRound, 12), h("span", { text: t("Ask Miku about your memory…") }));
    ask.addEventListener("click", () => {
      openMemoryAsk("");
      actions.setView("memory");
    });

    // The footer: the add row and Ask, outside the scroll so they never leave.
    const foot = h("div", { class: "td-foot" }, addRow, ask);

    if (nothingNeedsYou(model) && !open.length) {
      return h("div", { class: "td" }, head, say(t("Nothing needs you")), foot);
    }
    // The sections scroll vertically when the day is busy; the deck never
    // widens, and the footer stays where it was.
    return h("div", { class: "td" }, head, h("div", { class: "td-list" }, ...parts), foot);
  }

  function pcPage(): HTMLElement {
    if (!pc) return h("div", {}, header(t("PC SPECS"), "…"), say(t("Reading the machine…")));
    const row = (k: string, pct: number, color: string, v: string) =>
      h("div", { class: "dk-row" }, h("span", { text: k }), bar(pct, color), h("span", { class: "dk-val", text: v }));
    const heat = (p: number) => (p >= 90 ? "#e8457c" : p >= 75 ? "#ffd36b" : "#39c5bb");
    const rows = [
      row(t("CPU"), pc.cpuPct, heat(pc.cpuPct), `${Math.round(pc.cpuPct)}% · ${pc.cores}c`),
      row("RAM", pc.ramPct, heat(pc.ramPct), `${gb(pc.ramUsed)}/${gb(pc.ramTotal)}G`),
    ];
    if (pc.diskTotal > 0) {
      const diskPct = (pc.diskUsed / pc.diskTotal) * 100;
      rows.push(row(t("Disk"), diskPct, diskPct >= 90 ? "#e8457c" : "#5fd37a", `${Math.round(diskPct)}% · ${Math.round(pc.diskTotal / 1024 ** 3)}G`));
    }
    const netPct = Math.min(100, (Math.log10(1 + pc.netDown / 1024) / 5) * 100);
    rows.push(row(t("Net"), netPct, "#8fa3ff", `↓${rate(pc.netDown)} ↑${rate(pc.netUp)}`));
    if (pc.battery) {
      rows.push(row(t("Batt"), pc.battery.pct, pc.battery.charging ? "#5fd37a" : pc.battery.pct <= 20 ? "#e8457c" : "#8fa3ff",
        `${Math.round(pc.battery.pct)}%${pc.battery.charging ? " ⚡" : ""}`));
    }
    const note = pcStrained(pc)
      ? `🥵 ${t("Heavy load!")}${pc.top ? ` ${t("Using the most:")} ${pc.top.name}` : ""}`
      : pc.top ? `${t("Busiest now:")} ${pc.top.name} (${Math.round(pc.top.cpuPct)}%)` : t("All calm.");
    return h("div", {}, header(t("PC SPECS"), `${t("Up")} ${uptime(pc.uptime)}`), ...rows, say(note));
  }

  function musicPage(): HTMLElement {
    const s = Spotify.state;
    const track = s.track;
    if (!track) return h("div", {}, header(t("MUSIC"), ""), say(t("Nothing playing")));
    const art = h("div", { class: "dk-art" });
    const cover = currentArtwork(s);
    if (cover) art.append(h("img", { src: cover, alt: "", draggable: "false" }));
    const d = track.duration;
    const pos = Math.min(d, spotifyPosition(s, Date.now()));
    const ctl = (path: string, label: string, onClick: () => void, cls = "dk-skip") => {
      const b = h("button", { class: cls, title: label }, svg(path, 13));
      b.addEventListener("click", onClick);
      return b;
    };
    return h("div", {},
      header(t("MUSIC"), /spotify/i.test(track.source ?? "") ? "Spotify" : t("Now playing")),
      h("div", { class: "dk-song" }, art, h("div", { class: "dk-song-text" },
        h("div", { class: "dk-song-title", text: track.title }),
        h("div", { class: "dk-song-artist", text: track.artist }))),
      h("div", { class: "dk-row dk-prog" }, h("span", { text: formatTime(pos) }), bar(d > 0 ? (pos / d) * 100 : 0, "linear-gradient(90deg,#39c5bb,#e8457c)"), h("span", { class: "dk-val", text: formatTime(d) })),
      h("div", { class: "dk-ctl" },
        ctl(ICONS.backward, t("Previous"), () => void Bridge.spotifyControl("previous")),
        ctl(s.playing ? ICONS.pause : ICONS.play, s.playing ? t("Pause") : t("Play"), () => void Bridge.spotifyControl("playPause"), "dk-play"),
        ctl(ICONS.forward, t("Next"), () => void Bridge.spotifyControl("next"))),
    );
  }

  function focusPage(): HTMLElement {
    const left = focusEnd != null ? Math.max(0, focusEnd - Date.now()) : focusLeft;
    const whole = onBreak ? BREAK_MS : FOCUS_MS;
    const ring = h("div", { class: "dk-ring" }, h("div", { text: formatTime(left / 1000) }));
    ring.style.setProperty("--done", `${(1 - left / whole) * 100}%`);
    const btn = (label: string, primary: boolean, onClick: () => void) => {
      const b = h("button", { class: primary ? "btn primary" : "btn secondary", text: label });
      b.addEventListener("click", onClick);
      return b;
    };
    const running = focusEnd != null;
    return h("div", {},
      header(onBreak ? t("BREAK") : t("FOCUS"), `${t("Pomodoro")} · ${t("Round")} ${rounds + 1}`),
      h("div", { class: "dk-focus" }, ring, h("div", { class: "dk-focus-side" },
        btn(running ? t("Pause") : t("Start"), true, () => {
          if (running) {
            focusLeft = Math.max(0, (focusEnd ?? 0) - Date.now());
            focusEnd = null;
          } else {
            focusEnd = Date.now() + focusLeft;
          }
          render();
        }),
        btn(t("Reset"), false, () => {
          focusEnd = null;
          onBreak = false;
          focusLeft = FOCUS_MS;
          render();
        }))),
      say(onBreak ? t("Stretch, drink some water.") : running ? t("Ganbatte! A break comes after this.") : t("25 minutes of focus, then 5 of rest.")),
    );
  }

  /** The place, as a button that opens the city field again. */
  function changeCity(place: string): HTMLElement {
    const b = h("button", { class: "dk-place", title: t("Change city"), text: `📍 ${place} ✎` });
    b.addEventListener("click", () => {
      editingCity = true;
      render();
      window.setTimeout(() => (body.querySelector(".dk-input") as HTMLInputElement | null)?.dispatchEvent(new MouseEvent("mousedown")), 0);
    });
    return b;
  }

  function weatherPage(): HTMLElement {
    const city = State.settings.weatherCity;
    const input = h("input", { class: "dk-input", placeholder: t("Type your city…"), value: city }) as HTMLInputElement;
    const ask = () => {
      const v = input.value.trim();
      if (v) void readWeather(v);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") ask();
    });
    // The island takes the keyboard only while this field is used, as for the chat.
    input.addEventListener("mousedown", () => {
      void Bridge.focusWindow(true);
      window.setTimeout(() => input.focus(), 60);
    });
    input.addEventListener("blur", () => void Bridge.focusWindow(false));
    const set = h("button", { class: "btn secondary", text: t("Show") });
    set.addEventListener("click", ask);
    if (!city || editingCity || (!weather && !weatherBusy)) {
      return h("div", {}, header(t("WEATHER"), "open-meteo"),
        h("div", { class: "dk-city" }, input, set),
        say(city && !weatherBusy ? t("That city was not found. Try another name.") : t("Only the city you type is sent to Open-Meteo.")));
    }
    if (!weather) return h("div", {}, header(t("WEATHER"), city), say(t("Asking the sky…")));
    const look = weatherLook(weather.code);
    const rainSoon = weather.hours.some((x) => x.code >= 51);
    return h("div", {},
      h("div", { class: "dk-head" }, h("div", { class: "dk-title", text: t("WEATHER") }), changeCity(weather.place)),
      h("div", { class: "dk-weather" }, h("div", { class: "dk-big", text: `${Math.round(weather.temp)}°` }),
        h("div", { class: "dk-weather-text" }, h("div", { text: `${look.icon} ${look.text}` }),
          h("div", { class: "dk-dim", text: `${t("Humidity")} ${Math.round(weather.humidity)}% · ${Math.round(weather.wind)} km/h` }))),
      h("div", { class: "dk-hours" }, ...weather.hours.slice(1, 6).map((x) =>
        h("div", {}, h("span", { text: x.time }), h("b", { text: weatherLook(x.code).icon }), h("span", { text: `${Math.round(x.temp)}°` })))),
      say(rainSoon ? `☔ ${t("Rain is coming, bring an umbrella!")}` : t("No rain in the next hours.")),
    );
  }

  function meetingPage(): HTMLElement {
    const data = State.integrations.integration_calcom?.data as { bookings?: { start?: string; title?: string }[] } | undefined;
    const next = (data?.bookings ?? [])
      .map((b) => ({ ...b, at: new Date(String(b.start)).getTime() }))
      .filter((b) => Number.isFinite(b.at) && b.at > Date.now() - 5 * 60_000)
      .sort((a, b) => a.at - b.at)[0];
    if (!data) {
      const link = h("button", { class: "btn secondary", text: t("Open settings") });
      link.addEventListener("click", () => actions.openSettingsWindow());
      return h("div", {}, header(t("COMING UP"), "Cal.com"), say(t("Connect Cal.com to see your next meeting here.")), h("div", { class: "dk-ctl left" }, link));
    }
    if (!next) return h("div", {}, header(t("COMING UP"), "Cal.com"), say(t("No calls scheduled")));
    const mins = Math.max(0, Math.round((next.at - Date.now()) / 60_000));
    const when = new Date(next.at).toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" });
    return h("div", {},
      header(t("COMING UP"), "Cal.com"),
      h("div", { class: "dk-song-title", text: next.title ?? t("Meeting") }),
      h("div", { class: "dk-dim", text: when }),
      h("div", { class: "dk-big pink", text: mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m` }),
      h("div", { class: "dk-dim", text: t("until it starts") }),
    );
  }

  /** The agent the Agents page shows; the busiest one until the user picks. */
  let agentPick: string | null = null;

  function agentsPage(): HTMLElement {
    const tasks = State.tasks.filter((x) => !x.isIntegration);
    if (!tasks.length) return h("div", {}, header(t("AGENTS"), ""), say(t("No agent is running. Start Claude Code or Codex and Miku follows it.")));
    const busy = (x: (typeof tasks)[number]) => x.state === "working" || x.state === "thinking" || x.state === "searching";
    const task = tasks.find((x) => x.id === agentPick) ?? tasks.find(busy) ?? tasks[0];
    const live = agentLive(task.id);

    // One chip per agent; the dot glows while it works.
    const chips = h("div", { class: "ag-chips" }, ...tasks.slice(0, 5).map((x) => {
      const c = h("button", { class: x.id === task.id ? "ag-chip on" : "ag-chip", style: `--ac:${x.color}` },
        h("i", { class: busy(x) ? "live" : "" }), x.name);
      c.addEventListener("click", () => {
        agentPick = x.id;
        render();
      });
      return c;
    }));

    // What runs now (or how the turn ended).
    const now = (() => {
      if (live.running) {
        const [tool, what] = splitStep(live.running.label);
        return h("div", { class: "ag-now" },
          h("span", { class: "ag-spin" }), h("span", { class: "ag-tool", text: tool }),
          h("span", { class: "ag-cmd", text: what }),
          h("span", { class: "ag-el", text: elapsed(Date.now() - live.running.at) }));
      }
      const last = task.steps[task.steps.length - 1] ?? "";
      const icon = task.state === "finished" ? "✓" : task.state === "error" ? "✗" : task.state === "approval" || task.state === "question" ? "✋" : "•";
      return h("div", { class: `ag-now ${task.state}` }, h("span", { class: "ag-mark", text: icon }), h("span", { class: "ag-cmd", text: last }));
    })();

    const out = live.output
      ? h("div", { class: "ag-out" }, ...live.output.split("\n").slice(-3).map((l) =>
        h("div", { class: /error|fail|✗|exception/i.test(l) ? "bad" : "", text: l })))
      : null;

    const done = live.todos.filter((x) => x.status === "completed").length;
    const todos = live.todos.length
      ? h("div", { class: "ag-col" },
        h("div", { class: "ag-sec" }, `${t("TASKS")} ${done}/${live.todos.length}`,
          h("span", { class: "ag-pb" }, h("i", { style: `width:${(done / live.todos.length) * 100}%` }))),
        ...live.todos.slice(0, 4).map((x) => h("div", {
          class: `ag-todo ${x.status === "completed" ? "done" : x.status === "in_progress" ? "cur" : ""}`,
          text: `${x.status === "completed" ? "☑" : x.status === "in_progress" ? "▸" : "☐"} ${x.content}`,
        })))
      : null;
    const hist = live.history.slice(-3).reverse();
    const history = hist.length
      ? h("div", { class: "ag-col" }, h("div", { class: "ag-sec", text: t("HISTORY") }),
        ...hist.map((x) => h("div", { class: "ag-tl" },
          h("b", { text: new Date(x.at).toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" }) }), x.label)))
      : null;

    const where = task.sessionCwd ? task.sessionCwd.split(/[\\/]/).filter(Boolean).pop() ?? "" : "";
    // The hand-offs the user started from Today, Mail or the Notetaker, as the
    // sessions they are: their folder, their state and their last words.
    const handoffs = handoffSessions.slice(0, 2);
    const sessions = handoffs.length
      ? h("div", { class: "ag-col hf-col" }, h("div", { class: "ag-sec", text: t("Sessions") }),
        ...handoffs.map((s) => h("div", { class: `ag-tl hf ${s.status}` },
          h("b", { text: statusLabel(s.status) }), `${folderName(s.project)}${outcomeOf(s) ? ` · ${outcomeOf(s)}` : ""}`)))
      : null;
    return h("div", { class: "ag", style: `--ac:${task.color}` },
      chips,
      h("div", { class: "dk-head" }, h("div", { class: "dk-title", text: task.name.toUpperCase() }), h("div", { class: "dk-meta", text: where })),
      now,
      ...(out ? [out] : []),
      ...(todos || history ? [h("div", { class: todos && history ? "ag-cols" : "ag-cols one" }, ...(todos ? [todos] : []), ...(history ? [history] : []))] : []),
      ...(sessions ? [sessions] : []),
    );
  }

  /** The Notif page: what the notice cards said, newest first (island/history.ts). */
  /** Stacks the user unfolded on the Notif page (their first entry's id). */
  const unfolded = new Set<number>();

  /**
   * The Notif page (dev/notif-page-mockup.html): one header line, a chip per
   * app that sent something, two-line rows. Unread wears the pink "!" the
   * incoming notice has; a row's actions show on hover; repeats from one
   * sender stack. Only a chat (LINE, Discord) or an agent opens on a click —
   * any other app's toast is just shown.
   */
  function notifPage(): HTMLElement {
    const count = NoticeHistory.unreadCount();
    const all = NoticeHistory.list();
    const iconBtn = (label: string, text: string, onClick: () => void, cls = "nf-ib") => {
      const b = h("button", { class: cls, title: label, "aria-label": label, text });
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onClick();
      });
      return b;
    };
    const head = h("div", { class: "nf-head" },
      h("div", { class: "dk-title", text: t("Notif").toUpperCase() }),
      count > 0 ? h("span", { class: "nf-new" }, h("b", { text: "!" }), t("{n} unread", { n: count })) : null,
      all.length ? h("div", { class: "nf-icons" },
        count > 0 ? iconBtn(t("Mark all as read"), "✓", () => NoticeHistory.markRead(all.map((e) => e.id))) : null,
        NoticeHistory.isClearing()
          ? iconBtn(t("Clear the history?"), t("Clear the history?"), () => NoticeHistory.clear(), "nf-ib armed")
          : iconBtn(t("Clear history"), "🗑", () => {
            NoticeHistory.armClear();
            render();
          })) : null);

    if (!all.length) {
      return h("div", { class: "nh-page" }, head,
        h("div", { class: "nh-empty" },
          h("div", { class: "nh-empty-title", text: t("All caught up ✨") }),
          h("div", { class: "nh-empty-note", text: t("Notifications that passed stay here until you clear them — they never leave this computer.") })));
    }

    // A chip per app that sent something, instead of fixed kinds.
    const sources = NoticeHistory.sources();
    const chip = (id: string, label: string, n: number, color?: string) => {
      const b = h("button", { class: id === NoticeHistory.getFilter() ? "nf-chip on" : "nf-chip", style: color ? `--c:${color}` : "" },
        color ? h("i") : null, label, h("small", { text: String(n) }));
      b.addEventListener("click", () => {
        NoticeHistory.setFilter(id);
        render();
      });
      return b;
    };
    const chips = h("div", { class: "nf-chips" },
      chip("all", t("All"), sources.reduce((n, s) => n + s.count, 0)),
      ...sources.map((s) => chip(s.id, s.label, s.count, s.color)));

    const groups = { today: t("just now"), yesterday: t("Yesterday"), earlier: t("Earlier") };
    const parts: HTMLElement[] = [];
    let lastGroup: string | null = null;
    for (const stack of NoticeHistory.stacks(all)) {
      const e = stack[0];
      const g = NoticeHistory.groupOf(e.at);
      if (g !== lastGroup) {
        parts.push(h("div", { class: "nf-group", text: groups[g].toUpperCase() }));
        lastGroup = g;
      }
      const ids = stack.map((x) => x.id);
      const unread = stack.some((x) => !x.read);
      const folded = stack.length > 1 && !unfolded.has(e.id);
      const opens = NoticeHistory.opens(e);
      // A chat opens its app — at the chat its toast said it leads, when it
      // said one, or the toast itself pressed (its title is the entry's who);
      // an agent opens its page. Anything else only gets read.
      const open = () => {
        NoticeHistory.markRead(ids);
        if (e.app === "line" || e.app === "discord") void Bridge.openChatApp(e.app, e.target ?? null, e.who);
        if (e.kind === "agent") {
          agentPick = e.app;
          go("agents");
        }
      };
      const lines = (folded ? [e] : stack).flatMap((x) => [
        h("div", { class: "nf-msg", text: x.text }),
        ...(x.rom && State.settings.noticeRomanize !== false ? [h("div", { class: "nf-rom", text: x.rom })] : []),
      ]);
      const row = h("article", { class: `nf-row ${unread ? "unread" : "read"}${opens || folded ? " live" : ""}`, style: `--c:${e.color}`, title: e.label },
        h("span", { class: "nf-av", text: (e.who.match(/\p{L}|\p{N}/u)?.[0] ?? "?").toUpperCase() },
          stack.length > 1 ? h("em", { text: `×${stack.length}` }) : null),
        h("div", { class: "nf-txt" },
          h("div", { class: "nf-l1" },
            h("span", { class: "nf-who", text: e.who || e.label }),
            h("span", { class: "nf-app", text: e.label }),
            h("span", { class: "nf-time", text: NoticeHistory.timeOf(e.at) })),
          ...lines,
          folded ? h("div", { class: "nf-more", text: t("+{n} more", { n: stack.length - 1 }) }) : null),
        h("div", { class: "nf-acts" },
          opens ? iconBtn(t("Open"), "↗", open) : null,
          unread ? iconBtn(t("Mark as read"), "✓", () => NoticeHistory.markRead(ids)) : null,
          iconBtn(t("Remove"), "✕", () => NoticeHistory.remove(ids), "nf-ib x")));
      row.addEventListener("click", () => {
        if (folded) {
          unfolded.add(e.id);
          render();
        } else if (opens) open();
      });
      parts.push(row);
    }
    return h("div", { class: "nh-page" }, head, chips, h("div", { class: "nh-list nf-list" }, ...parts));
  }

  /** The Shelf page (dev/miku-pages-mockup.html): what Miku caught, kept a week. */
  function shelfPage(): HTMLElement {
    const files = Shelf.files;
    const canDrag = HOST_OS === "windows";
    const link = (text: string, onClick: () => void, cls = "sh-link") => {
      const b = h("button", { class: cls, text });
      b.addEventListener("click", onClick);
      return b;
    };
    // Copies still running: a ghost tile for each, and room for the copy bar
    // (views/catch.ts draws it, a little Miku running it).
    const ghosts = Catch.ghosts();
    shelfKey = Catch.layoutKey();
    Catch.doneLabel = t("Done!");
    const copy = Catch.copyCount;
    const meta = copy.done < copy.count && ghosts.length
      ? t("Copying {done}/{count}…", copy)
      : files.length ? `${tn("{count} file", "{count} files", files.length)} · ${sizeLabel(Shelf.totalBytes)}` : "";
    const head = h("div", { class: "sh-head" },
      h("div", { class: "dk-title nh-title", text: t("Shelf") }),
      meta ? h("span", { class: "sh-meta", text: meta }) : null,
      h("div", { class: "grow" }),
      link(t("Open folder"), () => void Bridge.shelfReveal()),
      files.length ? link(Shelf.clearing ? t("Clear the shelf?") : t("Clear all"), () => void Shelf.clear(), Shelf.clearing ? "sh-link armed" : "sh-link dim") : null);
    // Files hovering the island: say where they go.
    const dropping = Catch.hovering > 0
      ? h("div", { class: "sh-drop" },
        h("b", { text: Catch.hovering > 1 ? t("Drop them here") : t("Drop it here") }),
        h("span", { text: Catch.hovering > 1 ? t("Miku will catch every one of them.") : t("Miku will catch it for you.") }))
      : null;
    if (dropping && !files.length) return h("div", { class: "nh-page" }, head, dropping);
    const bar = Catch.barShown ? h("div", { class: "sh-copy" }) : null;
    if (!files.length && !ghosts.length) {
      return h("div", { class: "nh-page" }, head,
        h("div", { class: "nh-empty" },
          h("div", { class: "nh-empty-title", text: t("Nothing on the shelf") }),
          h("div", { class: "nh-empty-note", text: t("Drop files on Miku and she keeps them here for a week.") })));
    }

    const kinds: { id: ShelfFilter; name: string }[] = [
      { id: "all", name: t("All") }, { id: "docs", name: t("Docs") }, { id: "images", name: t("Images") },
      { id: "audio", name: t("Audio") }, { id: "code", name: t("Code") },
    ];
    const filters = h("div", { class: "nh-filters" }, ...kinds.map((k) => {
      const b = h("button", { class: k.id === Shelf.filter ? "nh-filter on" : "nh-filter", text: k.name });
      b.addEventListener("click", () => Shelf.setFilter(k.id));
      return b;
    }));

    // A ghost holds the place of a file still copying: dashed, its own bar,
    // a check once copied; the real tile replaces it when the file lands.
    const ghostTiles = ghosts.map((g) => {
      const tag = tagOf(g.name);
      return h("div", { class: g.copied ? "sh-tile sh-ghost ok" : "sh-tile sh-ghost", title: g.name, "data-name": g.name, style: `--p:${g.progress}` },
        h("span", { class: "sh-doc", style: `--c:${colorOf(g.name)}` }, tag ? h("b", { text: tag }) : null),
        h("div", { class: "sh-name", text: g.name }),
        h("div", { class: "sh-prog" }, h("i")),
        h("div", { class: "sh-pct", text: `${Math.round(g.progress * 100)}%` }));
    });
    const ghostNames = new Set(ghosts.map((g) => g.name));
    const tiles = Shelf.shown().filter((f) => !ghostNames.has(f.name)).map((f) => {
      const tag = tagOf(f.name);
      const doc = h("span", { class: "sh-doc", style: `--c:${colorOf(f.name)}` }, tag ? h("b", { text: tag }) : null);
      const corner = (cls: string, title: string, text: string, onClick: () => void) => {
        const b = h("button", { class: cls, title, "aria-label": title, text });
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          onClick();
        });
        return b;
      };
      const tile = h("div", { class: Catch.waiting(f.name) ? "sh-tile sh-wait" : "sh-tile", tabindex: "0", role: "button", title: f.name, "data-name": f.name, draggable: canDrag ? "true" : "false" },
        corner("sh-go", t("Show in folder"), "↗", () => void Bridge.shelfReveal(f.name)),
        corner("sh-x", t("Take off the shelf"), "✕", () => void Shelf.remove(f.name)),
        doc,
        h("div", { class: "sh-name", text: f.name }),
        h("div", { class: "sh-size", text: `${sizeLabel(f.size)} · ${ageLabel(f.added)}` }));
      tile.addEventListener("click", () => void Bridge.shelfOpen(f.name));
      tile.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void Bridge.shelfOpen(f.name);
        }
      });
      // The page never drags a file itself: Windows' Shell does, with the real file.
      tile.addEventListener("dragstart", (e) => {
        e.preventDefault();
        void Bridge.shelfDrag([f.name]);
      });
      return tile;
    });
    const hint = `${canDrag ? t("Drag a file out to drop it anywhere · click to open") : t("Click a file to open it")} · ${t("Files leave the shelf after a week.")}`;
    return h("div", { class: "nh-page" }, head, dropping ?? bar ?? filters,
      h("div", { class: "nh-list" }, h("div", { class: "sh-grid" }, ...ghostTiles, ...tiles)),
      h("div", { class: "sh-hint", text: hint }));
  }

  /** The month the Calendar page shows, the day picked, the add form open,
   * the Google link form open and the link it holds while being typed, and
   * whether the picked day's view is out. */
  let calY = new Date().getFullYear();
  let calM = new Date().getMonth();
  let calDay: string | null = null;
  let calAdding = false;
  let calLinking = false;
  let calLinkDraft = "";
  let calLinkError = "";
  let calLinkBusy = false;
  let calDayView = false;

  /**
   * The Calendar page (core/calendar.ts, core/gcal.ts): the month's grid,
   * Monday first, a dot on the days that hold an event, and under the grid
   * the picked day's agenda with a small form that notes a thing down.
   * Miku's own notes live in this computer; Google's events (core/gcal.ts)
   * are read-only and wear their badge — they never take a remove button.
   */
  function calendarPage(): HTMLElement {
    Calendar.prune();
    void Gcal.refresh();
    const now = new Date();
    const today = Calendar.dayKey(now);
    // The grid: leading cells from the tail of the previous month, Monday first.
    const lead = (new Date(calY, calM, 1).getDay() + 6) % 7;
    const has = Calendar.datesWithEvents(calY, calM);
    for (const k of Gcal.datesWithEvents(calY, calM)) has.add(k);
    const start = new Date(calY, calM, 1 - lead);
    const cells = Array.from({ length: 42 }, (_, i) => {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const k = Calendar.dayKey(d);
      const c = h("button", { class: `cal-day${d.getMonth() !== calM ? " out" : ""}${k === today ? " today" : ""}${has.has(k) ? " has" : ""}${k === calDay ? " picked" : ""}`, text: String(d.getDate()) });
      c.addEventListener("click", () => {
        calDay = k;
        if (d.getMonth() !== calM) {
          calY = d.getFullYear();
          calM = d.getMonth();
        }
        calAdding = false;
        calLinking = false;
        // The click opens the day: its events take the area the grid uses.
        calDayView = true;
        render();
      });
      return c;
    });
    const month = h("div", { class: "cal-month", text: Calendar.monthTitle(calY, calM) });
    const nav = (dir: 1 | -1) => {
      const b = h("button", { class: "dk-arrow", title: dir > 0 ? t("Next month") : t("Previous month"), text: dir > 0 ? "›" : "‹" });
      b.addEventListener("click", () => {
        calM += dir;
        if (calM < 0) { calM = 11; calY--; }
        if (calM > 11) { calM = 0; calY++; }
        render();
      });
      return b;
    };
    const back = h("button", { class: "sh-link dim", text: t("Back to today") });
    back.addEventListener("click", () => {
      calY = now.getFullYear();
      calM = now.getMonth();
      calDay = today;
      calAdding = false;
      calLinking = false;
      calDayView = false;
      render();
    });

    // The picked day (today until one is clicked) and its events: Miku's own
    // first, then Google's, read-only and badged.
    const picked = calDay ?? today;
    const day = Calendar.of(picked);
    const rows = day.map((e) => {
      const x = h("button", { class: "nf-ib x", title: t("Remove"), "aria-label": t("Remove"), text: "✕" });
      x.addEventListener("click", (ev) => {
        ev.stopPropagation();
        Calendar.remove([e.id]);
        render();
      });
      return h("div", { class: "cal-ev" },
        h("b", { class: "cal-ev-time", text: e.time ?? "" }),
        h("span", { class: "cal-ev-title", text: e.title }),
        x);
    });
    const gRows = Gcal.of(picked).map((e) =>
      h("div", { class: "cal-ev cal-ev-g" },
        h("b", { class: "cal-ev-time", text: e.time ?? "" }),
        h("span", { class: "cal-ev-title", text: e.title }),
        h("span", { class: "cal-g", title: t("Google Calendar"), "aria-label": t("Google Calendar"), text: "G" })));

    // The small form: what to remember, and when it happens in the day.
    const title = h("input", { class: "dk-input cal-in", placeholder: t("What to remember?") }) as HTMLInputElement;
    const time = h("input", { class: "dk-input cal-in cal-time", placeholder: t("Time"), maxlength: "5" }) as HTMLInputElement;
    const noteDown = () => {
      const what = title.value.trim();
      if (!what) return;
      Calendar.add({ date: picked, time: time.value.trim() || undefined, title: what });
      title.value = "";
      time.value = "";
      calAdding = false;
      render();
    };
    for (const input of [title, time]) {
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") noteDown();
      });
      input.addEventListener("mousedown", () => {
        void Bridge.focusWindow(true);
        window.setTimeout(() => input.focus(), 60);
      });
      input.addEventListener("blur", () => void Bridge.focusWindow(false));
    }
    const addBtn = h("button", { class: "btn secondary", text: t("Add") });
    addBtn.addEventListener("click", noteDown);
    // The form only opens on the + (or when adding): an empty day shows its
    // one line — the link hint, a fetch error, or nothing to note — and the
    // page must keep its height, so the two never stack.
    const form = calAdding ? h("div", { class: "cal-form" }, title, time, addBtn) : null;
    const plus = h("button", { class: "sh-link", title: t("Add event"), text: "+" });
    plus.addEventListener("click", () => {
      calAdding = !calAdding;
      render();
      if (calAdding) window.setTimeout(() => title.focus(), 60);
    });

    // The Google form: the calendar's private iCal address is set and cleared
    // here; the value lives in the Credential Manager and never comes back to
    // the page — only whether it is set (core/gcal.ts).
    const gSet = Gcal.present();
    const link = h("input", { class: "dk-input cal-in", placeholder: t("Private iCal link"), value: calLinkDraft, spellcheck: "false" }) as HTMLInputElement;
    link.addEventListener("input", () => { calLinkDraft = link.value; });
    const linkSave = async () => {
      if (calLinkBusy) return;
      const value = link.value.trim();
      if (!value && !gSet) { calLinking = false; calLinkError = ""; render(); return; }
      calLinkError = "";
      if (value && !value.startsWith("https://")) {
        calLinkError = t("The address must start with http:// or https://.");
        render();
        return;
      }
      calLinkBusy = true;
      render();
      try {
        if (value) await Bridge.secretSet("gcal-ics-url", value);
        calLinkDraft = "";
        calLinking = false;
        void Gcal.refresh(true);
      } catch (e) {
        calLinkError = String(e).replace(/^Error:\s*/, "");
      } finally {
        calLinkBusy = false;
        render();
      }
    };
    link.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") void linkSave();
    });
    link.addEventListener("mousedown", () => {
      void Bridge.focusWindow(true);
      window.setTimeout(() => link.focus(), 60);
    });
    link.addEventListener("blur", () => void Bridge.focusWindow(false));
    const saveBtn = h("button", { class: "btn secondary", text: t("Save") });
    saveBtn.addEventListener("click", () => void linkSave());
    const cancelBtn = h("button", { class: "sh-link dim", text: t("Cancel") });
    cancelBtn.addEventListener("click", () => { calLinking = false; calLinkDraft = ""; calLinkError = ""; render(); });
    const cutBtn = h("button", { class: "sh-link dim", text: t("Disconnect") });
    cutBtn.addEventListener("click", () => {
      calLinking = false;
      calLinkDraft = "";
      calLinkError = "";
      void (async () => {
        try {
          await Bridge.secretClear("gcal-ics-url");
        } finally {
          await Gcal.refresh(true);
          render();
        }
      })();
    });
    const status = calLinkError
      ? h("div", { class: "cal-gerr", text: calLinkError })
      : Gcal.error()
        ? h("div", { class: "cal-gerr", text: `${t("Google Calendar")}: ${Gcal.error()}` })
        : h("div", { class: "cal-ghint", text: t("Google events are read-only.") });
    const openBtn = h("button", { class: "sh-link dim", text: t("Open Google Calendar settings") });
    openBtn.addEventListener("click", () => void Bridge.openUrl("https://calendar.google.com/calendar/u/0/r/settings"));
    const linkForm = calLinking
      ? h("div", { class: "cal-link" },
          h("div", { class: "cal-form" }, link, saveBtn),
          h("div", { class: "cal-link-row" }, status, h("div", { class: "grow" }), ...(gSet ? [cutBtn] : []), cancelBtn),
          h("div", { class: "cal-link-row" }, openBtn, h("div", { class: "grow" })),
          h("div", { class: "cal-ghint", text: t("The address sits in Google Calendar: pick the calendar, then Settings and sharing → Secret address in iCal format.") }))
      : null;
    const gBtn = h("button", { class: "sh-link dim", title: t("Google Calendar"), "aria-label": t("Google Calendar"), text: "G" });
    gBtn.addEventListener("click", () => { calLinking = !calLinking; calLinkError = ""; render(); });

    const todayAll = Calendar.todayCount() + Gcal.todayCount();
    const head = h("div", { class: "dk-head" },
      h("div", { class: "dk-title", text: t("Calendar").toUpperCase() }),
      h("div", { class: "dk-meta", text: todayAll ? tn("{count} event", "{count} events", todayAll) : "" }));
    const listed = [...rows, ...gRows];
    // No spare rows below the grid — the page fits the deck's height, and
    // anything extra clips the agenda away. Linking takes the whole area
    // under the grid (its Cancel is on the form); an empty day shows one
    // line — the link hint, a fetch error, or nothing to note — unless the
    // note-down form is open.
    const empty = gSet === false ? t("Link Google Calendar to see its events here.")
      : gSet === true && Gcal.error() ? `${t("Google Calendar")}: ${Gcal.error()}`
      : t("Nothing on this day.");
    // The day view: the picked day's events take the area the grid uses —
    // the island keeps its size, the month is one ‹ away.
    if (calDayView) {
      const backMonth = h("button", { class: "dk-arrow", title: t("Back"), "aria-label": t("Back"), text: "‹" });
      backMonth.addEventListener("click", () => {
        calDayView = false;
        render();
      });
      return h("div", { class: "cal-page" },
        head,
        h("div", { class: "cal-bar" },
          backMonth,
          h("div", { class: "cal-month", text: new Date(`${picked}T12:00`).toLocaleDateString(language(), { weekday: "long", day: "numeric", month: "long" }) }),
          h("div", { class: "grow" }),
          plus,
          back),
        ...(calLinking
          ? [linkForm]
          : listed.length
            ? [h("div", { class: "cal-list" }, ...listed)]
            : calAdding ? [] : [say(empty)]),
        ...(calLinking ? [] : form ? [form] : []),
      );
    }
    return h("div", { class: "cal-page" },
      head,
      h("div", { class: "cal-bar" }, nav(-1), month, nav(1), h("div", { class: "grow" }), back),
      h("div", { class: "cal-grid" }, ...Calendar.weekdayLetters().map((w) => h("span", { class: "cal-wd", text: w })), ...cells),
      ...(calLinking ? [] : [h("div", { class: "cal-head" },
        h("div", { class: "cal-picked", text: new Date(`${picked}T12:00`).toLocaleDateString(language(), { weekday: "long", day: "numeric", month: "long" }) }),
        h("div", { class: "grow" }),
        gBtn,
        plus)]),
      ...(calLinking
        ? [linkForm]
        : listed.length
          ? [h("div", { class: "cal-list" }, ...listed)]
          : calAdding ? [] : [say(empty)]),
      ...(calLinking ? [] : form ? [form] : []),
    );
  }

  /** The pose for the page (deckPose). */
  function pose(): ChibiPose {
    return actions.poked()?.pose ?? deckPose(page, {
      pcLoad: pcLoad(pc),
      playing: Spotify.state.playing,
      focus: focusEnd == null ? "off" : onBreak ? "break" : "run",
      agentState: State.effectiveState,
      rainSoon: weather?.hours.some((x) => x.code >= 51) ?? false,
      unread: NoticeHistory.unreadCount() > 0,
      notices: NoticeHistory.list().length > 0,
      shelved: Shelf.files.length > 0,
      eventsToday: Calendar.todayCount() + Gcal.todayCount() > 0,
      needsYou: State.tasks.some((x) => !x.isIntegration && ["approval", "question", "error"].includes(x.state)),
    });
  }

  /** Each page's built element and the key it was built from: a page the user
   * returns to is taken back up as it stands (its listeners included) unless
   * something it draws from has changed since. */
  const pageCache = new Map<DeckPage, { el: HTMLElement; key: string }>();
  /** The page whose tab was last brought into view (the strip scrolls). */
  let shownTab: DeckPage | null = null;

  function render() {
    for (const [p, b] of tabs) {
      b.classList.toggle("on", p === page);
      // The Notif tab wears a dot while something is still unread; the
      // Calendar tab, while today holds an event of its own or Google's.
      b.classList.toggle("has-new", (p === "notif" && NoticeHistory.unreadCount() > 0) || (p === "calendar" && Calendar.todayCount() + Gcal.todayCount() > 0));
    }
    // Ten pages scroll sideways; the open one is always what the strip shows,
    // however the page was chosen (a tab, the arrows, a notice, a Memory hit).
    if (shownTab !== page) {
      shownTab = page;
      tabs.get(page)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    const key = pageKey(page);
    let entry = pageCache.get(page);
    // A page arriving — a switch, or the deck's first draw — may take the
    // cache back up as it stands; the page already on screen is always
    // redrawn, because its moving parts (the song, the timer, the machine)
    // live in this render and in the tick, not in the key.
    const arriving = !entry || body.firstChild !== entry.el;
    if (!entry || !arriving || entry.key !== key) {
      const built = { today: todayPage, pc: pcPage, music: musicPage, focus: focusPage, weather: weatherPage, meeting: meetingPage, agents: agentsPage, notif: notifPage, shelf: shelfPage, calendar: calendarPage }[page]();
      built.classList.add("dk-page");
      entry = { el: built, key };
      pageCache.set(page, entry);
    }
    // A page that arrives plays its entrance; a refresh of what is already on
    // screen swaps without one, or the polls would flash it every second.
    // Mounting an element again replays the entrance on its own.
    entry.el.classList.toggle("dk-still", !arriving);
    if (body.firstChild !== entry.el) body.replaceChildren(entry.el);
  }

  /** What a page draws from: identical inputs draw an identical page, so a
   * sync that finds the cache's key still true skips the rebuild, and a page
   * switch the cache still answers is mounted without a rebuild (a
   * PlanCard.sync key per page). The keys of the big lists ask their stores'
   * version counters instead of stringifying the lot on every sync; the
   * moving parts — clocks, progress — stay with the per-second tick and each
   * action's own render(). */
  function pageKey(p: DeckPage): string {
    const lang = language();
    switch (p) {
      case "today": {
        // Everything the page draws: the agents and their lists, the calendar,
        // the notices, the manual tasks, Gmail's snapshot and the notes' to-dos.
        const agents = State.tasks
          .filter((x) => !x.isIntegration)
          .map((x) => `${x.id}:${x.state}:${agentLive(x.id).todos.map((todo) => todo.status).join(",")}`)
          .join("|");
        const unread = `${NoticeHistory.unreadCount()}:${Gmail.status().unread}:${Gmail.status().today}:${outlookUnread()}`;
        return `today|${lang}|${agents}|${State.pendingApproval?.requestId ?? ""}|${Calendar.version()}|${Gcal.version()}|${NoticeHistory.version()}|${Tasks.version()}|${Gmail.version()}|${todayFeed}|${notesTodos.map((x) => `${x.noteId}:${x.id}`).join(",")}|${unread}|${todayAllKey(todayAll)}|${Math.floor(Date.now() / 60_000)}`;
      }
      case "pc": return `pc|${lang}|${JSON.stringify(pc)}`;
      case "music": {
        const s = Spotify.state;
        const track = s.track;
        return track
          ? `music|${lang}|${track.id}|${track.title}|${track.artist}|${track.duration}|${track.source}|${s.playing}|${currentArtwork(s)}`
          : `music|${lang}|none`;
      }
      case "focus": return `focus|${lang}|${focusEnd}|${focusLeft}|${onBreak}|${rounds}|${Math.floor(Date.now() / 1000)}`;
      case "weather": return `weather|${lang}|${State.settings.weatherCity}|${editingCity}|${weatherBusy}|${JSON.stringify(weather)}`;
      case "meeting": return `meeting|${lang}|${JSON.stringify(State.integrations.integration_calcom?.data)}|${Math.floor(Date.now() / 60_000)}`;
      case "agents": {
        const tasks = State.tasks.filter((x) => !x.isIntegration);
        const task = tasks.find((x) => x.id === agentPick)
          ?? tasks.find((x) => x.state === "working" || x.state === "thinking" || x.state === "searching")
          ?? tasks[0];
        return `agents|${lang}|${agentPick}|${JSON.stringify(tasks)}|${task ? JSON.stringify(agentLive(task.id)) : ""}|${handoffSessions.map((s) => `${s.id}:${s.status}`).join(",")}`;
      }
      case "notif": return `notif|${lang}|${NoticeHistory.unreadCount()}|${NoticeHistory.getFilter()}|${[...unfolded].join()}|${NoticeHistory.isClearing()}|${State.settings.noticeRomanize !== false}|${NoticeHistory.version()}|${Math.floor(Date.now() / 60_000)}`;
      case "shelf": return `shelf|${lang}|${Shelf.filter}|${Shelf.clearing}|${Catch.layoutKey()}|${Catch.hovering}|${Catch.barShown}|${Catch.copyCount.done}|${Catch.copyCount.count}|${Shelf.version()}|${JSON.stringify(Catch.ghosts())}`;
      case "calendar": return `calendar|${lang}|${calY}|${calM}|${calDay ?? ""}|${calAdding}|${calLinking}|${calLinkError}|${calDayView}|${Calendar.version()}|${Gcal.version()}|${Gcal.present() ?? "?"}|${Gcal.error() ?? ""}|${Math.floor(Date.now() / 60_000)}`;
    }
  }

  // Files dropped on the island fall over the page into her hands, then fly
  // to their tiles (views/catch.ts): drawn on a sheet over the whole deck.
  const overlay = h("canvas", { class: "dk-catch" }) as HTMLCanvasElement;
  const main = h("div", { class: "dk-main" }, left, body, overlay);
  const el = h("div", { class: "view deck" }, top, main);
  let overlayDrawn = false;
  /** The catch's layout when the Shelf page last rendered (its bar, its ghosts). */
  let shelfKey = "";
  /** The canvases' last CSS size and pixel ratio: their backing store is
   * written only when one of them moves, not on every frame — a write clears
   * the canvas and dirties the layout the next read would flush. */
  let mikuW = 0;
  let mikuH = 0;
  let mikuDpr = 0;
  let overW = 0;
  let overH = 0;
  let overDpr = 0;

  /** The overlay's geometry: her hands, the page's top, and each file's tile. */
  function catchGeometry(): import("./catch").CatchGeometry {
    const box = main.getBoundingClientRect();
    const m = miku.getBoundingClientRect();
    const k = Math.min(m.width / CHIBI_W, m.height / CHIBI_H);
    const hands = {
      x: m.left - box.left + (m.width - CHIBI_W * k) / 2 + HANDS.x * k,
      y: m.top - box.top + m.height - CHIBI_H * k + HANDS.y * k,
    };
    const b = body.getBoundingClientRect();
    return {
      hands,
      from: { x: b.left - box.left + b.width * 0.5, y: 6 },
      tileAt(name) {
        const tile = [...body.querySelectorAll<HTMLElement>(".sh-tile")].find((x) => x.dataset.name === name);
        const doc = tile?.querySelector(".sh-doc")?.getBoundingClientRect();
        return doc ? { x: doc.left - box.left + doc.width / 2, y: doc.top - box.top + doc.height / 2 } : null;
      },
      bar: (() => {
        const r = body.querySelector(".sh-copy")?.getBoundingClientRect();
        return r ? { x: r.left - box.left, y: r.top - box.top + 22, w: r.width } : null;
      })(),
    };
  }

  const started = performance.now();
  // A hand-off ending redraws the pages that list its sessions.
  watchHandoff(() => {
    if (page === "agents" || page === "today") void readHandoffSessions();
  });
  let lastRender = 0;
  /** Whether the deck was on screen at the last sync (its opening is a change of this). */
  let shown = false;
  return {
    el,
    sync() {
      syncUpdate();
      // The PC page reads the machine while it is on screen, and only then.
      const want = State.mode === "expanded" && State.view === "overview";
      // Just opened: a notice's page first, else the agents while one is busy.
      // Just opened, or asked to switch while open (files dropped on the island).
      if (want && (!shown || wanted)) {
        if (wanted) {
          page = wanted.page;
          if (wanted.agent) agentPick = wanted.agent;
          // Memory opened a day: the calendar lands on it, its events showing.
          if (wanted.date) {
            const [year, month] = wanted.date.split("-").map(Number);
            calDay = wanted.date;
            calDayView = true;
            if (year && month) {
              calY = year;
              calM = month - 1;
            }
          }
        } else if (agentsActive(State.tasks, (id) => agentLive(id).history.at(-1)?.at)) {
          page = "agents";
        }
        wanted = null;
        if (page === "shelf") void Shelf.refresh();
        // Today's own feeds: the Notetaker's to-dos and the hand-off sessions.
        if (page === "today") {
          void readNotesTodos();
          void readHandoffSessions();
        } else if (page === "agents") {
          void readHandoffSessions();
        }
      }
      shown = want;
      if (want && pcTimer == null) {
        // Only the PC page shows it: reading the machine for any other page
        // (the Shelf, opened by a file dragged over the island) is wasted work.
        if (page === "pc") void readPc();
        pcTimer = window.setInterval(() => {
          if (!(State.mode === "expanded" && State.view === "overview")) {
            if (pcTimer != null) window.clearInterval(pcTimer);
            pcTimer = null;
            return;
          }
          if (page === "pc") void readPc();
        }, PC_EVERY_MS);
      }
      if (!el.querySelector(".dk-input:focus")) {
        // Rebuild unless the body already shows this page built from what it
        // draws from now — the page switch `go()` made has mounted its own.
        const cached = pageCache.get(page);
        if (!cached || cached.key !== pageKey(page) || body.firstChild !== cached.el) render();
      }
    },
    tick(now) {
      // Miku, every frame while the deck is up.
      const x = ctx2d(miku);
      const w = miku.clientWidth;
      const hh = miku.clientHeight;
      const variant = resolveVariantNow(parseVariant(State.settings.mikuVariant));
      const clock = (now - started) / 1000;
      if (x && w && hh) {
        const dpr = window.devicePixelRatio || 1;
        if (w !== mikuW || hh !== mikuH || dpr !== mikuDpr) {
          mikuW = w;
          mikuH = hh;
          mikuDpr = dpr;
          miku.width = Math.round(w * dpr);
          miku.height = Math.round(hh * dpr);
        }
        x.setTransform(1, 0, 0, 1, 0, 0);
        x.clearRect(0, 0, miku.width, miku.height);
        const k = Math.min(miku.width / CHIBI_W, miku.height / CHIBI_H);
        x.setTransform(k, 0, 0, k, (miku.width - CHIBI_W * k) / 2, miku.height - CHIBI_H * k);
        // Catching dropped files, or else the page's own pose.
        if (Catch.drawMiku(x, clock, variant)) {
          // Catching files: Catch drew her.
        } else if (page === "notif" && !actions.poked() && NoticeHistory.unreadCount() > 0) {
          drawHoldingPhone(x, clock, variant, REDUCED_MOTION.matches);
        } else drawChibi(x, pose(), clock, variant, { noShadow: true });
        // A new sulk pops a new line; its end lets the bubble fade.
        const mood = actions.poked();
        if (mood !== sulk) {
          sulk = mood;
          if (mood) {
            // The line she is saying out loud (BotEngine.slap plays its voice).
            sulkSay.textContent = t(POKE_LINES[mood.line].text);
            // Just over her hair ties (y ≈ 50 in the chibi's design space).
            const kc = Math.min(w / CHIBI_W, hh / CHIBI_H);
            sulkSay.style.top = `${hh - (CHIBI_H - 50) * kc}px`;
            sulkSay.classList.remove("on");
            void sulkSay.offsetWidth;
          }
          sulkSay.classList.toggle("on", mood != null);
        }
      }
      const catching = Catch.active;
      if (catching || overlayDrawn) {
        const ox = ctx2d(overlay);
        const ow = overlay.clientWidth;
        const oh = overlay.clientHeight;
        if (ox && ow && oh) {
          const dpr = window.devicePixelRatio || 1;
          if (ow !== overW || oh !== overH || dpr !== overDpr) {
            overW = ow;
            overH = oh;
            overDpr = dpr;
            overlay.width = Math.round(ow * dpr);
            overlay.height = Math.round(oh * dpr);
          }
          ox.setTransform(dpr, 0, 0, dpr, 0, 0);
          ox.clearRect(0, 0, ow, oh);
          if (catching) Catch.drawOverlay(ox, catchGeometry, clock, variant);
        }
        overlayDrawn = catching;
        Catch.sounds();
        main.classList.toggle("dropping", Catch.hovering > 0);
        if (page === "shelf" && Catch.layoutKey() !== shelfKey) render();
        // A tile shows once its file has landed on it (and pops in, in CSS).
        if (Catch.catching) {
          for (const tile of body.querySelectorAll<HTMLElement>(".sh-tile:not(.sh-ghost)")) {
            tile.classList.toggle("sh-wait", Catch.waiting(tile.dataset.name ?? ""));
          }
          // A ghost's copy, as it goes.
          const ghosts = Catch.ghosts();
          for (const tile of body.querySelectorAll<HTMLElement>(".sh-ghost")) {
            const g = ghosts.find((x) => x.name === tile.dataset.name);
            if (!g) continue;
            tile.style.setProperty("--p", String(g.progress));
            tile.classList.toggle("ok", g.copied);
            const pct = tile.querySelector(".sh-pct");
            if (pct) pct.textContent = `${Math.round(g.progress * 100)}%`;
          }
        }
      }
      // Clocks on the page (the song, the focus timer) move once a second.
      // The Agents page's running step shows how long it has been going.
      const agentRunning = page === "agents" && State.tasks.some((x) => agentLive(x.id).running);
      if (now - lastRender > 1000 && (page === "music" || agentRunning || (page === "focus" && focusEnd != null))) {
        lastRender = now;
        if (page === "focus" && focusEnd != null && Date.now() >= focusEnd) {
          // A round is over: focus → break → focus.
          if (!onBreak) rounds++;
          onBreak = !onBreak;
          focusLeft = onBreak ? BREAK_MS : FOCUS_MS;
          focusEnd = Date.now() + focusLeft;
          actions.blip();
        }
        render();
      }
      return true;
    },
  };
}
