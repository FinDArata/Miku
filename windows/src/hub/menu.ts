// The Miku window's main menu: Miku big in the middle, one bubble per section on
// an arc over her head, her eyes (and chin) on the pointer. Picking one moves
// her to the left column and opens the page on the right, whose top bar holds
// the same props in a row.

import { h } from "../views/dom";
import { t } from "../i18n/i18n";
import { Bridge } from "../core/bridge";
import { VARIANT_KEYS } from "../mochi/wardrobe";
import { FlowBridge, type FlowStats } from "../core/flow";
import { MailBridge } from "../core/mail";
import { State } from "../core/state";
import type { Routine } from "../core/routines";
import { THEMES, backdrop, liveMochi, miniMiku, shownVariant, stageWeather } from "./hero";
import { drawProp } from "./props";
import { icon, number } from "./ui";
import type { Section } from "./nav";

/** Disc size and top-left corners: equal steps along an ellipse over her head. */
export function bubbleSpots(width: number, height: number, n: number): { size: number; spots: [number, number][] } {
  const size = Math.round(Math.max(80, Math.min(width * 0.0995, height * 0.156, 132)));
  const rx = Math.min(width * 0.425, 640);
  const cy = height * 0.615;
  const ry = cy - (size / 2 + height * 0.075);
  const STEPS = 400;
  const pts = Array.from({ length: STEPS + 1 }, (_, k): [number, number] => {
    const a = Math.PI * (1 + k / STEPS);
    return [width / 2 + Math.cos(a) * rx, cy + Math.sin(a) * ry];
  });
  const len = [0];
  for (let k = 1; k <= STEPS; k++) len.push(len[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
  const spots = Array.from({ length: n }, (_, i): [number, number] => {
    const goal = (len[STEPS] * i) / Math.max(1, n - 1);
    const [x, y] = pts[len.findIndex((l) => l >= goal - 1e-6)];
    return [x - size / 2, y - size / 2];
  });
  return { size, spots };
}

/** The next time an enabled schedule routine runs, as "HH:MM"; null for none. */
export function nextRoutine(routines: Routine[], now: Date): string | null {
  let best: { in: number; at: string } | null = null;
  const minute = now.getHours() * 60 + now.getMinutes();
  for (const r of routines) {
    if (!r.enabled || r.trigger.kind !== "schedule") continue;
    const [hh, mm] = r.trigger.at.split(":").map(Number);
    for (let day = 0; day <= 7; day++) {
      const wait = day * 1440 + hh * 60 + mm - minute;
      const weekday = (now.getDay() + day) % 7;
      if (wait <= 0 || (r.trigger.days.length > 0 && !r.trigger.days.includes(weekday))) continue;
      if (!best || wait < best.in) best = { in: wait, at: r.trigger.at };
      break;
    }
  }
  return best?.at ?? null;
}

/** One line of news per section, from real data; a missing answer says nothing. */
async function readNews(windows: boolean): Promise<Partial<Record<string, string>>> {
  const quiet = <T>(p: Promise<T>) => p.catch(() => null);
  const [stats, notes, facts, agents, mail] = await Promise.all([
    quiet<FlowStats | null>(FlowBridge.stats()),
    quiet(FlowBridge.notes()),
    quiet(Bridge.memoryRemembered()),
    quiet(Bridge.agentHooksList()),
    windows ? quiet(MailBridge.triage()) : null,
  ]);
  const news: Partial<Record<string, string>> = {};
  const today = stats?.daily?.at(-1)?.[1];
  if (today != null) news.dictation = t("{0} words today", { 0: number(today) });
  if (notes?.notes) {
    const open = notes.notes.flatMap((n) => n.todos ?? []).filter((x) => !x.done).length;
    news.notes = t("{0} meetings, {1} to-dos open", { 0: notes.notes.length, 1: open });
  }
  if (facts) news.remember = t("{0} things kept", { 0: facts.length });
  const next = nextRoutine(State.settings.routines ?? [], new Date());
  news.routines = next ? t("Next at {0}", { 0: next }) : t("No scheduled routine");
  if (agents) news.agents = t("{0} connected", { 0: agents.filter((a) => a.installed).length });
  if (mail?.today) news.mail = t("{0} sorted today", { 0: mail.today.sorted });
  news.wardrobe = t("Wearing {0}", { 0: t(VARIANT_KEYS[shownVariant()]) });
  news.settings = t("Island, sound, lyrics, accounts and more");
  return news;
}

export interface MenuOptions {
  windows: boolean;
  /** A bubble or a nav icon was picked. */
  pick(section: Section): void;
  /** Back was pressed. */
  back(): void;
  /** The line under her feet at rest. */
  rest(): string;
}

export function mainMenu(sections: Section[], opts: MenuOptions) {
  const canvas = h("canvas", { class: "hub-menu-miku", "aria-hidden": "true" }) as HTMLCanvasElement;
  const el = h("div", { class: "hub-menu" }, h("div", { class: "hub-menu-stage" }, canvas));
  // Behind everything: the particles and her variant's weather, over the whole window.
  const bgCanvas = h("canvas", { class: "hub-menu-bg" }) as HTMLCanvasElement;
  const weather = h("canvas", { class: "hub-menu-bg" }) as HTMLCanvasElement;
  const bg = h("div", { class: "hub-menu-backdrop", "aria-hidden": "true" }, bgCanvas, weather);
  backdrop(bgCanvas, THEMES.home.color, document.body, 0);
  stageWeather(weather);
  const engine = liveMochi(canvas);

  const arc = h("nav", { class: "mb-arc enter", "aria-label": "Menu" });
  const line = h("div", { class: "mb-line" });
  const foot = h("div", { class: "mb-foot" });
  const nav = h("nav", { class: "mb-nav", "aria-label": "Menu" });
  const backLabel = h("span", { text: t("Back") });
  const back = h("button", { class: "hub-menu-back", "aria-label": t("Back"), onclick: () => opts.back() }, icon("back"), backLabel);

  let news: Partial<Record<string, string>> = {};
  let pointed: Section | null = null;
  let poseTimer: ReturnType<typeof setTimeout> | undefined;
  const open = () => document.body.classList.contains("hub-open");

  const say = () => {
    const status = pointed && news[pointed.id];
    line.replaceChildren(...(pointed ? [h("b", { text: pointed.title() }), ...(status ? [document.createTextNode(` · ${status}`)] : [])] : [document.createTextNode(opts.rest())]));
    foot.textContent = opts.rest();
  };
  /** A bubble hovered or focused: its news under her feet, and she strikes its pose. */
  const point = (section: Section | null) => {
    clearTimeout(poseTimer);
    pointed = section;
    say();
    poseTimer = setTimeout(() => {
      if (!open()) engine.setHeldPose(section ? section.pose : null);
    }, section ? 90 : 220);
  };

  const bubbles = sections.map((section) => {
    const face = h("canvas", { "aria-hidden": "true" }) as HTMLCanvasElement;
    const name = h("span", { class: "mb-name", text: section.title() });
    const button = h("button", { class: "mb", onclick: () => opts.pick(section) },
      h("span", { class: "mb-in" }, h("span", { class: "mb-bob" }, h("span", { class: "mb-disc" }), face, name)));
    miniMiku(face, section.pose, section.prop);
    button.addEventListener("pointerenter", () => point(section));
    button.addEventListener("pointerleave", () => point(null));
    button.addEventListener("blur", () => point(null));
    button.addEventListener("focus", () => {
      if (!button.matches?.(":focus-visible")) return;
      point(section);
      // Her eyes follow the keyboard too: the focused bubble stands in for the pointer.
      const r = button.getBoundingClientRect();
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
    });
    arc.append(button);
    return { section, button, name };
  });

  arc.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[(e as KeyboardEvent).key];
    if (!step) return;
    e.preventDefault();
    const i = bubbles.findIndex((b) => b.button === document.activeElement);
    bubbles[(i + step + bubbles.length) % bubbles.length].button.focus();
  });

  const chips = sections.map((section) => {
    const c = h("canvas", { "aria-hidden": "true" }) as HTMLCanvasElement;
    c.width = c.height = 84;
    const x = c.getContext?.("2d");
    if (x) {
      x.scale(0.84, 0.84);
      drawProp(x, section.prop);
    }
    const button = h("button", { "aria-label": section.title(), onclick: () => opts.pick(section) }, c);
    nav.append(button);
    return { section, button };
  });

  function layout() {
    const { size, spots } = bubbleSpots(window.innerWidth || 1100, window.innerHeight || 720, bubbles.length);
    arc.style.setProperty("--d", `${size}px`);
    bubbles.forEach((b, i) => {
      b.button.style.left = `${spots[i][0]}px`;
      b.button.style.top = `${spots[i][1]}px`;
      // They come up one after the other, from the middle out.
      b.button.style.setProperty("--at", `${0.12 + Math.abs(i - (bubbles.length - 1) / 2) * 0.07}s`);
      b.button.style.setProperty("--bob", `${-i * 0.69}s`);
    });
  }
  layout();
  window.addEventListener("resize", layout);
  setTimeout(() => arc.classList.remove("enter"), 1100);

  async function refresh() {
    news = await readNews(opts.windows);
    for (const b of bubbles) b.button.setAttribute("aria-description", news[b.section.id] ?? "");
    say();
  }
  say();
  void refresh();

  return {
    el,
    bg,
    arc,
    line,
    foot,
    nav,
    back,
    refresh,
    /** Redraws the lines that name the dictation's state. */
    say,
    /** The page side shows `section`: she holds its pose, its chip lights. */
    show(section: Section) {
      clearTimeout(poseTimer);
      pointed = null;
      document.body.classList.add("hub-open");
      arc.inert = true;
      engine.setHeldPose(section.pose);
      for (const c of chips) {
        if (c.section === section) c.button.setAttribute("aria-current", "page");
        else c.button.removeAttribute("aria-current");
      }
    },
    close(section: Section | null) {
      document.body.classList.remove("hub-open");
      arc.classList.remove("enter");
      arc.inert = false;
      engine.setHeldPose(null);
      engine.greet();
      bubbles.find((b) => b.section === section)?.button.focus({ preventScroll: true });
      void refresh();
    },
    relabel() {
      for (const b of bubbles) b.name.textContent = b.section.title();
      for (const c of chips) c.button.setAttribute("aria-label", c.section.title());
      backLabel.textContent = t("Back");
      back.setAttribute("aria-label", t("Back"));
      void refresh();
    },
  };
}
