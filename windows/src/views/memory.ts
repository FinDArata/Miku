// The command bar: Memory's search in the island (Ctrl+Alt+K), and Ask Miku in
// the same view (Ctrl+Enter). Results are grouped by their source, carrying a
// badge, the matched snippet and the date; Enter opens the note, the day, the
// notice, the mail page or the agent's card.
//
// Ask is one-shot on the Rust side: the answer comes with the sources it was
// given, and those cards open exactly like the results do.

import { h, svg, clear } from "./dom";
import { ICONS } from "./icons";
import { renderMarkdown } from "./markdown";
import { Bridge, emitToWindow, type MemoryAnswer, type MemoryHit, type MemorySource } from "../core/bridge";
import { State } from "../core/state";
import { openCalendarOn, openDeckOn } from "./deck";
import { openHandoff } from "../core/handoff";
import type { ViewActions, ViewHost } from "./views";
import { language, t } from "../i18n/i18n";

/** The order results are stacked in: Miku's own words first. */
const SOURCE_ORDER: readonly MemorySource[] = ["notes", "calendar", "gcal", "mail", "gmail", "notices", "agent"];

function sourceLabel(source: MemorySource): string {
  switch (source) {
    case "notes": return t("Notetaker");
    case "calendar": return t("Calendar");
    case "gcal": return t("Google Calendar");
    case "mail": return t("Mail");
    case "gmail": return t("Gmail");
    case "notices": return t("Notices");
    case "agent": return t("Agents");
  }
}

/** "14:02" today, "3 Mei" before — a result's own time. */
function when(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(language(), { day: "numeric", month: "short" });
}

/** The snippet FTS5 returned, with [[…]] drawn as <mark> — never as HTML. */
function snippet(text: string): HTMLElement {
  const el = h("span", { class: "memory-snippet" });
  const parts = text.split(/\[\[(.*?)\]\]/g);
  for (const [i, part] of parts.entries()) {
    if (!part) continue;
    el.append(i % 2 === 1 ? h("mark", { text: part }) : h("span", { text: part }));
  }
  return el;
}

function answerCard(hit: MemoryHit, index: number, onOpen: (hit: MemoryHit) => void): HTMLElement {
  const card = h(
    "button",
    { class: "memory-source-card", title: hit.title },
    h("span", { class: "memory-cite", text: `[${index + 1}]` }),
    h("span", { class: "memory-badge", text: sourceLabel(hit.source) }),
    h("span", { class: "memory-source-title", text: hit.title }),
    snippet(hit.snippet),
  );
  card.addEventListener("click", () => onOpen(hit));
  return card;
}

/** The question to ask as soon as the command bar opens (the Today page's Ask line). */
let askPreset: string | null = null;

/** Opens the command bar in Ask mode: "" asks with an empty field. */
export function openMemoryAsk(preset = ""): void {
  askPreset = preset;
}

export function buildMemory(actions: ViewActions): ViewHost {  const input = h("input", {
    type: "text",
    class: "memory-input",
    placeholder: t("Search your memory…"),
    spellcheck: "false",
    autocomplete: "off",
  }) as HTMLInputElement;
  const askBtn = h("button", { class: "memory-ask", text: t("Ask Miku") });
  const bar = h("div", { class: "memory-bar" }, svg(ICONS.magnifier, 13), input, askBtn);
  const chips = h("div", { class: "memory-chips" });
  const status = h("div", { class: "memory-status" });
  const results = h("div", { class: "memory-results" });
  const answer = h("div", { class: "memory-answer" });
  const body = h("div", { class: "memory-body" }, bar, chips, answer, status, results);
  const el = h("div", { class: "view" }, h("div", { class: "card lit teal memory-card" }, body));

  let filter: MemorySource | null = null;
  let hits: MemoryHit[] = [];
  /** The hits in the order they are drawn (grouped), what ↑/↓ walks. */
  let flat: MemoryHit[] = [];
  let selected = 0;
  let state: "idle" | "loading" | "ready" | "empty" | "error" = "idle";
  let error = "";
  let request = 0;
  let debounce = 0;
  let asking: { loading: boolean; answer: MemoryAnswer | null; error: string | null } | null = null;
  let drawnLanguage = "";
  let shownFilter: MemorySource | null | undefined;

  const filters = (): (MemorySource | null)[] => [null, ...SOURCE_ORDER];

  function drawChips() {
    clear(chips);
    const all = h("button", { class: `memory-chip${filter === null ? " on" : ""}`, text: t("All") });
    all.addEventListener("click", () => setFilter(null));
    chips.append(all);
    for (const source of SOURCE_ORDER) {
      if (!(State.settings.memorySources?.[source] ?? true) && source !== "notes") continue;
      const chip = h("button", {
        class: `memory-chip${filter === source ? " on" : ""}`,
        text: sourceLabel(source),
      });
      chip.addEventListener("click", () => setFilter(source));
      chips.append(chip);
    }
  }

  function setFilter(next: MemorySource | null) {
    if (filter === next) return;
    filter = next;
    request++;
    drawChips();
    void search();
  }

  function drawStatus() {
    clear(status);
    if (asking?.loading) {
      status.append(h("span", { class: "memory-spinner" }), h("span", { text: t("Asking Miku…") }));
      return;
    }
    if (state === "loading") {
      status.append(h("span", { class: "memory-spinner" }), h("span", { text: t("Searching…") }));
    } else if (state === "error") {
      status.append(h("span", { class: "memory-error", text: error || t("Memory is off.") }));
    } else if (state === "empty") {
      status.append(h("span", { text: hits.length ? "" : t("Nothing found in Miku's memory.") }));
    } else if (state === "idle") {
      status.append(h("span", { text: t("Type to search your notes, calendar, mail and the agents' turns.") }));
    }
  }

  function drawAnswer() {
    clear(answer);
    if (!asking) return;
    if (asking.loading) return;
    if (asking.error) {
      answer.append(h("div", { class: "memory-error", text: asking.error }));
      return;
    }
    const a = asking.answer;
    if (!a) return;
    if (a.status === "noProvider") {
      answer.append(
        h("div", { class: "memory-note", text: t("Ask needs a chat provider. Set one up in Settings → Chat.") }),
      );
      const open = h("button", { class: "memory-link", text: t("Open Settings") });
      open.addEventListener("click", () => {
        actions.collapse();
        void Bridge.openSettingsOn("chat");
      });
      answer.append(open);
      return;
    }
    if (a.status === "empty") {
      answer.append(h("div", { class: "memory-note", text: a.text || t("Nothing found in Miku's memory.") }));
      return;
    }
    if (a.status === "error") {
      answer.append(h("div", { class: "memory-error", text: a.error || t("The answer could not be written.") }));
      // The search below still stands; the provider failing is not the index failing.
      return;
    }
    const reply = h("div", { class: "memory-reply" });
    renderMarkdown(reply, a.text ?? "");
    answer.append(reply);
    if (a.hits.length) {
      const cards = h("div", { class: "memory-source-cards" });
      a.hits.forEach((hit, i) => cards.append(answerCard(hit, i, openHit)));
      answer.append(h("div", { class: "memory-label", text: t("Sources") }), cards);
    }
  }

  function drawResults() {
    clear(results);
    if (!hits.length) {
      flat = [];
      return;
    }
    // Grouped by source, in SOURCE_ORDER; within a group the ranking stands.
    flat = [];
    const groups: { source: MemorySource; items: MemoryHit[] }[] = [];
    for (const source of SOURCE_ORDER) {
      const items = hits.filter((hit) => hit.source === source);
      if (!items.length) continue;
      groups.push({ source, items });
      flat.push(...items);
    }
    const order = new Map(flat.map((hit, i) => [hit, i]));
    for (const group of groups) {
      results.append(
        h("div", { class: "memory-group" },
          h("span", { class: "memory-label", text: sourceLabel(group.source) }),
          h("span", { class: "memory-count", text: String(group.items.length) })),
      );
      for (const hit of group.items) {
        const i = order.get(hit) ?? 0;
        const row = h(
          "button",
          { class: `memory-hit${i === selected ? " on" : ""}` },
          h("span", { class: "memory-badge", text: sourceLabel(hit.source) }),
          h("div", { class: "memory-hit-main" },
            h("span", { class: "memory-title", text: hit.title }),
            snippet(hit.snippet)),
          h("span", { class: "memory-date", text: when(hit.at) }),
        );
        row.addEventListener("click", () => {
          selected = i;
          openHit(hit);
        });
        results.append(row);
      }
    }
    results.querySelector(".memory-hit.on")?.scrollIntoView({ block: "nearest" });
  }

  function draw() {
    drawnLanguage = language();
    shownFilter = filter;
    input.placeholder = asking
      ? t("Ask Miku about your memory…")
      : t("Search your memory…");
    askBtn.classList.toggle("on", Boolean(asking));
    drawChips();
    drawAnswer();
    drawStatus();
    drawResults();
  }

  async function search() {
    const query = input.value.trim();
    if (!query) {
      // A ticket of its own: a search still in flight must not draw its result
      // over the empty box.
      request++;
      hits = [];
      flat = [];
      state = "idle";
      selected = 0;
      drawStatus();
      drawResults();
      return;
    }
    const ticket = ++request;
    state = "loading";
    clear(results);
    drawStatus();
    try {
      const got = await Bridge.memorySearch(query, filter, 30);
      if (ticket !== request) return;
      hits = got ?? [];
      selected = 0;
      state = hits.length ? "ready" : "empty";
    } catch (err) {
      if (ticket !== request) return;
      hits = [];
      state = "error";
      error = String(err).replace(/^Error:\s*/, "");
    }
    drawStatus();
    drawResults();
  }

  function scheduleSearch() {
    window.clearTimeout(debounce);
    debounce = window.setTimeout(() => void search(), 180);
  }

  async function ask() {
    const query = input.value.trim();
    if (!query || asking?.loading) return;
    request++;
    asking = { loading: true, answer: null, error: null };
    draw();
    try {
      const answer_ = await Bridge.memoryAsk(query);
      if (!answer_) throw new Error(t("The answer could not be written."));
      asking = { loading: false, answer: answer_, error: null };
      // The provider's failure still leaves the search on screen.
      hits = answer_.hits;
      selected = 0;
      state = hits.length ? "ready" : "empty";
    } catch (err) {
      asking = { loading: false, answer: null, error: String(err).replace(/^Error:\s*/, "") };
    }
    draw();
  }

  /** Opens what a result came from: a note in the hub, a day, a notice, a card. */
  function openHit(hit: MemoryHit) {
    switch (hit.source) {
      case "notes": {
        // The hub's Notetaker page reads this on arrival and opens the note.
        try {
          window.localStorage.setItem("miku.openNote", hit.sourceId);
        } catch {
          // Storage blocked: the page still opens, on its newest note.
        }
        actions.collapse();
        void Bridge.openSettingsOn("notes");
        // The page reads the id on arrival; this catches one already mounted.
        window.setTimeout(() => void emitToWindow("settings", "hub-note", hit.sourceId), 800);
        break;
      }
      case "calendar":
      case "gcal": {
        const date = typeof hit.meta?.date === "string" ? hit.meta.date : null;
        if (date) openCalendarOn(date);
        else openDeckOn("calendar");
        actions.setView("overview");
        break;
      }
      case "notices":
        openDeckOn("notif");
        actions.setView("overview");
        break;
      case "mail":
      case "gmail":
        actions.collapse();
        // Mail's own page in the hub (the Gmail account is under General).
        void Bridge.openSettingsOn(hit.source === "gmail" ? "general" : "mail");
        break;
      case "agent": {
        const agent = typeof hit.meta?.agent === "string" ? hit.meta.agent : undefined;
        openDeckOn("agents", agent);
        actions.setView("overview");
        break;
      }
    }
  }

  function move(delta: number) {
    if (!flat.length) return;
    selected = Math.max(0, Math.min(flat.length - 1, selected + delta));
    drawResults();
  }

  function cycleFilter(back: boolean) {
    const list = filters().filter((s) => s === null || s === "notes" || (State.settings.memorySources?.[s] ?? true));
    const i = list.indexOf(filter);
    const next = list[(i + (back ? -1 : 1) + list.length) % list.length];
    setFilter(next);
  }

  input.addEventListener("input", () => {
    asking = null;
    drawAnswer();
    scheduleSearch();
  });
  input.addEventListener("keydown", (e) => {
    const key = e.key;
    if (key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (asking) {
        asking = null;
        draw();
      } else {
        actions.collapse();
      }
      return;
    }
    if (key === "Enter") {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) void ask();
      else if (flat[selected]) openHit(flat[selected]);
      return;
    }
    // Ctrl+H: hand the highlighted result to an agent (views/handoff.ts).
    if ((key === "h" || key === "H") && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      const hit = flat[selected];
      if (hit) {
        openHandoff({
          kind: "memory",
          title: hit.title,
          detail: hit.snippet.replace(/\[\[|\]\]/g, ""),
        });
        actions.setView("handoff");
      }
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      move(key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      cycleFilter(e.shiftKey);
    }
    e.stopPropagation();
  });
  askBtn.addEventListener("click", () => void ask());

  return {
    el,
    sync() {
      // The Today page's Ask line opens this bar already asking.
      if (State.view === "memory" && askPreset !== null) {
        const preset = askPreset;
        askPreset = null;
        asking = { loading: false, answer: null, error: null };
        input.value = preset;
        drawnLanguage = "";
        draw();
        window.setTimeout(() => input.focus(), 30);
        if (preset.trim()) void ask();
      }
      // A source switched off in Settings while its chip was picked falls back
      // to all, rather than searching a source that is no longer there.
      if (filter && filter !== "notes" && !(State.settings.memorySources?.[filter] ?? true)) {
        filter = null;
        request++;
        void search();
        return;
      }
      // The island redraws on every state change; this view only redraws when
      // its own state moved (a search, a filter), not on each notify.
      if (State.view === "memory" && (drawnLanguage !== language() || shownFilter !== filter)) draw();
    },
    focus() {
      input.focus();
      input.select();
    },
    command(command) {
      if (command === "openSelection" && flat[selected]) openHit(flat[selected]);
    },
  };
}
