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
import { MEMORY_SOURCE_ORDER, memorySourceLabel } from "../core/source-labels";
import { COMMANDS, commandSuggestions, formatResult, parseCommandInput, type ParsedCommand } from "../core/commands";
import { runRoutineNow } from "../island/routines";
import { openCalendarOn, openDeckOn } from "./deck";
import { openHandoff } from "../core/handoff";
import type { ViewActions, ViewHost } from "./views";
import { language, t } from "../i18n/i18n";

/** The order results are stacked in: Miku's own words first. */
const SOURCE_ORDER = MEMORY_SOURCE_ORDER;

const sourceLabel = memorySourceLabel;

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

export function buildMemory(actions: ViewActions): ViewHost {
  const input = h("input", {
    type: "text",
    class: "memory-input",
    placeholder: t("Search your memory… (type > for commands)"),
    spellcheck: "false",
    autocomplete: "off",
  }) as HTMLInputElement;
  const askBtn = h("button", { class: "memory-ask", text: t("Ask Miku") });
  const bar = h("div", { class: "memory-bar" }, svg(ICONS.magnifier, 13), input, askBtn);
  const commandBox = h("div", { class: "memory-command" });
  const chips = h("div", { class: "memory-chips" });
  const status = h("div", { class: "memory-status" });
  const results = h("div", { class: "memory-results" });
  const answer = h("div", { class: "memory-answer" });
  const body = h("div", { class: "memory-body" }, bar, commandBox, chips, answer, status, results);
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
  /** What Miku Command makes of the box's text; null = an ordinary search. */
  let command: ParsedCommand | null = null;
  /** A short confirmation under the bar ("Saved to Miku's memory."). */
  let commandNote = "";

  // ── Miku Command ─────────────────────────────────────────────────────────
  //
  // `> ingat …`, `> tanya …`, `12*7` and a pasted link are recognised on every
  // keystroke and drawn above the results. Explicit commands never search;
  // inline ones (the calculator, a link) sit above the search they don't hide.

  function commandFailed(text: string): void {
    commandNote = text;
    drawCommand();
  }

  function fillCommand(keyword: string): void {
    input.value = `> ${keyword} `;
    rewriteInput();
    input.focus();
  }

  function openLink(url: string): void {
    actions.collapse();
    void Bridge.openUrl(url).catch((err) => commandFailed(String(err).replace(/^Error:\s*/, "")));
  }

  function openPage(page: string): void {
    actions.collapse();
    void Bridge.openSettingsOn(page).catch((err) => commandFailed(String(err).replace(/^Error:\s*/, "")));
  }

  async function copyResult(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      commandNote = t("Copied {0}", { 0: text });
    } catch {
      commandNote = t("Could not copy the result.");
    }
    drawCommand();
  }

  async function rememberFact(text: string): Promise<void> {
    const fact = text.trim();
    if (!fact) return;
    try {
      await Bridge.memoryRemember(fact);
      input.value = "";
      command = null;
      commandNote = t("Saved to Miku's memory.");
      drawCommand();
      void search();
    } catch (err) {
      commandFailed(String(err).replace(/^Error:\s*/, ""));
    }
  }

  function runCommand(): void {
    const parsed = command;
    if (!parsed) return;
    switch (parsed.kind) {
      case "help": {
        const list = commandSuggestions(parsed.arg);
        if (list.length === 1) fillCommand(list[0].keyword);
        return;
      }
      case "search": {
        const query = parsed.arg.trim();
        if (!query) return;
        input.value = query;
        command = null;
        commandNote = "";
        drawCommand();
        void search();
        return;
      }
      case "ask": {
        const query = parsed.arg.trim();
        if (!query) return;
        input.value = query;
        command = null;
        commandNote = "";
        drawCommand();
        void ask();
        return;
      }
      case "remember":
        if (parsed.arg.trim()) void rememberFact(parsed.arg);
        return;
      case "calc":
        if (parsed.value !== undefined) void copyResult(formatResult(parsed.value));
        return;
      case "open":
        if (parsed.url) openLink(parsed.url);
        else if (parsed.page) openPage(parsed.page);
        return;
      case "web": {
        const query = parsed.arg.trim();
        if (query) openLink(`https://www.google.com/search?q=${encodeURIComponent(query)}`);
        return;
      }
      case "runRoutine": {
        const routine = (State.settings.routines ?? []).find((r) => r.id === parsed.routineId);
        if (!routine) return;
        commandNote = t("Running \"{0}\"…", { 0: routine.name });
        drawCommand();
        void runRoutineNow(routine, "command");
        return;
      }
    }
  }

  function drawCommand(): void {
    clear(commandBox);
    if (commandNote) commandBox.append(h("div", { class: "memory-note", text: commandNote }));
    const parsed = command;
    if (!parsed) return;

    const row = (key: string, detail: string, run: () => void, error = false): void => {
      const el = h(
        "button",
        { class: `memory-cmd${error ? " bad" : ""}` },
        h("span", { class: "memory-cmd-key", text: key }),
        h("span", { class: "memory-cmd-usage", text: detail }),
      );
      el.addEventListener("click", run);
      commandBox.append(el);
    };

    const usage = (): string => {
      const spec = COMMANDS.find((c) => c.kind === parsed.kind);
      return spec ? `> ${spec.usage}` : ">";
    };

    switch (parsed.kind) {
      case "help": {
        const list = commandSuggestions(parsed.arg);
        if (parsed.arg && !list.length) {
          commandBox.append(
            h("div", { class: "memory-note", text: t("No command matches \"{0}\".", { 0: parsed.arg }) }),
          );
        }
        for (const spec of list) {
          row(`> ${spec.keyword}`, spec.usage, () => fillCommand(spec.keyword));
        }
        return;
      }
      case "calc":
        if (parsed.value === undefined) {
          commandBox.append(
            h("div", { class: "memory-note", text: t("Type an arithmetic expression, like 12*7+3.") }),
          );
        } else {
          const result = formatResult(parsed.value);
          row(`${parsed.arg} = ${result}`, t("Enter to copy"), () => void copyResult(result));
        }
        return;
      case "open":
        if (parsed.url) row(t("Open link"), parsed.url, () => openLink(parsed.url!));
        else if (parsed.page) row(t("Open page"), pageTitle(parsed.page), () => openPage(parsed.page!));
        else row(t("Open"), t("Type a hub page or a link after buka."), () => {}, true);
        return;
      case "search":
        if (parsed.arg) row(t("Search memory"), parsed.arg, runCommand);
        else row(usage(), t("Type what to look for."), () => {}, true);
        return;
      case "ask":
        if (parsed.arg) row(t("Ask Miku"), parsed.arg, runCommand);
        else row(usage(), t("Type your question."), () => {}, true);
        return;
      case "remember":
        if (parsed.arg) row(t("Remember"), parsed.arg, runCommand);
        else row(usage(), t("Type the fact to keep."), () => {}, true);
        return;
      case "web":
        if (parsed.arg) row(t("Search the web"), parsed.arg, runCommand);
        else row(usage(), t("Type what to search for."), () => {}, true);
        return;
      case "runRoutine": {
        const routine = (State.settings.routines ?? []).find((r) => r.id === parsed.routineId);
        if (routine) row(t("Run routine"), routine.name, runCommand);
        else if (parsed.arg) {
          commandBox.append(
            h("div", { class: "memory-note", text: t("No routine matches \"{0}\".", { 0: parsed.arg }) }),
          );
        } else row(usage(), t("Type the routine's name."), () => {}, true);
        return;
      }
    }
  }

  function pageTitle(page: string): string {
    switch (page) {
      case "home": return t("Today");
      case "notes": return t("Notetaker");
      case "remember": return t("Remember");
      case "routines": return t("Routines");
      case "chat": return t("Chat");
      case "settingsView": return t("Settings");
      default: return page;
    }
  }

  /** Whether the box currently holds something Miku Command recognises. */
  function hasCommand(): boolean {
    return command !== null;
  }

  /** The box changed by something other than typing (a suggestion was clicked). */
  function rewriteInput(): void {
    asking = null;
    commandNote = "";
    command = parseCommandInput(input.value, State.settings.routines ?? []);
    drawAnswer();
    drawCommand();
    if (command?.explicit) {
      request++;
      hits = [];
      flat = [];
      state = "idle";
      selected = 0;
      drawStatus();
      drawResults();
      window.clearTimeout(debounce);
    } else {
      scheduleSearch();
    }
  }

  const filters = (): (MemorySource | null)[] => [null, ...SOURCE_ORDER];

  function drawChips() {
    clear(chips);
    const all = h("button", { class: `memory-chip${filter === null ? " on" : ""}`, text: t("All") });
    all.addEventListener("click", () => setFilter(null));
    chips.append(all);
    for (const source of SOURCE_ORDER) {
      // Notes and remembered facts are always searched; everything else can be switched off.
      if (!(State.settings.memorySources?.[source] ?? true) && !alwaysOn(source)) continue;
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
    // An explicit command owns the box; a filter chip must not search its `> …` text.
    if (!command?.explicit) void search();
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
      : t("Search your memory… (type > for commands)");
    askBtn.classList.toggle("on", Boolean(asking));
    drawChips();
    drawCommand();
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
    // `> …` pressed with the Ask button: `> tanya` asks its argument, any
    // other command still does its own job as it does with Ctrl+Enter, so a
    // command line is never sent to Miku as a question.
    if (command?.explicit) {
      if (command.kind === "ask") {
        const arg = command.arg.trim();
        if (!arg) return;
        input.value = arg;
        command = null;
        commandNote = "";
        drawCommand();
      } else {
        runCommand();
        return;
      }
    }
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
      case "remembered":
        actions.collapse();
        void Bridge.openSettingsOn("remember");
        break;
    }
  }

  function move(delta: number) {
    if (!flat.length) return;
    selected = Math.max(0, Math.min(flat.length - 1, selected + delta));
    drawResults();
  }

  const alwaysOn = (source: MemorySource): boolean => source === "notes" || source === "remembered";

  function cycleFilter(back: boolean) {
    const list = filters().filter((s) => s === null || alwaysOn(s) || (State.settings.memorySources?.[s] ?? true));
    const i = list.indexOf(filter);
    const next = list[(i + (back ? -1 : 1) + list.length) % list.length];
    setFilter(next);
  }

  input.addEventListener("input", () => {
    asking = null;
    commandNote = "";
    command = parseCommandInput(input.value, State.settings.routines ?? []);
    drawAnswer();
    drawCommand();
    if (command?.explicit) {
      // `> …` is a command, never a search: drop results the previous text left.
      request++;
      hits = [];
      flat = [];
      state = "idle";
      selected = 0;
      window.clearTimeout(debounce);
      drawStatus();
      drawResults();
    } else {
      scheduleSearch();
    }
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
      if (e.ctrlKey || e.metaKey) {
        // Ctrl+Enter asks; an explicit non-ask command still does its own job.
        if (command?.explicit && command.kind !== "ask") runCommand();
        else void ask();
      } else if (command) runCommand();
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
        command = null;
        commandNote = "";
        drawnLanguage = "";
        draw();
        window.setTimeout(() => input.focus(), 30);
        if (preset.trim()) void ask();
      }
      // A source switched off in Settings while its chip was picked falls back
      // to all, rather than searching a source that is no longer there.
      if (filter && !alwaysOn(filter) && !(State.settings.memorySources?.[filter] ?? true)) {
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
      if (command === "openSelection") {
        if (hasCommand()) runCommand();
        else if (flat[selected]) openHit(flat[selected]);
      }
    },
  };
}
