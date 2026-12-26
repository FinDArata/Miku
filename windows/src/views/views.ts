// Island views — DOM ports of IslandViewContent.swift. Paddings, font sizes,
// colours and wording are copied from the Swift views so both platforms read
// identically.

import { buildDeck, openDeckOn } from "./deck";
import { h, svg, clear } from "./dom";
import { ICONS } from "./icons";
import { State, type AgentTask } from "../core/state";
import type { IslandViewName, Tone } from "../core/layout";
import type { Sulk } from "../mochi/engine";
import { pillDefinition } from "../core/pills";
import { buildPlanPill, claudePillVisible, codexPillVisible, refreshCodexPlanUsage } from "./usage";
import { buildUpdate } from "./update";
import { language, t, tl, type Msg } from "../i18n/i18n";
import type { ViewCommand } from "../island/shortcuts";

export interface ViewActions {
  /** Her sulk after three pokes (BotEngine.poke), for views that draw their own Miku. */
  poked(): Sulk | null;
  setView(v: IslandViewName): void;
  collapse(): void;
  /** Folds a waiting card to the compact island without answering it. */
  foldApproval(): void;
  setFocus(id: string): void;
  openTerminal(): void;
  /** The ↗ button: opens whatever the focused pill points at. */
  openTarget(): void;
  openUrl(url: string): void;
  decide(d: "allow" | "deny"): void;
  /** Answers the question Claude Code asked: question text → chosen label. */
  answer(answers: Record<string, string | string[]>): void;
  /** Hands the pending request back to the terminal. */
  answerInTerminal(): void;
  /** The card's Always: this tool asks no more (the Settings switch, flipped). */
  rememberApproval(): void;
  toggleSound(): void;
  openSettingsWindow(): void;
  blip(): void;
  /** The island takes the keyboard (a text field in a card) or gives it back. */
  keyboard(on: boolean): void;
  /** Something is being typed in a card: the island stays open until it is sent or cleared. */
  holdOpen(on: boolean): void;
  /** Turns one pill's slide on or off (declares it, as Settings does), and keeps it. */
  toggleSlide(id: string): void;
}

export interface ViewHost {
  el: HTMLElement;
  sync(): void;
  /** Called when the view becomes active, for views with a text field. */
  focus?(): void;
  /** Called every frame while the view is on screen. True = needs another frame. */
  tick?(nowMs: number): boolean | void;
  /** Ctrl+O / Ctrl+E while the view is on screen (island/shortcuts.ts). */
  command?(command: ViewCommand): void;
}

// ── Shared pieces ─────────────────────────────────────────────────────────────

function card(tone: Tone, ...children: (Node | string)[]): HTMLElement {
  return h("div", { class: tone ? `card lit ${tone}` : "card" }, ...children);
}

// ── Header ────────────────────────────────────────────────────────────────────

export function buildHeader(actions: ViewActions): ViewHost {
  const tabHome = h("button", { class: "tab", title: tl("Overview"), onclick: () => go("overview") }, svg(ICONS.house, 17));
  // Files go on the shelf: the deck, on its Shelf page.
  const tabDrop = h("button", {
    class: "tab",
    title: tl("Shelf"),
    onclick: () => {
      openDeckOn("shelf");
      go("overview");
    },
  }, svg(ICONS.plus, 16));

  const gearBtn = h("button", { title: tl("Settings"), onclick: () => actions.openSettingsWindow() }, svg(ICONS.gearLine, 18, { stroke: 1.6 }));
  const soundBtn = h("button", { title: tl("Mute"), onclick: () => actions.toggleSound() }, svg(ICONS.speakerLine, 18, { stroke: 1.6 }));
  // Folds back to the compact island now, without waiting for the timer (the
  // Mac's ✕). A card waiting for an answer keeps the island open: no ✕ then.
  const closeBtn = h("button", { class: "close", title: tl("Close"), onclick: () => actions.collapse() }, svg(ICONS.xmark, 17));
  // Plan usage pills (off by default): before the gear, Claude first, as on the Mac.
  const claudePill = buildPlanPill(false);
  const codexPill = buildPlanPill(true);
  const planPills = h("div", { class: "plan-pills" }, claudePill.el, codexPill.el);
  let codexShown = false;

  function go(v: IslandViewName) {
    actions.blip();
    actions.setView(v);
  }

  // The overview's pager: one dot per slide, the arrows, and Edit to choose them.
  const prevBtn = h("button", { class: "pager-step", title: tl("Previous"), onclick: () => stepSlide(actions, -1) }, svg(ICONS.chevronLeft, 9));
  const nextBtn = h("button", { class: "pager-step", title: tl("Next"), onclick: () => stepSlide(actions, 1) }, svg(ICONS.chevronRight, 9));
  const dots = h("div", { class: "pager-dots" });
  const editBtn = h("button", {
    class: "pager-edit",
    onclick: () => {
      actions.blip();
      slideEditing = !slideEditing;
      State.notify();
    },
  });
  const pager = h("div", { class: "pager" }, prevBtn, dots, nextBtn, editBtn);
  let pagerKey = "";

  const el = h(
    "div",
    { id: "header" },
    h("div", { class: "tabs" }, tabHome, tabDrop),
    pager,
    h("div", { class: "header-actions" }, planPills, gearBtn, soundBtn, closeBtn),
  );
  const headerActions = el.lastElementChild as HTMLElement;

  let soundKey = "";
  return {
    el,
    sync() {
      const v = State.view;
      tabHome.classList.toggle("on", v === "overview");
      // The icon is rebuilt only when what it shows changes: a fresh SVG per
      // state change was re-laid-out for nothing.
      const sk = State.settings.soundEnabled ? "on" : "off";
      if (sk !== soundKey) {
        soundKey = sk;
        clear(soundBtn);
        soundBtn.append(svg(State.settings.soundEnabled ? ICONS.speakerLine : ICONS.speakerSlashLine, 18, { stroke: 1.6 }));
      }
      closeBtn.style.display = State.pendingApproval ? "none" : "";
      pager.style.display = v === "overview" ? "" : "none";
      if (v === "overview") syncPager();
      syncPlanPills();
    },
  };

  function syncPager() {
    const focus = State.focusTask?.id ?? null;
    const key = State.tasks.map((t) => `${t.id}:${t.color}:${t.pillBadge ?? ""}:${t.name}`).join("|") +
      `~${focus}~${slideEditing}~${language()}`;
    if (key === pagerKey) return;
    pagerKey = key;
    clear(dots);
    for (const task of State.tasks) {
      const b = h("button", {
        class: `pager-dot${task.id === focus ? " on" : ""}${task.pillBadge ? ` badge-${task.pillBadge}` : ""}`,
        title: slideLabel(task),
        onclick: () => actions.setFocus(task.id),
      });
      b.style.setProperty("--pill", task.color);
      dots.append(b);
    }
    const i = State.tasks.findIndex((t) => t.id === focus);
    prevBtn.toggleAttribute("disabled", slideEditing || i <= 0);
    nextBtn.toggleAttribute("disabled", slideEditing || i < 0 || i >= State.tasks.length - 1);
    dots.classList.toggle("dim", slideEditing);
    editBtn.classList.toggle("on", slideEditing);
    editBtn.title = slideEditing ? t("Done") : t("Edit");
    clear(editBtn);
    editBtn.append(svg(slideEditing ? ICONS.check : ICONS.stack, 11, { stroke: slideEditing ? 2.4 : 0 }));
  }

  function syncPlanPills() {
    const claudeOn = claudePillVisible();
    const codexOn = codexPillVisible();
    claudePill.el.style.display = claudeOn ? "" : "none";
    codexPill.el.style.display = codexOn ? "" : "none";
    planPills.classList.toggle("on", claudeOn || codexOn);
    // Both pills: the right side tightens so it still clears the screen edge.
    headerActions.classList.toggle("both-plans", claudeOn && codexOn);
    if (claudeOn) claudePill.sync();
    if (codexOn) codexPill.sync();
    // Codex is asked when its pill comes into view (stale answers only).
    const shown = codexOn && State.mode === "expanded";
    if (shown && !codexShown) refreshCodexPlanUsage();
    codexShown = shown;
  }
}

// ── Overview ──────────────────────────────────────────────────────────────────

/**
 * IntegrationCardView.agentSessionActive: a workspace tool or an agent — or
 * any other tagged agent — with something going on.
 */
export function hasSessionTicker(task: AgentTask): boolean {
  // A pill made for an agent's session (Gemini CLI, Codex… not declared) only
  // exists while that session does: it keeps the ticker from the first event.
  if (task.source === "agent" && !task.isIntegration) return true;
  const category = pillDefinition(task.id)?.category;
  const isSession = category === "workspace" || category === "agent" ||
    (category == null && task.id.startsWith("agent_"));
  return isSession && (task.state !== "idle" || task.steps.length > 0);
}

// ── Slides ────────────────────────────────────────────────────────────────────

/** The overview's slides are being chosen (the pager's Edit). */
let slideEditing = false;

/** What a slide is called in the pager: its pill's name. */
function slideLabel(task: AgentTask): string {
  return task.id === "integration_claude" ? pillDefinition(task.id)!.name : task.name;
}

/** Shows the next (1) or previous (-1) slide; false at either end. */
function stepSlide(actions: ViewActions, dir: 1 | -1): boolean {
  const i = State.tasks.findIndex((x) => x.id === State.focusTask?.id);
  const next = State.tasks[i + dir];
  if (i < 0 || !next) return false;
  actions.setFocus(next.id);
  return true;
}

// ── Note ──────────────────────────────────────────────────────────────────────

function buildNote(): ViewHost {
  const title = h("div", { class: "title" });
  const el = h("div", { class: "view" }, card(null, h("div", { class: "stack", style: "padding:0 18px 0 98px" }, title)));
  return {
    el,
    sync() {
      title.textContent = State.noteMessage ?? "";
    },
  };
}

// ── Placeholders filled in later stages ───────────────────────────────────────

function buildPlaceholder(title: Msg, sub: string): ViewHost {
  const body = h(
    "div",
    { class: "stack", style: "padding:0 18px 0 118px" },
    h("div", { class: "title", text: title }),
    h("div", { class: "sub", text: sub }),
  );
  return { el: h("div", { class: "view" }, card(null, body)), sync() {} };
}

// ── Registry ──────────────────────────────────────────────────────────────────

export function buildViews(actions: ViewActions): Map<IslandViewName, ViewHost> {
  const map = new Map<IslandViewName, ViewHost>();
  // The widget deck (views/deck.ts) is what the island opens on; the old
  // overview of slides is gone from the Miku build.
  map.set("overview", buildDeck(actions));
  map.set("note", buildNote());
  map.set("update", buildUpdate());
  // Not in the Windows v1: sending a file by email, window attach + web result.
  map.set("mail", buildPlaceholder(tl("Sending by email isn't in this version."), ""));
  map.set("searching", buildPlaceholder(tl("Claude is searching…"), ""));
  map.set("result", buildPlaceholder(tl("Result"), ""));
  return map;
}
