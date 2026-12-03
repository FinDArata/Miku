// The Hand-off sheet: from a task, an event, a mail, a note or a Memory
// result, start a headless Claude Code run in a project folder — in three
// clicks — and watch it from the same island.
//
// The sheet shows the command it will start and nothing secret: the folder,
// the fixed arguments, the prompt the user can edit. Run queues the session in
// Rust (src-tauri/src/handoff.rs); every action the agent asks for still goes
// through the approval card that already exists. Cancel kills the whole tree.

import { h, clear } from "./dom";
import { Bridge } from "../core/bridge";
import { State } from "../core/state";
import {
  commandPreview, folderName, handoffPrompt, outcomeOf, preview, sessions as readSessions, statusLabel,
  takeHandoffContext, type HandoffAgent, type HandoffContext, type HandoffSession,
} from "../core/handoff";
import type { ViewActions, ViewHost } from "./views";
import { language, t } from "../i18n/i18n";

/** How long a look at the sessions waits while the sheet is open. */
const SESSIONS_MS = 2000;

export function buildHandoff(actions: ViewActions): ViewHost {
  let agent: HandoffAgent | null = null;
  let recents: string[] = [];
  let project = "";
  let context: HandoffContext | null = null;
  let loaded = false;
  let busy = false;
  let error = "";
  let started: HandoffSession | null = null;
  let running: HandoffSession[] = [];
  let timer: number | null = null;
  let drawnKey = "";

  const title = h("div", { class: "dk-title", text: t("Hand to agent").toUpperCase() });
  const meta = h("div", { class: "dk-meta" });
  const contextLine = h("div", { class: "handoff-context" });
  const agents = h("div", { class: "handoff-chips" });
  const recentRow = h("div", { class: "handoff-chips" });
  const folder = h("input", {
    class: "dk-input handoff-folder",
    spellcheck: "false",
    placeholder: t("Project folder"),
  }) as HTMLInputElement;
  const prompt = h("textarea", {
    class: "handoff-prompt",
    spellcheck: "false",
    rows: "4",
    placeholder: t("Write what the agent should do."),
  }) as HTMLTextAreaElement;
  const previewLine = h("div", { class: "handoff-preview" });
  const errorLine = h("div", { class: "handoff-error" });
  const sessionsBox = h("div", { class: "handoff-sessions" });
  const runBtn = h("button", { class: "btn primary", text: t("Run") });
  const cancelBtn = h("button", { class: "btn secondary", text: t("Cancel") });
  const copyBtn = h("button", { class: "sh-link dim", text: t("Copy the prompt") });
  // The body scrolls when the day is busy; Run and Cancel stay pinned below,
  // so a long context or many sessions can never hide the way to start.
  const mainBox = h("div", { class: "handoff-main" },
    h("div", { class: "handoff-label", text: t("Agent") }), agents,
    h("div", { class: "handoff-label", text: t("Project folder") }), recentRow,
    folder,
    h("div", { class: "handoff-row handoff-prompt-head" },
      h("div", { class: "handoff-label", text: t("Prompt") }), h("div", { class: "grow" }), copyBtn),
    prompt,
    errorLine,
    h("div", { class: "handoff-label", text: t("Sessions") }), sessionsBox,
  );
  const body = h("div", { class: "handoff-body" },
    h("div", { class: "dk-head" }, title, meta),
    contextLine,
    mainBox,
    h("div", { class: "handoff-actions" },
      previewLine,
      h("div", { class: "grow" }),
      runBtn,
      cancelBtn),
    h("div", { class: "handoff-note", text: t("Everything it asks for still needs your approval.") }),
  );
  const el = h("div", { class: "view" }, h("div", { class: "card lit teal handoff-card" }, body));

  /** The folder as the sheet stands: what was typed wins over the picked one. */
  const currentProject = () => folder.value.trim() || project;

  /** The keyboard belongs to the island while these are used. */
  for (const field of [folder, prompt] as (HTMLInputElement | HTMLTextAreaElement)[]) {
    field.addEventListener("mousedown", () => {
      void Bridge.focusWindow(true);
      window.setTimeout(() => field.focus(), 60);
    });
    field.addEventListener("blur", () => void Bridge.focusWindow(false));
    field.addEventListener("keydown", (e) => {
      const key = (e as KeyboardEvent).key;
      e.stopPropagation();
      if (key === "Escape") {
        e.preventDefault();
        close();
      }
    });
  }

  function close() {
    if (timer != null) {
      window.clearInterval(timer);
      timer = null;
    }
    drawnKey = "";
    actions.setView(State.defaultView());
  }

  async function load() {
    if (busy) return;
    busy = true;
    errorLine.textContent = "";
    try {
      const [found, folders, recent] = await Promise.all([
        Bridge.handoffAgents(),
        Bridge.handoffRecents(),
        readSessions(),
      ]);
      agent = found?.find((a) => a.id === "claude") ?? found?.[0] ?? null;
      recents = folders ?? [];
      running = recent;
      if (!project) project = recents[0] ?? "";
      folder.value = project;
    } catch (err) {
      error = String(err).replace(/^Error:\s*/, "");
      errorLine.textContent = error;
    } finally {
      busy = false;
      draw();
    }
  }

  function draw() {
    const key = [
      language(), context?.title ?? "", context?.detail ?? "", agent?.installed ?? false,
      recents.join("|"), project, busy, error, started?.id ?? "",
      ...running.map((s) => `${s.id}:${s.status}:${s.result ?? s.error ?? ""}`),
    ].join("~");
    if (key === drawnKey) return;
    drawnKey = key;

    meta.textContent = agent?.name ?? "";
    contextLine.textContent = context
      ? (context.detail ? `${context.title} — ${preview(context.detail, 90)}` : context.title)
      : "";
    contextLine.title = context ? [context.title, context.detail ?? ""].join("\n").trim() : "";

    clear(agents);
    if (agent) {
      const chip = h("button", { class: agent.installed ? "handoff-chip on" : "handoff-chip", text: agent.name });
      chip.disabled = !agent.installed;
      chip.title = agent.installed ? agent.name : t("Claude Code is not installed.");
      agents.append(chip);
    }

    clear(recentRow);
    for (const path of recents) {
      const b = h("button", { class: "handoff-chip", text: folderName(path), title: path });
      b.addEventListener("click", () => {
        project = path;
        folder.value = path;
        drawnKey = "";
        draw();
      });
      recentRow.append(b);
    }

    previewLine.textContent = commandPreview(agent, currentProject());
    previewLine.title = currentProject() || t("Pick a project folder.");

    copyBtn.hidden = !context && !prompt.value.trim();
    runBtn.toggleAttribute("disabled", busy || !agent?.installed);

    clear(sessionsBox);
    if (!running.length) {
      sessionsBox.append(h("div", { class: "handoff-note", text: t("No hand-offs yet.") }));
    }
    for (const session of running.slice(0, 2)) {
      const cancel = h("button", { class: "sh-link dim", text: t("Cancel") });
      cancel.hidden = session.status !== "queued" && session.status !== "running";
      cancel.addEventListener("click", () => void cancelSession(session.id));
      const row = h("div", { class: `handoff-session ${session.status}` },
        h("span", { class: "handoff-state", text: statusLabel(session.status) }),
        h("span", { class: "handoff-what", text: `${session.agentName} · ${folderName(session.project)}`, title: session.project }),
        h("span", { class: "handoff-out", text: outcomeOf(session) }),
        cancel,
      );
      sessionsBox.append(row);
    }
  }

  async function refresh() {
    try {
      running = await readSessions();
    } catch {
      return;
    }
    // Nothing left to wait for: the timer stops by itself.
    if (timer != null && !running.some((s) => s.status === "running" || s.status === "queued")) {
      window.clearInterval(timer);
      timer = null;
    }
    draw();
  }

  async function cancelSession(id: string) {
    try {
      await Bridge.handoffCancel(id);
    } catch (err) {
      errorLine.textContent = String(err).replace(/^Error:\s*/, "");
    }
    await refresh();
  }

  async function run() {
    if (busy) return;
    error = "";
    errorLine.textContent = "";
    const text = prompt.value.trim();
    const where = currentProject();
    if (!where) {
      errorLine.textContent = t("Pick a project folder.");
      return;
    }
    if (!text) {
      errorLine.textContent = t("Write what the agent should do.");
      return;
    }
    busy = true;
    draw();
    try {
      started = await Bridge.handoffStart(where, text);
      running = await readSessions();
      if (timer == null) timer = window.setInterval(() => void refresh(), SESSIONS_MS);
    } catch (err) {
      errorLine.textContent = String(err).replace(/^Error:\s*/, "");
    } finally {
      busy = false;
      draw();
    }
  }

  runBtn.addEventListener("click", () => void run());
  cancelBtn.addEventListener("click", close);
  copyBtn.addEventListener("click", async () => {
    try {
      const { FlowBridge } = await import("../core/flow");
      await FlowBridge.copy(prompt.value.trim());
      copyBtn.textContent = t("Copied");
      window.setTimeout(() => (copyBtn.textContent = t("Copy the prompt")), 1400);
    } catch {
      // The clipboard is the platform's: a refusal leaves the text where it is.
    }
  });

  return {
    el,
    sync() {
      if (State.view !== "handoff") {
        if (timer != null) {
          window.clearInterval(timer);
          timer = null;
        }
        return;
      }
      // Every entry point leaves its context; the sheet takes the newest one.
      const next = takeHandoffContext();
      if (next) {
        context = next;
        prompt.value = handoffPrompt(next);
        drawnKey = "";
      }
      if (!loaded) {
        loaded = true;
        void load();
      } else if (timer == null && running.some((s) => s.status === "running" || s.status === "queued")) {
        timer = window.setInterval(() => void refresh(), SESSIONS_MS);
      }
      draw();
    },
    focus() {
      prompt.focus();
    },
  };
}
