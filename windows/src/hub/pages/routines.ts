// Rutinitas Miku: "when this happens, do that".
//
// The list of routines (switch on/off, run now, edit, delete), a small recipe
// shelf to start from, and the editor. Routines live in Settings (`routines`);
// the Rust clock fires the scheduled ones and the island runs the action
// (core/routines.ts). "Run now" here runs the same runner with the hub's own
// capabilities and shows the result as a note on the page.

import { h, clear } from "../../views/dom";
import { language, t, weekdayShort } from "../../i18n/i18n";
import { Bridge } from "../../core/bridge";
import { State } from "../../core/state";
import {
  ROUTINE_ACTION_KINDS,
  ROUTINE_EVENTS,
  ROUTINE_PAGES,
  blankRoutine,
  fireFor,
  newRoutineId,
  runRoutine,
  sortRoutines,
  validateRoutine,
  type Routine,
  type RoutineAction,
  type RoutineActionKind,
  type RoutineEvent,
  type RoutinePage,
  type RoutineProblem,
  type RoutineTrigger,
} from "../../core/routines";
import { standaloneDeps } from "../../island/routines";
import type { HubContext, PageId } from "../shell";
import { button, iconButton, segmented, select, toggle } from "../ui";

/** The full name of a weekday, for the day chip's tooltip. */
function weekdayLong(day: number): string {
  try {
    return new Intl.DateTimeFormat(language(), { weekday: "long", timeZone: "UTC" }).format(
      new Date(Date.UTC(2024, 0, 7 + day)),
    );
  } catch {
    return weekdayShort(day);
  }
}

function eventLabel(event: string): string {
  switch (event) {
    case "agent-done":
      return t("An agent finishes a turn");
    default:
      return event;
  }
}

function pageLabel(page: RoutinePage): string {
  switch (page) {
    case "home":
      return t("Home");
    case "notes":
      return t("Notetaker");
    case "remember":
      return t("Remember");
    case "routines":
      return t("Routines");
    case "chat":
      return t("AI & accounts");
    case "settingsView":
      return t("Settings");
  }
}

/** One line saying when the routine runs. */
export function triggerSummary(trigger: RoutineTrigger): string {
  if (trigger.kind === "event") return eventLabel(trigger.event);
  if (trigger.days.length === 0) return t("Every day at {0}", { 0: trigger.at });
  const days = [...trigger.days].sort((a, b) => a - b).map(weekdayShort).join(", ");
  return t("At {0} ({1})", { 0: trigger.at, 1: days });
}

/** One line saying what the routine does. */
export function actionSummary(action: RoutineAction): string {
  switch (action.kind) {
    case "remember":
      return t("Remember: {0}", { 0: action.text });
    case "notify":
      return t("Notice: {0}", { 0: action.title });
    case "ask":
      return t("Ask Miku: {0}", { 0: action.prompt });
    case "openUrl":
      return t("Open link: {0}", { 0: action.url });
    case "openPage":
      return t("Open page: {0}", { 0: pageLabel(action.page) });
  }
}

/** A fresh action of a kind, keeping text where the two kinds share a field. */
function actionOfKind(kind: RoutineActionKind, previous?: RoutineAction): RoutineAction {
  const carryRemember = previous?.kind === "remember" ? previous.text : "";
  const carryAsk = previous?.kind === "ask" ? previous.prompt : "";
  const carryTitle = previous?.kind === "notify" ? previous.title : "";
  const carryUrl = previous?.kind === "openUrl" ? previous.url : "";
  switch (kind) {
    case "remember":
      return { kind: "remember", text: carryRemember || carryAsk };
    case "notify":
      return { kind: "notify", title: carryTitle || "", body: "" };
    case "ask":
      return { kind: "ask", prompt: carryAsk || carryRemember };
    case "openUrl":
      return { kind: "openUrl", url: carryUrl || "https://" };
    case "openPage":
      return { kind: "openPage", page: "home" };
  }
}

function triggerOfKind(kind: "schedule" | "event", previous?: RoutineTrigger): RoutineTrigger {
  if (kind === "event") return { kind: "event", event: ROUTINE_EVENTS[0] };
  if (previous?.kind === "schedule") return previous;
  return { kind: "schedule", at: "09:00", days: [] };
}

function problemText(problem: RoutineProblem): string {
  switch (problem) {
    case "name":
      return t("Give the routine a name.");
    case "time":
      return t("Use a time like 09:30.");
    case "days":
      return t("Choose a valid weekday.");
    case "event":
      return t("Choose an event.");
    case "text":
      return t("Fill in the action.");
    case "title":
      return t("Fill in the action.");
    case "url":
      return t("Use a link that starts with http:// or https://.");
    case "page":
      return t("Choose a page.");
  }
}

interface Recipe {
  name: () => string;
  make: () => Routine;
}

function recipes(): Recipe[] {
  return [
    {
      name: () => t("Morning memory"),
      make: () => ({
        ...blankRoutine(),
        name: t("Morning memory"),
        trigger: { kind: "schedule", at: "08:30", days: [1, 2, 3, 4, 5] },
        action: { kind: "remember", text: t("Today ({date}): what matters most?") },
      }),
    },
    {
      name: () => t("Agent finished"),
      make: () => ({
        ...blankRoutine(),
        name: t("Agent finished"),
        trigger: { kind: "event", event: "agent-done" },
        action: {
          kind: "notify",
          title: t("Agent finished"),
          body: t("An agent finished its turn. Check the island for the result."),
        },
      }),
    },
    {
      name: () => t("End of day recap"),
      make: () => ({
        ...blankRoutine(),
        name: t("End of day recap"),
        trigger: { kind: "schedule", at: "17:30", days: [] },
        action: { kind: "ask", prompt: t("Summarize what I worked on today ({date}).") },
      }),
    },
  ];
}

export async function routinesPage(page: HTMLElement, ctx: HubContext) {
  let editing: Routine | null = null;
  let isNew = false;
  let problem: RoutineProblem | null = null;
  let note = "";

  const routines = (): Routine[] => State.settings.routines ?? [];

  /** "Error: disk penuh" reads better as "disk penuh". */
  const errorText = (err: unknown): string => String(err).replace(/^Error:\s*/, "");

  async function saveRoutines(next: Routine[]): Promise<void> {
    // Keep the old list on screen until the file really took the new one.
    const settings = { ...State.settings, routines: next };
    await Bridge.saveSettings(settings);
    State.settings = settings;
  }

  function showNote(text: string) {
    note = text;
    drawList();
  }

  page.append(
    ctx.hero(
      "routines",
      t("Routines"),
      t("When this happens, do that."),
      [button(t("New routine"), startNew, "primary")],
      true,
    ),
  );

  const body = h("div", { class: "routines-body" });
  page.append(body);

  function startNew() {
    editing = blankRoutine();
    isNew = true;
    problem = null;
    note = "";
    drawList();
  }

  function startEdit(routine: Routine) {
    editing = structuredClone(routine);
    isNew = false;
    problem = null;
    note = "";
    drawList();
  }

  function startFromRecipe(recipe: Recipe) {
    editing = recipe.make();
    isNew = true;
    problem = null;
    note = "";
    drawList();
  }

  function cancelEdit() {
    editing = null;
    problem = null;
    drawList();
  }

  async function submitEdit() {
    if (!editing) return;
    const found = validateRoutine(editing);
    problem = found;
    if (found) {
      drawList();
      return;
    }
    const draft = structuredClone(editing) as Routine;
    draft.name = draft.name.trim();
    const next = isNew
      ? [...routines(), draft]
      : routines().map((r) => (r.id === draft.id ? draft : r));
    try {
      await saveRoutines(next);
      editing = null;
      problem = null;
      note = t("Saved.");
    } catch (err) {
      note = errorText(err);
    }
    drawList();
  }

  function toggleRoutine(routine: Routine, on: boolean) {
    const next = routines().map((r) => (r.id === routine.id ? { ...r, enabled: on } : r));
    void saveRoutines(next).then(drawList, (err) => showNote(errorText(err)));
  }

  function deleteRoutine(routine: Routine) {
    if (!window.confirm(t("Delete this routine?"))) return;
    const next = routines().filter((r) => r.id !== routine.id);
    void saveRoutines(next).then(drawList, (err) => showNote(errorText(err)));
  }

  function runNow(routine: Routine) {
    note = "";
    drawList();
    const deps = standaloneDeps(
      {
        notify: (notice) => {
          const body = notice.body.trim();
          showNote(body ? `${notice.title} — ${body}` : notice.title);
        },
      },
      (target) => ctx.navigate(target as PageId),
    );
    void runRoutine(fireFor(routine), deps, t).then(() => {
      // remember/open actions do not notify: say where it went.
      if (note === "") showNote(t("Ran."));
    });
  }

  function drawEditor(): HTMLElement {
    const draft = editing as Routine;
    const wrap = h("section", { class: "hub-card routine-editor" });
    const nameInput = h("input", {
      class: "hub-input",
      type: "text",
      placeholder: t("Routine name"),
      value: draft.name,
    }) as HTMLInputElement;
    nameInput.addEventListener("input", () => {
      draft.name = nameInput.value;
    });
    wrap.append(
      h("div", { class: "hub-group", text: isNew ? t("New routine") : t("Edit routine") }),
      h("label", { class: "routine-field" }, h("span", { text: t("Name") }), nameInput),
    );

    // When
    wrap.append(
      h("div", { class: "hub-group", text: t("When") }),
      segmented<"schedule" | "event">(
        [
          ["schedule", t("At a time")],
          ["event", t("When something happens")],
        ],
        draft.trigger.kind,
        (kind) => {
          draft.trigger = triggerOfKind(kind, draft.trigger);
          drawList();
        },
      ),
    );
    if (draft.trigger.kind === "schedule") {
      const timeInput = h("input", {
        class: "hub-input routine-time",
        type: "time",
        value: draft.trigger.at,
      }) as HTMLInputElement;
      timeInput.addEventListener("input", () => {
        if (draft.trigger.kind === "schedule") draft.trigger.at = timeInput.value;
      });
      wrap.append(h("label", { class: "routine-field" }, h("span", { text: t("Time") }), timeInput));
      const days = h("div", { class: "routine-days" });
      for (let day = 0; day < 7; day++) {
        const on = draft.trigger.days.includes(day);
        const chip = h(
          "button",
          {
            class: `routine-day${on ? " on" : ""}`,
            type: "button",
            title: weekdayLong(day),
            text: weekdayShort(day),
          },
        ) as HTMLButtonElement;
        chip.addEventListener("click", () => {
          if (draft.trigger.kind !== "schedule") return;
          const set = new Set(draft.trigger.days);
          if (set.has(day)) set.delete(day);
          else set.add(day);
          draft.trigger.days = [...set].sort((a, b) => a - b);
          drawList();
        });
        days.append(chip);
      }
      wrap.append(
        h("div", { class: "routine-field" }, h("span", { text: t("Days") }), days),
        h("div", { class: "hub-note", text: t("Leave every day off to run daily.") }),
      );
    } else {
      wrap.append(
        h(
          "label",
          { class: "routine-field" },
          h("span", { text: t("Event") }),
          select<string>(
            ROUTINE_EVENTS.map((event) => [event, eventLabel(event)]),
            draft.trigger.event,
            (event) => {
              if (draft.trigger.kind === "event") draft.trigger.event = event as RoutineEvent;
            },
          ),
        ),
      );
    }

    // Then
    wrap.append(
      h(
        "label",
        { class: "routine-field" },
        h("span", { text: t("Then") }),
        select<RoutineActionKind>(
          ROUTINE_ACTION_KINDS.map((kind) => [kind, actionKindLabel(kind)]),
          draft.action.kind,
          (kind) => {
            draft.action = actionOfKind(kind, draft.action);
            drawList();
          },
        ),
      ),
    );

    const action = draft.action;
    if (action.kind === "remember" || action.kind === "ask") {
      const area = h("textarea", {
        class: "hub-textarea",
        rows: "2",
        placeholder: action.kind === "remember" ? t("What should Miku remember?") : t("What should Miku be asked?"),
      }) as HTMLTextAreaElement;
      area.value = action.kind === "remember" ? action.text : action.prompt;
      area.addEventListener("input", () => {
        if (draft.action.kind === "remember") draft.action.text = area.value;
        else if (draft.action.kind === "ask") draft.action.prompt = area.value;
      });
      wrap.append(area);
    } else if (action.kind === "notify") {
      const title = h("input", {
        class: "hub-input",
        type: "text",
        placeholder: t("Title"),
        value: action.title,
      }) as HTMLInputElement;
      title.addEventListener("input", () => {
        if (draft.action.kind === "notify") draft.action.title = title.value;
      });
      const bodyArea = h("textarea", {
        class: "hub-textarea",
        rows: "2",
        placeholder: t("Message"),
      }) as HTMLTextAreaElement;
      bodyArea.value = action.body;
      bodyArea.addEventListener("input", () => {
        if (draft.action.kind === "notify") draft.action.body = bodyArea.value;
      });
      wrap.append(title, bodyArea);
    } else if (action.kind === "openUrl") {
      const url = h("input", {
        class: "hub-input",
        type: "text",
        placeholder: "https://…",
        value: action.url,
      }) as HTMLInputElement;
      url.addEventListener("input", () => {
        if (draft.action.kind === "openUrl") draft.action.url = url.value;
      });
      wrap.append(url);
    } else if (action.kind === "openPage") {
      wrap.append(
        select<string>(
          ROUTINE_PAGES.map((target) => [target, pageLabel(target)]),
          action.page,
          (target) => {
            if (draft.action.kind === "openPage") draft.action.page = target as RoutinePage;
          },
        ),
      );
    }

    wrap.append(h("div", { class: "hub-note", text: t("Use {date}, {time} and {event} in the text.") }));
    if (problem) wrap.append(h("div", { class: "hub-warn", text: problemText(problem) }));
    // A failed save stays visible next to Save instead of vanishing in the list.
    if (note) wrap.append(h("div", { class: "hub-warn", text: note }));

    wrap.append(
      h(
        "div",
        { class: "routine-editor-actions" },
        button(t("Save"), () => void submitEdit(), "primary"),
        button(t("Cancel"), cancelEdit),
      ),
    );
    return wrap;
  }

  function drawList() {
    clear(body);
    if (editing) {
      body.append(drawEditor());
      return;
    }
    if (note) body.append(h("div", { class: "hub-note routine-note", text: note }));

    const all = sortRoutines(routines());
    if (all.length === 0) {
      body.append(h("div", { class: "hub-note routine-empty", text: t("No routines yet. Pick a recipe below or make one from scratch.") }));
    }
    for (const routine of all) {
      body.append(
        h(
          "section",
          { class: `hub-card routine-row${routine.enabled ? "" : " off"}` },
          h(
            "div",
            { class: "routine-row-main" },
            h("div", { class: "routine-row-text" },
              h("div", { class: "routine-row-name", text: routine.name }),
              h("div", { class: "routine-row-when", text: triggerSummary(routine.trigger) }),
              h("div", { class: "routine-row-then", text: actionSummary(routine.action) }),
            ),
            h(
              "div",
              { class: "routine-row-actions" },
              toggle(routine.enabled, (on) => toggleRoutine(routine, on)),
              button(t("Run now"), () => runNow(routine)),
              iconButton("pencil", t("Edit"), () => startEdit(routine)),
              iconButton("trash", t("Delete"), () => deleteRoutine(routine)),
            ),
          ),
        ),
      );
    }

    const shelf = h(
      "section",
      { class: "routine-recipes" },
      h("div", { class: "hub-group", text: t("Recipes") }),
    );
    const list = h("div", { class: "routine-recipe-list" });
    for (const recipe of recipes()) {
      list.append(button(recipe.name(), () => startFromRecipe(recipe)));
    }
    shelf.append(list);
    body.append(shelf);
  }

  drawList();
}

function actionKindLabel(kind: RoutineActionKind): string {
  switch (kind) {
    case "remember":
      return t("Remember a fact");
    case "notify":
      return t("Show a notice");
    case "ask":
      return t("Ask Miku");
    case "openUrl":
      return t("Open a link");
    case "openPage":
      return t("Open a page");
  }
}

// Kept for tests and for a stable export surface.
export { newRoutineId };
