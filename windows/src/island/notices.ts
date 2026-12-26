// What the closed island tells you without opening: the "Pita Kabar"
// (docs/mockups/approved-designs.html). The island itself opens a little wider
// for the news, Miku half-length on the left; there is no card of its own and
// nothing hangs below.
//
// - News goes away by itself after ten seconds, held while the pointer is on it
//   or a reply is being typed. Going away is not reading: the Notif page keeps it.
// - A permission or a question stays until it is answered. "Later" closes it and
//   leaves a labelled yellow flag on the island that opens it again.
// - Nothing but a click on Allow, Deny, Always or an answer ever answers.
//
// The ribbon and the flag live in the island's root, beside the island, and the
// island asks how much room they need (window size, click area).

import { Bridge } from "../core/bridge";
import { Sound } from "../core/sound";
import { State, mikuStill, type ApprovalInfo, type Ritual } from "../core/state";
import { lastTextStep } from "../core/diff";
import type { SoonEvent } from "../core/soon";
import { briefingLine, composeBriefing, daypart } from "../core/briefing";
import type { ViewActions } from "../views/views";
import { WhatsApp, preview, type WaConversation } from "../core/whatsapp";
import { CHIBI_W, drawChibi, type ChibiPose } from "../mochi/chibi";
import { PING_TOP, drawDrop, drawPing } from "../mochi/ping";
import { parseVariant, resolveVariantNow } from "../mochi/wardrobe";
import { appIcon } from "../views/appicons";
import { h, svg } from "../views/dom";
import { ensureJapaneseTokenizer, languageOfLines, romanizeMixed, scriptOf } from "../lyrics/romanize";
import { language, t, tn } from "../i18n/i18n";
import { ctx2d } from "../core/canvas";
import * as NoticeHistory from "./history";
import { Updates } from "./update";
import { percent } from "../core/update";
import { localized, type WhatsNewRelease } from "../whats-new/whats-new";

/** How long news stays without a pointer on it or a reply being typed. */
export const NOTICE_MS = 10_000;
/** The open ribbon's width; its height follows what it says. */
export const NOTICE_W = 364;
/** How long a fresh permission or question ignores clicks on its buttons:
 *  it opens under a cursor that was busy with something else. */
const CLICK_GUARD_MS = 600;
/** Beyond this the oldest waiting news is dropped (the Notif page has it). */
const QUEUE_MAX = 8;
/** The ribbon closing before the window shrinks under it. */
const CLOSE_MS = 300;
/** Between the island and the flag, so nothing on the island is covered. */
const FLAG_GAP = 3;

/** The signs on the kind line (24×24 paths). */
const MARKS = {
  check: "M5 12.5 10 17.5 19.5 7",
  cross: "M6.5 6.5l11 11M17.5 6.5l-11 11",
  moon: "M19 14.5A8 8 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z",
  bang: "M12 4v10M12 19.5v.1",
  calendar: "M5 6.5h14V20H5zM5 11h14M9 4v4M15 4v4",
  down: "M12 4v11M7.5 11 12 15.5 16.5 11M5 20h14",
  shield: "M12 3.5 19 6v6c0 4-3 7-7 8.5C8 19 5 16 5 12V6zM12 8.5v4M12 15.7v.1",
  ask: "M8.5 9a3.5 3.5 0 1 1 5 3.2c-1 .6-1.5 1.2-1.5 2.3M12 18.5v.1",
} as const;

function mark(name: keyof typeof MARKS, size: number): SVGElement {
  return svg(MARKS[name], size, { stroke: name === "bang" ? 4 : 2.6 });
}

export interface NoticeHost {
  /** Opens the island on the waiting card (approval or question). */
  openApproval(): void;
  /** Opens the island's deck on the Agents page, on this agent. */
  openAgents(agentId?: string): void;
  /** Opens the island's deck on the Calendar page (the morning news). */
  openCalendar(): void;
  /** The room changed: window size and click area follow. */
  relayout(): void;
  /** What a permission or question answers with (the island's own actions). */
  request: Pick<ViewActions, "decide" | "rememberApproval" | "answer" | "answerInTerminal" | "openTerminal">;
}

/** One piece of news, or the request being asked. */
interface News {
  /** Newer news with the same key takes its place. */
  key: string;
  color: string;
  label: string;
  icon: Node;
  title: string;
  msg: string;
  /** Miku: one of the app's animations takes the place of a pose. */
  pose: ChibiPose;
  anim?: "ping" | "drop";
  /** A click on the title goes there (finished agents, chats). */
  open?: () => void;
  act?: HTMLElement;
  rest?: HTMLElement[];
  /** A permission or a question: never expires, never covered. */
  must?: boolean;
  /** An ordinary app notification: no buttons at all. */
  plain?: boolean;
  /** All of its text, not cut to the usual lines. */
  full?: boolean;
  /** What the × does besides closing. */
  dismiss?: () => void;
  /** When its animation began: it is not played again when it comes back. */
  from?: number;
}

export class Notices {
  readonly noticeEl: HTMLElement;
  readonly flagEl: HTMLElement;
  private miku: HTMLCanvasElement | null = null;
  private body: HTMLElement | null = null;
  private head: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private msgEl: HTMLElement | null = null;
  private toolsEl: HTMLElement | null = null;
  private restEl: HTMLElement | null = null;
  private raf: number | null = null;
  private readonly started = performance.now();
  private now: News | null = null;
  private queue: News[] = [];
  /** The agent whose turn ended, until it is seen. */
  private finished: string | null = null;
  /** The permission or question on the ribbon (its requestId), while it is up. */
  private requestShown: string | null = null;
  /** The request "Later" closed: only its flag stays until it is asked for. */
  private requestFolded: string | null = null;
  private requestAt = 0;
  /** Long commands whose "See all" was pressed: only those can be allowed. */
  private readonly seen = new Set<string>();
  /** A question's progress: which one, what is answered, what is ticked. */
  private quiz = { id: "", index: 0, answers: {} as Record<string, string | string[]>, picked: new Set<string>() };
  private flagKey = "";
  private flagW = 0;
  /** The island's size under the ribbon: where it opens from and closes to. */
  private island = { w: 0, h: 0 };
  /** The pointer on the ribbon, and on the notch: the news is held while either
   *  is true. The notch side comes from Rust's `closed-hover` heartbeat, which
   *  repeats every ≤250 ms while the pointer rests on the folded window — its
   *  absence for a beat and a half is how "left" is known. */
  private hoveringCard = false;
  private insideNotch = false;
  private foldTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  /** The news up is the update's: it follows Updates.status while it is up. */
  private updateShown = false;
  private updateKey = "";
  private updateFill: HTMLElement | null = null;

  private readonly host: NoticeHost;

  constructor(host: NoticeHost) {
    this.host = host;
    this.noticeEl = h("div", { class: "nt-card" });
    this.noticeEl.addEventListener("mouseenter", () => this.hover(true));
    this.noticeEl.addEventListener("mouseleave", () => this.hover(false));
    // A press inside must not reach the island's own press handler (it would open it).
    this.noticeEl.addEventListener("mousedown", (e) => e.stopPropagation());
    // A plain notification has no ×: a click on it puts it away.
    this.noticeEl.addEventListener("click", () => {
      if (this.now?.plain) this.next();
    });
    // Right-click dismisses news too, never a request; the reply field keeps
    // its menu, where copy lives.
    this.noticeEl.addEventListener("contextmenu", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "INPUT") return;
      e.preventDefault();
      if (!this.now?.must) this.dismiss();
    });

    this.flagEl = h("button", { class: "nt-flag" });
    this.flagEl.addEventListener("mousedown", (e) => e.stopPropagation());
    this.flagEl.addEventListener("click", () => this.host.openApproval());
  }

  /** Visible now: the window and the click area must hold them. */
  get noticeOn(): boolean {
    return this.now != null;
  }
  get flagOn(): boolean {
    return this.flagKey !== "";
  }
  /** The ribbon's height: what its content takes. */
  get noticeH(): number {
    return this.body ? this.body.offsetHeight + 1 : 0;
  }
  /** How far the flag reaches past the island's right edge. */
  get flagReach(): number {
    return this.flagOn ? this.flagW : 0;
  }
  /** The request on the ribbon, if a permission or question is up. */
  get requestOnCard(): string | null {
    return this.now ? this.requestShown : null;
  }

  // ── A permission or a question ─────────────────────────────────────────────

  /**
   * The waiting permission or question, which stays until it is answered or
   * closed with Later; null takes it down. `force` brings a closed one back (a
   * click on the flag, the Go to alert shortcut). Nothing is ever answered
   * without a click on its buttons.
   */
  request(req: ApprovalInfo | null, force: boolean) {
    if (!req) {
      this.requestFolded = null;
      if (this.requestShown != null) {
        this.requestShown = null;
        if (this.now?.must) this.next();
      }
      this.sync();
      return;
    }
    if (force) this.requestFolded = null;
    // The open island is folded first (island.ts showRequest).
    if (this.requestFolded === req.requestId || State.mode === "expanded") return;
    if (this.quiz.id !== req.requestId) this.quiz = { id: req.requestId, index: 0, answers: {}, picked: new Set() };
    if (this.requestShown !== req.requestId || !this.now?.must) this.requestAt = performance.now();
    this.renderRequest(req);
  }

  private renderRequest(req: ApprovalInfo) {
    const task = State.tasks.find((x) => x.id === req.pillId) ?? null;
    const name = task?.name ?? t("Agent");
    // A click counts only for the request these buttons were drawn for, and
    // only once it has been on screen for a moment.
    const guard = (act: () => void) => () => {
      if (State.pendingApproval?.requestId !== req.requestId) return;
      if (performance.now() - this.requestAt >= CLICK_GUARD_MS) act();
    };
    const btn = (label: string, kind: string, act: () => void, tip?: string) =>
      h("button", { class: `nt-btn ${kind}`, text: label, onclick: guard(act), ...(tip ? { title: tip } : {}) });
    const later = btn(t("Later"), "l end", () => {
      this.requestFolded = req.requestId;
      this.requestShown = null;
      this.next();
    }, t("Later — keep it waiting"));
    const queued = State.approvalQueue.length;
    const more = queued > 0 ? [h("div", { class: "nt-queued", text: tn("one more waiting", "{count} more waiting", queued) })] : [];

    const questions = req.questions;
    if (!questions) {
      const command = req.command || req.tool || "…";
      const cmd = h("div", { class: "nt-code", text: command });
      const allow = btn(t("Allow"), "p", () => {
        if (!allow.disabled) this.host.request.decide("allow");
      }) as HTMLButtonElement;
      // As before: the tool asks no more from now on; this one still waits for Allow.
      const always = btn(t("Always"), "s", () => {
        if (!always.disabled) this.host.request.rememberApproval();
      }) as HTMLButtonElement;
      const note = h("div", { class: "nt-note" });
      const see = btn(t("See all"), "s", () => {
        this.seen.add(req.requestId);
        cmd.classList.remove("cut");
        cmd.classList.add("full");
        note.hidden = true;
        allow.disabled = always.disabled = false;
        this.fit();
      });
      note.append(see, h("span", { text: t("The command is cut off. Open all of it before Allow and Always can be pressed.") }));
      this.present({
        key: "request", color: "#ffd36b", label: t("Needs permission"), icon: mark("shield", 13),
        title: name, msg: t("Wants to run {tool}", { tool: req.tool }), pose: "approval", must: true,
        rest: [
          cmd,
          note,
          // The relay keeps 2000 characters of a field and marks the cut.
          ...(command.endsWith("…") ? [h("div", { class: "nt-note", text: t("The end of this command did not reach Miku. Check the terminal before allowing.") })] : []),
          h("div", { class: "nt-acts" }, allow, btn(t("Deny"), "s", () => this.host.request.decide("deny")), always, later),
          ...more,
        ],
      });
      this.requestShown = req.requestId;
      // Locked unless it is laid out and fits, or was opened.
      const over = !(cmd.clientHeight > 0) || cmd.scrollHeight > cmd.clientHeight + 1;
      const locked = over && !this.seen.has(req.requestId);
      note.hidden = !locked;
      allow.disabled = always.disabled = locked;
      if (over) cmd.classList.add(locked ? "cut" : "full");
      this.fit();
      return;
    }

    const quiz = this.quiz;
    const q = questions[Math.min(quiz.index, questions.length - 1)];
    const next = (answer: string | string[]) => {
      quiz.answers[q.question] = answer;
      quiz.picked = new Set();
      quiz.index += 1;
      if (quiz.index >= questions.length) this.host.request.answer(quiz.answers);
      else this.renderRequest(req);
    };
    const options = q.options.map((option) => {
      const on = quiz.picked.has(option.label);
      return btn(on ? `✓ ${option.label}` : option.label, on ? "p" : "s", () => {
        if (!q.multiSelect) return next(option.label);
        if (on) quiz.picked.delete(option.label);
        else quiz.picked.add(option.label);
        this.renderRequest(req);
      }, option.description || undefined);
    });
    if (q.multiSelect) {
      const done = btn(t("Done"), "p", () => {
        if (quiz.picked.size > 0) next([...quiz.picked]);
      }) as HTMLButtonElement;
      done.disabled = quiz.picked.size === 0;
      options.push(done);
    }
    this.present({
      key: "request", color: "#7cc7ff", label: t("Asking"), icon: mark("ask", 13), title: name,
      msg: questions.length > 1
        ? t("Question {index} of {total}", { index: quiz.index + 1, total: questions.length })
        : t("Needs your answer"),
      pose: "question", must: true,
      rest: [
        h("div", { class: "nt-q", text: q.question }),
        h("div", { class: "nt-acts" }, ...options),
        h("div", { class: "nt-acts" }, btn(t("Answer in terminal"), "l", () => this.host.request.answerInTerminal()), later),
        ...more,
      ],
    });
    this.requestShown = req.requestId;
  }

  /** An agent asks a question with nothing to pick from: it is answered in the terminal. */
  askedInTerminal(task: { name: string; color: string; steps: readonly string[] } | null) {
    this.arrive({
      key: "asked", color: "#7cc7ff", label: t("Asking"), icon: mark("ask", 13),
      title: task?.name ?? t("Agent"),
      msg: (task && lastTextStep(task.steps)) ?? t("Claude needs an answer."),
      pose: "question",
      act: this.act(t("Open the terminal"), () => this.host.request.openTerminal()),
    });
  }

  // ── Arrivals ───────────────────────────────────────────────────────────────

  /** A WhatsApp message arrived: its news, with a reply one click away. */
  whatsapp() {
    const conv = this.latestUnread();
    if (!conv) return;
    const last = conv.messages[conv.messages.length - 1];
    const text = last ? preview(last, conv.isGroup) : "";
    // Kept on the Notif page: the ribbon goes away in a few seconds.
    void NoticeHistory.add({ kind: "chat", app: "whatsapp", color: "#25d366", label: "WhatsApp", who: conv.name, text });

    const input = h("input", { class: "nt-input", placeholder: t("Write a reply…"), "aria-label": t("Reply") }) as HTMLInputElement;
    const send = h("button", { class: "nt-btn p", text: t("Send") }) as HTMLButtonElement;
    send.disabled = true;
    const reply = h("button", { class: "nt-btn p", text: t("Reply") });
    const form = h("div", { class: "nt-form" }, input, send);
    form.hidden = true;
    const item: News = {
      key: `wa:${conv.id}`, color: "#25d366", label: "WhatsApp", icon: appIcon("whatsapp", "#25d366"),
      title: conv.name, msg: text, pose: "happy", anim: "ping", act: reply, rest: [form],
    };
    const doSend = async () => {
      const body = input.value.trim();
      if (!body || send.disabled) return;
      send.disabled = true;
      // Sent only on this click or Enter (CLAUDE.md: never send without an explicit action).
      const ok = await Bridge.whatsappSend(conv.id, body);
      send.disabled = false;
      if (!ok) return;
      input.value = "";
      if (this.now === item) this.next();
    };
    const openForm = () => {
      form.hidden = false;
      reply.hidden = true;
      this.fit();
      // The field needs the keyboard: the island takes focus only while it is used.
      void Bridge.focusWindow(true);
      window.setTimeout(() => input.focus(), 60);
    };
    reply.addEventListener("click", openForm);
    item.open = openForm;
    send.addEventListener("click", () => void doSend());
    input.addEventListener("input", () => {
      send.disabled = !input.value.trim();
      this.resyncFold();
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Enter") void doSend();
      if (e.key === "Escape") this.dismiss();
    });
    input.addEventListener("mousedown", () => void Bridge.focusWindow(true));
    input.addEventListener("focus", () => {
      this.typing = true;
      void Bridge.focusWindow(true);
      this.resyncFold();
    });
    input.addEventListener("blur", () => {
      this.typing = false;
      void Bridge.focusWindow(false);
      this.resyncFold();
    });
    this.drafts.set(item, input);
    this.arrive(item);
  }

  /**
   * The morning's news (island/briefing.ts decides when): the day's events and
   * the chats waiting, one line under the hour's word. Nothing to say means
   * nothing shown, and false here — the controller tries a few more times, the
   * island may still be loading its numbers.
   */
  briefing(): boolean {
    if (State.mode === "expanded" || this.now) return false;
    const b = composeBriefing();
    if (!b) return false;
    const hello = daypart() === "morning" ? t("Good morning") : daypart() === "afternoon" ? t("Good afternoon") : t("Good evening");
    // A button for each thing the line actually said; the first is the main one.
    const acts: HTMLElement[] = [];
    if (b.events > 0) acts.push(this.act(t("Calendar"), () => this.host.openCalendar()));
    if (b.mail > 0) acts.push(this.act(t("Open Gmail"), () => void Bridge.openUrl("https://mail.google.com/"), acts.length ? "s" : "p"));
    return this.arrive({
      key: "briefing", color: "var(--miku-bright, #5fe0d6)", label: t("Morning briefing"), icon: appIcon("miku", "#39c5bb"),
      title: hello, msg: briefingLine(b), pose: "wave",
      act: acts[0],
      ...(acts[1] ? { rest: [h("div", { class: "nt-acts" }, acts[1])] } : {}),
    });
  }

  /**
   * The next event on the calendar is five minutes away: what it is, and the
   * join link its Google description carried (core/soon.ts). It goes to the
   * plain notice's slot for its sound, and to the Notif page like the rest.
   */
  soon(ev: SoonEvent): boolean {
    if (State.mode === "expanded") return false;
    const color = "#7cc7ff";
    const starts = ev.minutes > 0 ? t("Starts in {minutes} min.", { minutes: ev.minutes }) : t("It starts now.");
    Sound.notify("notice", "app-notice");
    void NoticeHistory.add({ kind: "pc", app: "calendar", color, label: t("Calendar"), who: ev.title, text: starts });
    return this.arrive({
      key: `soon:${ev.title}`, color, label: t("Calendar"), icon: mark("calendar", 13),
      title: ev.title, msg: `${ev.time} · ${starts}`, pose: "wave",
      ...(ev.joinUrl ? { act: this.act(t("Join"), () => void Bridge.openUrl(ev.joinUrl!)) } : {}),
    });
  }

  /**
   * Mail landed while you were at the PC (src-tauri/src/gmail.rs's watch):
   * who wrote and what it says, a button for the inbox itself. Like the
   * other arrivals it goes to the Notif page, and its sound is the plain
   * notice's slot — the one Settings already lets you pick.
   */
  gmail(n: { count: number; mail: { from: string; subject: string } | null }): boolean {
    const color = "#ea4335";
    Sound.notify("notice", "app-notice");
    const from = n.mail?.from || t("Gmail");
    const subject = n.mail?.subject || "";
    void NoticeHistory.add({ kind: "pc", app: "gmail", color, label: t("Gmail"), who: from, text: subject });
    return this.arrive({
      key: "gmail", color: "#ff8a80", label: t("Gmail"), icon: appIcon("gmail", color), title: from,
      msg: n.count > 1 ? `${subject} · ${tn("one new email", "{count} new emails", n.count)}` : subject,
      pose: "happy", anim: "ping",
      act: this.act(t("Open Gmail"), () => void Bridge.openUrl("https://mail.google.com/")),
    });
  }

  /**
   * Any other app's toast: only news — Miku drops in with it and it goes away
   * on its own, or at a click. No buttons, nothing to open; the Notif page
   * keeps what it said.
   */
  private pcToast(n: { name: string; title: string; body: string }) {
    const color = "var(--miku-bright, #5fe0d6)";
    Sound.notify("notice", "app-notice");
    void NoticeHistory.add({ kind: "pc", app: "pc", color, label: n.name, who: n.title || n.name, text: n.body });
    this.arrive({
      key: `toast:${n.name}`, color, label: n.name, icon: mark("bang", 13),
      title: n.title || n.name, msg: n.title ? n.body : "", pose: "happy", anim: "drop", plain: true,
    });
  }

  /** A toast Windows showed: LINE / Discord as chats that open the app, any other app as a plain notice. */
  async pcNotification(n: { app: string; name?: string; title: string; body: string; target?: string | null }) {
    if (n.app !== "line" && n.app !== "discord") return this.pcToast({ name: n.name || "Windows", title: n.title, body: n.body });
    const app = n.app === "discord" ? "discord" : "line";
    const color = app === "discord" ? "#5865f2" : "#06c755";
    const label = app === "discord" ? "Discord" : "LINE";
    Sound.notify(app, `app-${app}`);
    void NoticeHistory.add({ kind: "chat", app, color, label, who: n.title, text: n.body, target: n.target ?? undefined });
    // Japanese or Korean: the line in letters to read (Settings → Romaji under notices).
    let rom = "";
    if (State.settings.noticeRomanize !== false && scriptOf(n.body) !== "latin") {
      const lang = languageOfLines([n.body]);
      if (lang === "japanese") await ensureJapaneseTokenizer();
      rom = romanizeMixed(n.body, lang, State.settings.lyricsRomajiLangs);
      if (rom === n.body) rom = "";
    }
    // Where the app itself said the toast leads — a chat of its own, when it
    // says one — or the toast itself pressed.
    const go = () => void Bridge.openChatApp(app, n.target ?? null, n.title);
    const act = this.act(app === "discord" ? t("Open Discord") : t("Open LINE"), go);
    this.arrive({
      key: app, color: app === "discord" ? "#949cf7" : color, label, icon: appIcon(app, color),
      title: n.title, msg: n.body, pose: "happy", anim: "ping", act,
      open: () => {
        go();
        this.next();
      },
      ...(rom ? { rest: [h("div", { class: "nt-rom", text: rom })] } : {}),
    });
  }

  /** Discord or LINE itself came to the front (pc_notifications.rs): its
   *  messages were read in the app, so its news goes and counts as read. */
  pcRead(app: string) {
    const key = app === "discord" ? "discord" : "line";
    NoticeHistory.markAppRead(key);
    this.drop((n) => n.key === key);
  }

  /** The Claude app, an editor or a terminal came to the front
   *  (pc_notifications.rs): the agent that finished is seen there. */
  agentSeen() {
    const id = this.finished;
    if (!id) return;
    this.finished = null;
    NoticeHistory.markAppRead(id);
    this.drop((n) => n.key === `agent:${id}`);
  }

  /** An agent's turn ended: finished, or stopped on an error (hooks.ts). */
  agentDone(id: string, ok: boolean) {
    const task = State.tasks.find((x) => x.id === id);
    if (!task) return;
    const said = lastTextStep(task.steps);
    const step = ok ? task.finalLine || said || t("Session finished") : said || t("No detail available.");
    const color = ok ? "#5fd37a" : "#ff7fa6";
    this.finished = id;
    void NoticeHistory.add({ kind: "agent", app: id, color, label: task.name, who: ok ? t("finished") : t("Failed"), text: step });
    this.arrive({
      key: `agent:${id}`, color, label: ok ? t("Done") : t("Failed"), icon: mark(ok ? "check" : "cross", 13),
      title: task.name, msg: step, pose: ok ? "happy" : "error",
      open: () => {
        this.finished = null;
        NoticeHistory.markAppRead(id);
        this.queue = [];
        this.host.openAgents(id);
      },
    });
  }

  /** A break worth taking, a milestone worth a nod. */
  private ritual(r: Ritual) {
    const rest = r.kind === "break";
    if (rest) Sound.play("break");
    this.arrive({
      key: "ritual", color: "#b9a5ff", label: rest ? t("Break") : t("Milestone"), icon: mark(rest ? "moon" : "check", 13),
      title: rest ? t("Time for a break") : t("Milestone"),
      msg: rest
        ? t("The agents have been at it for {count} minutes.", { count: r.minutes })
        : r.kind === "words" ? t("{count} words today", { count: r.count }) : t("{count} days in a row", { count: r.count }),
      pose: rest ? "yawn" : "proud",
    });
  }

  /**
   * Miku was just updated: what this version brings (whats-new/controller.ts
   * decides when). False when it cannot show now — the island is open or other
   * news is up — and the controller tries later.
   */
  whatsNew(release: WhatsNewRelease, allChanges: () => void): boolean {
    if (State.mode === "expanded" || this.now) return false;
    const lang = language();
    return this.arrive({
      key: "whatsnew", color: "var(--miku-bright, #5fe0d6)", label: t("What's new"), icon: appIcon("miku", "#39c5bb"),
      title: `Miku ${release.version}`,
      msg: release.items.slice(0, 4).map((item) => localized(item.title, lang)).join(" · "),
      pose: "proud",
      act: this.act(t("All changes"), allChanges),
    });
  }

  /**
   * The first-run hello: who Miku is, and the one setup worth doing
   * (whats-new/controller.ts decides when, once per install). False when it
   * cannot show now — the island is open or other news is up.
   */
  welcome(onSetup: () => void): boolean {
    if (State.mode === "expanded" || this.now) return false;
    return this.arrive({
      key: "welcome", color: "var(--miku-bright, #5fe0d6)", label: t("Welcome"), icon: appIcon("miku", "#39c5bb"),
      title: t("I'm Miku. I live at the top of your screen."),
      msg: t("Connect the agents you use, and their permission requests come here to be approved."),
      pose: "wave", full: true,
      rest: [h("div", { class: "nt-acts" }, this.act(t("Set up the hooks"), onSetup))],
    });
  }

  /** A new Miku is out: its news, live while it is up. */
  update(): boolean {
    if (State.mode === "expanded" || !Updates.status.latest) return false;
    return this.arrive(this.updateNews());
  }

  private updateNews(): News {
    const s = Updates.status;
    const r = s.latest;
    const phase = s.phase;
    const busy = phase.kind === "downloading" || phase.kind === "verifying" || phase.kind === "installing";
    this.updateKey = `${phase.kind}~${r?.version}~${s.canInstall}`;
    this.updateFill = null;
    const base: News = {
      key: "update", color: "var(--miku-bright, #5fe0d6)", label: t("Updates"), icon: mark("down", 13),
      title: `Miku ${r?.version ?? ""}`, msg: "",
      pose: phase.kind === "error" ? "error" : busy ? "working" : "proud",
    };
    if (phase.kind === "error") {
      return {
        ...base, title: t("The update didn't go through"), msg: phase.message,
        act: this.act(t("Get it on GitHub"), () => Updates.openPage()),
        dismiss: () => Updates.dismiss(),
      };
    }
    if (!busy) {
      return {
        ...base,
        // The portable exe and Linux update the way they were installed: the release page.
        msg: r?.headline?.trim() || t("You have {version}", { version: s.current }),
        // Update now keeps the news up: the download shows in it.
        act: s.canInstall
          ? h("button", { class: "nt-btn p", text: t("Update now"), onclick: () => void Updates.install() })
          : this.act(t("Get it on GitHub"), () => Updates.openPage()),
        dismiss: () => Updates.later(),
      };
    }
    // Downloading, checking, installing: the bar, and nothing to press.
    this.updateFill = h("i");
    const line = phase.kind === "verifying" ? t("Checking the download…")
      : phase.kind === "installing" ? t("Installing… Miku closes and comes back by itself.")
      : t("Downloading from GitHub… {percent} %", { percent: percent(phase.fraction) });
    return { ...base, msg: line, rest: [h("div", { class: `nt-bar${phase.kind === "downloading" ? "" : " indet"}` }, this.updateFill)] };
  }

  /** Rebuilds the update news when its phase changes, moves the bar in between. */
  private refreshUpdate() {
    const s = Updates.status;
    const phase = s.phase;
    // Up to date after all (installed elsewhere, dismissed): nothing left to say.
    if (!s.latest && phase.kind !== "error") return this.next();
    if (`${phase.kind}~${s.latest?.version}~${s.canInstall}` !== this.updateKey) {
      this.present(this.updateNews());
      this.resyncFold();
    }
    if (phase.kind === "downloading" && this.updateFill && this.msgEl) {
      const p = percent(phase.fraction);
      this.updateFill.style.width = `${p}%`;
      this.msgEl.textContent = t("Downloading from GitHub… {percent} %", { percent: p });
    }
  }

  // ── The ribbon ─────────────────────────────────────────────────────────────

  private typing = false;
  private readonly drafts = new WeakMap<News, HTMLInputElement>();

  /** A button on the news: does its thing, and the news is done. */
  private act(label: string, run: () => void, kind = "p"): HTMLElement {
    return h("button", { class: `nt-btn ${kind}`, text: label, onclick: () => {
      this.next();
      run();
    } });
  }

  /** News arrives: shown at once, or waiting its turn behind what is up. */
  private arrive(item: News): boolean {
    // The open island already shows everything: nothing over it.
    if (State.mode === "expanded") return false;
    this.queue = this.queue.filter((n) => n.key !== item.key);
    const current = this.now;
    // The same chat or agent again replaces what is up, unless a reply is half
    // written there.
    if (current && (current.key !== item.key || this.drafts.get(current)?.value.trim())) {
      this.queue.push(item);
      if (this.queue.length > QUEUE_MAX) this.queue.shift();
      this.drawTools();
      return true;
    }
    this.present(item);
    this.resyncFold();
    return true;
  }

  /** Whatever is up makes way: the next in line, or the island closes. */
  private next() {
    const item = this.queue.shift();
    if (!item) return this.close();
    this.present(item);
    this.resyncFold();
  }

  /** The ×: gone, without counting as read. */
  private dismiss() {
    this.now?.dismiss?.();
    this.next();
  }

  private drop(match: (n: News) => boolean) {
    this.queue = this.queue.filter((n) => !match(n));
    if (this.now && match(this.now)) this.next();
    else this.drawTools();
  }

  private present(item: News) {
    // A request takes the ribbon from news, which gets its turn (and its ten
    // seconds) again afterwards.
    if (item.must && this.now && !this.now.must) this.queue.unshift(this.now);
    if (!item.must) this.requestShown = null;
    const opening = this.now == null;
    this.clearFold();
    if (this.typing) void Bridge.focusWindow(false);
    this.typing = false;
    this.now = item;
    this.updateShown = item.key === "update";
    item.from ??= performance.now() + (opening ? 380 : 0);

    this.miku = h("canvas", { class: `nt-miku${item.anim ? " anim" : ""}` }) as HTMLCanvasElement;
    const clickable = item.open && !item.must && !item.plain;
    this.titleEl = clickable
      ? h("button", { class: "nt-name", onclick: () => item.open!() }, h("span", { text: item.title }))
      : h("div", { class: "nt-name" }, h("span", { text: item.title }));
    this.msgEl = h("div", { class: "nt-msg", text: item.msg });
    this.toolsEl = h("div", { class: "nt-tools" });
    this.head = h("div", { class: "nt-head" },
      this.miku,
      h("div", { class: "nt-src" }, item.icon, h("span", { text: item.label })),
      this.titleEl,
      this.msgEl,
      this.toolsEl);
    if (item.act) {
      item.act.classList.add("nt-act");
      this.head.append(item.act);
    }
    this.restEl = h("div", { class: "nt-rest" }, ...(item.rest ?? []));
    this.body = h("div", { class: `nt-body${item.must ? " must" : ""}${item.full ? " read" : ""}` }, this.head, this.restEl);
    this.body.setAttribute("role", item.must ? "group" : "status");
    this.noticeEl.style.setProperty("--c", item.color);
    this.noticeEl.replaceChildren(this.body);
    this.noticeEl.classList.toggle("still", mikuStill());
    this.noticeEl.classList.add("on");
    this.drawTools();
    this.sync();
    this.fit();
    this.loop();
  }

  private drawTools() {
    const item = this.now;
    if (!item || !this.toolsEl) return;
    const n = this.queue.length;
    const quiet = item.must || item.plain;
    this.toolsEl.replaceChildren(
      ...(n ? [quiet
        ? h("span", { class: "nt-more", text: `+${n}` })
        : h("button", { class: "nt-more", text: `+${n}`, title: tn("one more waiting", "{count} more waiting", n), onclick: () => this.next() })] : []),
      ...(quiet ? [] : [h("button", { class: "nt-x", text: "×", title: t("Close"), "aria-label": t("Close"), onclick: () => this.dismiss() })]),
    );
  }

  /** The island takes the size its content has, and the window follows. */
  private fit() {
    if (!this.now || !this.body) return;
    this.noticeEl.style.width = `${Math.max(NOTICE_W, this.island.w)}px`;
    this.noticeEl.style.height = `${this.noticeH}px`;
    this.noticeEl.style.setProperty("--floor", `${this.head?.offsetHeight ?? 74}px`);
    this.host.relayout();
  }

  close() {
    this.clearFold();
    this.clearHeartbeat();
    this.hoveringCard = false;
    this.insideNotch = false;
    this.typing = false;
    this.now = null;
    this.queue = [];
    this.requestShown = null;
    this.updateShown = false;
    this.noticeEl.classList.remove("on");
    this.noticeEl.style.width = `${this.island.w}px`;
    this.noticeEl.style.height = `${this.island.h}px`;
    void Bridge.focusWindow(false);
    this.sync();
    // The window shrinks once the ribbon has closed.
    window.setTimeout(() => this.host.relayout(), CLOSE_MS);
  }

  private hover(on: boolean) {
    this.hoveringCard = on;
    // Held under the pointer, a long message opens in full.
    if (this.body && !this.now?.must) {
      this.body.classList.toggle("read", on || this.now?.full === true);
      this.fit();
    }
    this.resyncFold();
  }

  /** The notch's pointer signal. From the cursor poll (open states) it is a
   *  plain level; from `closed-hover` (folded, where the poll is parked) it is
   *  a heartbeat, and its absence is reported as a leave. */
  pointer(onNotch: boolean) {
    this.insideNotch = onNotch;
    this.clearHeartbeat();
    if (onNotch) {
      this.heartbeatTimer = window.setTimeout(() => {
        this.heartbeatTimer = null;
        this.insideNotch = false;
        this.resyncFold();
      }, 1200);
    }
    this.resyncFold();
  }

  /** Held while the pointer is on it or a reply is being written; otherwise ten
   *  seconds, counted from the moment it was last held. */
  private resyncFold() {
    const item = this.now;
    if (!item) return;
    const writing = this.typing || Boolean(this.drafts.get(item)?.value.trim());
    const s = Updates.status.phase.kind;
    const installing = item.key === "update" && (s === "downloading" || s === "verifying" || s === "installing");
    if (item.must || this.hoveringCard || this.insideNotch || writing || installing) {
      this.clearFold();
    } else if (this.foldTimer == null) {
      this.foldTimer = window.setTimeout(() => {
        this.foldTimer = null;
        this.next();
      }, NOTICE_MS);
    }
  }

  private clearFold() {
    if (this.foldTimer != null) window.clearTimeout(this.foldTimer);
    this.foldTimer = null;
  }

  private clearHeartbeat() {
    if (this.heartbeatTimer != null) window.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ── The flag ───────────────────────────────────────────────────────────────

  private latestUnread(): WaConversation | null {
    return [...WhatsApp.view.conversations].filter((c) => c.unread > 0)
      .sort((a, b) => b.lastActivity - a.lastActivity)[0] ?? null;
  }

  /** A request still waiting while the ribbon is closed: its yellow flag. */
  private syncFlag() {
    const req = State.mode === "expanded" || this.now ? null : State.pendingApproval;
    const queued = State.approvalQueue.length;
    const key = req ? `${language()}|${req.requestId}|${queued}` : "";
    if (key === this.flagKey) return;
    this.flagKey = key;
    this.flagEl.classList.toggle("on", req != null);
    if (req) {
      const word = req.questions ? t("Question") : t("Permission");
      const who = State.tasks.find((x) => x.id === req.pillId)?.name ?? t("Agent");
      this.flagEl.replaceChildren(mark(req.questions ? "ask" : "shield", 12), h("span", { text: queued > 0 ? `${word} +${queued}` : word }));
      this.flagEl.title = `${who} · ${req.command || req.tool}`;
      this.flagEl.setAttribute("aria-label", t("{what} from {who}, open it again", { what: word, who }));
      this.flagW = (this.flagEl.offsetWidth || 70) + 2 * FLAG_GAP;
    }
    this.host.relayout();
  }

  /** Called on every state change: what waits for a quiet moment. */
  sync() {
    // Back at work: how its last turn ended is old news.
    const busy = this.finished && State.tasks.find((x) => x.id === this.finished)?.state;
    if (busy === "thinking" || busy === "working") this.finished = null;
    // Opening the island is seeing it.
    if (State.mode === "expanded") {
      this.finished = null;
      if (this.now) this.close();
    }
    if (this.now && this.updateShown) this.refreshUpdate();
    const ritual = State.ritual;
    if (ritual && State.mode !== "expanded" && !this.now && !State.pendingApproval && !State.paused) {
      State.ritual = null;
      this.ritual(ritual);
    }
    this.syncFlag();
  }

  /** The island under the ribbon changed size: the ribbon opens from it, and
   *  the flag sits at its right edge. */
  place(w: number, h: number) {
    this.island = { w, h };
    this.flagEl.style.marginLeft = `${Math.round(w / 2) + FLAG_GAP}px`;
    if (!this.now) {
      this.noticeEl.style.width = `${w}px`;
      this.noticeEl.style.height = `${h}px`;
    }
  }

  // ── Miku, every frame while the ribbon is up ───────────────────────────────

  private loop() {
    if (this.raf != null) return;
    const frame = (now: number) => {
      this.raf = null;
      const item = this.now;
      if (!item || !this.miku) return;
      const variant = resolveVariantNow(parseVariant(State.settings.mikuVariant));
      const still = mikuStill();
      const tm = still ? 0 : (now - this.started) / 1000;
      const anim = item.anim === "drop" ? drawDrop : item.anim === "ping" ? drawPing : null;
      if (anim) {
        const since = still ? 60 : (now - item.from!) / 1000;
        // A little further out than the bust, so the bubble by her ear and the
        // card in her hands are both inside.
        this.paint(this.miku, 0.16, 50, 1, PING_TOP - 22, (x) => {
          if (since >= 0 || item.anim === "ping") anim(x, Math.max(0, since), tm, variant);
        });
      } else {
        this.paint(this.miku, 0.196, 50, 6, 54, (x) => drawChibi(x, item.pose, tm, variant, { noShadow: true }));
      }
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  /** Design units with (middle, y0) at (x, y) in the canvas, k px a unit. */
  private paint(c: HTMLCanvasElement, k: number, x: number, y: number, y0: number, draw: (x: CanvasRenderingContext2D) => void) {
    const w = c.clientWidth;
    const hh = c.clientHeight;
    const pen = ctx2d(c);
    if (!pen || !w || !hh) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr)) c.width = Math.round(w * dpr);
    if (c.height !== Math.round(hh * dpr)) c.height = Math.round(hh * dpr);
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.clearRect(0, 0, c.width, c.height);
    pen.setTransform(k * dpr, 0, 0, k * dpr, (x - (CHIBI_W / 2) * k) * dpr, (y - y0 * k) * dpr);
    draw(pen);
  }
}
